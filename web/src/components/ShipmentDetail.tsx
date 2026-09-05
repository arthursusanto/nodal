/* Shipment detail (right panel): the verdict first (when it arrives, against
   its deadline, and what it costs), then the decision record behind it: the
   route as a timeline, why this destination won, and what ruled the others
   out. Everything below the verdict is the engine's record, reworded, never
   recomputed. */

import { useState } from "react";

import type {
  DecisionRecord,
  FacilitySummary,
  Itinerary,
  LaneSummary,
  ShipmentSummary,
  Stop,
} from "../api";
import type { Solve } from "../App";
import { fmtCargo, fmtDuration, fmtMoney, fmtRelative, fmtTime } from "../fmt";
import {
  FACTOR,
  capitalize,
  constraintName,
  facilityLabel,
  facilityName,
  fmtKm,
  minutesBetween,
  originName,
  pretty,
  primaryReject,
  rejectText,
  sizeLine,
  statusMark,
  trappedAt,
  uniformReject,
} from "../view";
import type { ShipmentRow } from "../view";
import { ConfirmButton, Mark, Tags } from "./Bits";

interface Props {
  row: ShipmentRow;
  facilities: FacilitySummary[];
  lanes: LaneSummary[];
  solve: Solve | null;
  /** Why a booked shipment's recorded decision could not be loaded, if it couldn't. */
  loadError: string | null;
  busy: boolean;
  /** Live head (not replay): the shipment can be acted on. */
  live: boolean;
  liveNow: string | null;
  onSolve: () => void;
  onCommit: () => void;
  onCancelShipment: () => void;
  onSetReady: (newReady: string) => void;
  onOpenFacility: (facilityId: string) => void;
  onClose: () => void;
}

type Tab = "route" | "why" | "rejected";

const STOP_LABEL: Record<Stop["role"], string> = {
  entry: "Entry",
  transit: "Cross-dock",
  hold: "Hold",
  exit: "Exit",
};

interface TimelineRow {
  time: string;
  title: string;
  tag: string;
  sub: string;
  tone?: "hold" | "ok" | "bad";
}

/** The journey in order: pickup, each leg, every dwell on the way, the stay,
    and for a delivery the moment the customer has the goods. */
function timeline(
  shipment: ShipmentSummary,
  chosen: NonNullable<DecisionRecord["chosen"]>,
  facilities: FacilitySummary[],
  lanes: LaneSummary[],
): (TimelineRow | string)[] {
  const rows: (TimelineRow | string)[] = [];
  const pickupSub = shipment.origin_facility_id ?? "external site";
  const origin = originName(shipment, facilities);
  const dwell = (stop: Stop) =>
    rows.push({
      time: stop.arrive,
      title: facilityLabel(stop.facility_id, facilities),
      tag: STOP_LABEL[stop.role],
      sub:
        `${stop.zone_id ? `${stop.zone_id} · ` : ""}` +
        `${fmtDuration(minutesBetween(stop.arrive, stop.depart))} · leaves ${fmtTime(stop.depart)}`,
    });
  const itinerary: Itinerary | null = chosen.itinerary ?? null;
  if (itinerary) {
    const { hold, legs } = itinerary;
    // The hold splits the legs exactly as the engine's own rendering does: the
    // outbound half is everything departing at or after the hold ends.
    const until = new Date(hold.until_ts).getTime();
    const outboundAt = legs.findIndex((leg) => new Date(leg.depart).getTime() >= until);
    const holdAt = outboundAt === -1 ? legs.length : outboundAt;
    const holdRow = () =>
      rows.push({
        time: hold.from_ts,
        title: facilityLabel(hold.facility_id, facilities),
        tag: "Hold",
        sub: `${hold.zone_id} · ${fmtDuration(minutesBetween(hold.from_ts, hold.until_ts))} · until ${fmtTime(hold.until_ts)}`,
        tone: "hold",
      });
    // Legs and dwells share one timeline: a stop belongs above the leg the
    // goods leave it on, so every dwell whose arrival is not after that leg's
    // departure is drawn first.
    const dwells = (itinerary.stops ?? []).filter((stop) => stop.role !== "hold");
    let next = 0;
    const dwellsUpTo = (depart: string | null) => {
      while (next < dwells.length) {
        const stop = dwells[next]!;
        if (depart !== null && minutesBetween(depart, stop.arrive) > 0) break;
        dwell(stop);
        next += 1;
      }
    };
    rows.push({
      time: legs[0]?.depart ?? shipment.ready_at,
      title: origin,
      tag: "Pickup",
      sub: pickupSub,
    });
    legs.forEach((leg, index) => {
      if (index === holdAt) holdRow();
      dwellsUpTo(leg.depart);
      // The engine leaves lane_id null on exactly the two road miles at the
      // ends of the journey, so that, not the leg's index, says which is which.
      const kind =
        leg.lane_id !== null
          ? capitalize(leg.kind)
          : index === legs.length - 1
            ? "Road, last mile"
            : "Road, first mile";
      rows.push(`${kind} · ${fmtKm(leg.km)} · ${fmtDuration(leg.minutes)}`);
    });
    if (holdAt === legs.length) holdRow();
    dwellsUpTo(null);
    const late = shipment.deadline
      ? minutesBetween(shipment.deadline, itinerary.delivered_at)
      : null;
    rows.push({
      time: itinerary.delivered_at,
      title: itinerary.destination,
      tag: "Delivered",
      sub:
        late === null
          ? "no deadline"
          : late > 0
            ? `${fmtDuration(late)} after the deadline`
            : `${fmtDuration(-late)} before the deadline`,
      tone: late !== null && late > 0 ? "bad" : "ok",
    });
    return rows;
  }
  const stops = (chosen.stops ?? shipment.destination?.stops ?? []).filter(
    (stop) => stop.role !== "hold",
  );
  rows.push({ time: shipment.ready_at, title: origin, tag: "Pickup", sub: pickupSub });
  chosen.route.legs.forEach((leg, index, all) => {
    const lane = leg.lane_id ? lanes.find((l) => l.id === leg.lane_id) : undefined;
    rows.push(`${lane ? capitalize(lane.mode) : "Road"} · ${fmtKm(leg.km)} · ${fmtDuration(leg.minutes)}`);
    const stop = stops.find((s) => s.facility_id === leg.to_facility_id);
    if (stop && index < all.length - 1) dwell(stop);
  });
  rows.push({
    time: chosen.eta,
    title: facilityLabel(chosen.facility_id, facilities),
    tag: "Stored",
    sub: `${chosen.zone_id} · until ${fmtTime(chosen.departure)}`,
    tone: "hold",
  });
  return rows;
}

function Timeline({ rows }: { rows: (TimelineRow | string)[] }) {
  return (
    <div className="tl">
      {rows.map((row, index) =>
        typeof row === "string" ? (
          <div key={index} style={{ display: "contents" }}>
            <div />
            <div className="rail" />
            <div className="leg">{row}</div>
          </div>
        ) : (
          <div key={index} style={{ display: "contents" }}>
            <div className="time">{fmtTime(row.time)}</div>
            <div
              className={`rail${index === 0 ? " first" : ""}${index === rows.length - 1 ? " last" : ""}`}
            >
              <i className={row.tone} />
            </div>
            <div className="body">
              <div className="ttl">
                <b>{row.title}</b>
                <span className="micro">{row.tag}</span>
              </div>
              <div className={row.tone === "bad" ? "sub bad" : "sub"}>{row.sub}</div>
            </div>
          </div>
        ),
      )}
    </div>
  );
}

function WhyHere({ record }: { record: DecisionRecord }) {
  const [showAll, setShowAll] = useState(false);
  const chosen = record.chosen!;
  const scored = [...record.scored].sort((a, b) => a.total - b.total);
  const winner = scored.find(
    (c) => c.facility_id === chosen.facility_id && c.zone_id === chosen.zone_id,
  );
  if (!winner) {
    return <p className="muted">The engine recorded no score breakdown for this booking.</p>;
  }
  const components = Object.entries(winner.components).sort(
    (a, b) => b[1].contribution - a[1].contribution,
  );
  const largest = Math.max(...components.map(([, score]) => Math.abs(score.contribution)), 1e-9);
  const others = scored.filter((c) => c !== winner);
  const shown = showAll ? others : others.slice(0, 6);
  return (
    <>
      <p style={{ marginBottom: 12 }}>
        {others.length > 0 ? (
          <>
            Lowest weighted score of <b>{scored.length}</b> feasible options{" "}
            <span className="muted">· lower is better</span>
          </>
        ) : (
          <>
            The <b>only feasible option</b>: {record.rejected.length} of {record.considered.length}{" "}
            facilities were ruled out
          </>
        )}
      </p>
      <table className="t tight inset">
        <thead>
          <tr>
            <th>What adds to the score</th>
            <th className="num">Weight</th>
            <th style={{ width: "34%" }} />
            <th className="num">Adds</th>
          </tr>
        </thead>
        <tbody>
          {components.map(([name, score]) => (
            <tr
              key={name}
              title={
                `normalized ${score.normalized.toFixed(4)}` +
                (score.baseline !== null ? ` · from baseline ${score.baseline.toFixed(3)}` : "")
              }
            >
              <td>{FACTOR[name] ?? pretty(name)}</td>
              <td className="num m muted">{score.weight.toFixed(2)}</td>
              <td>
                <div className="bar" style={{ marginTop: 8 }}>
                  <i style={{ width: `${((Math.abs(score.contribution) / largest) * 100).toFixed(1)}%` }} />
                </div>
              </td>
              <td className="num m">{score.contribution.toFixed(3)}</td>
            </tr>
          ))}
          <tr>
            <td>
              <b>Score</b>
            </td>
            <td />
            <td />
            <td className="num m">
              <b>{winner.total.toFixed(3)}</b>
            </td>
          </tr>
        </tbody>
      </table>
      {others.length > 0 && (
        <>
          <p className="micro" style={{ margin: "22px 0 2px" }}>
            Other feasible options
          </p>
          <table className="t tight inset">
            <thead>
              <tr>
                <th>Facility</th>
                <th>Arrives</th>
                <th className="num">Cost</th>
                <th className="num">Transit</th>
                <th className="num">Score</th>
                <th className="num">vs chosen</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((candidate) => (
                <tr key={`${candidate.facility_id}/${candidate.zone_id}`}>
                  <td className="nowrap">
                    <b>{candidate.facility_id}</b> <span className="sub">{candidate.zone_id}</span>
                  </td>
                  <td className="m nowrap">{fmtTime(candidate.eta)}</td>
                  <td className="num m">{fmtMoney(candidate.route.cost_cents)}</td>
                  <td className="num m nowrap">{fmtDuration(candidate.route.minutes)}</td>
                  <td className="num m">{candidate.total.toFixed(3)}</td>
                  <td className="num m muted">+{(candidate.total - winner.total).toFixed(3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {others.length > 6 && (
            <p style={{ marginTop: 10 }}>
              <button className="link" onClick={() => setShowAll(!showAll)}>
                {showAll ? "Show fewer" : `Show all ${others.length}`}
              </button>
            </p>
          )}
        </>
      )}
    </>
  );
}

function RuledOut({ record, facilities }: { record: DecisionRecord; facilities: FacilitySummary[] }) {
  if (record.rejected.length === 0) {
    return (
      <p className="muted">
        Nothing was ruled out: all {record.considered.length} facilities were feasible.
      </p>
    );
  }
  const groups = new Map<string, DecisionRecord["rejected"]>();
  for (const rejection of record.rejected) {
    const id = primaryReject(rejection);
    groups.set(id, [...(groups.get(id) ?? []), rejection]);
  }
  const ordered = [...groups].sort((a, b) => b[1].length - a[1].length);
  return (
    <>
      <p style={{ marginBottom: 4 }}>
        <b>{record.rejected.length}</b> of {record.considered.length} facilities ruled out{" "}
        <span className="muted">· grouped by the first rule that failed</span>
      </p>
      {ordered.map(([id, list]) => (
        <details key={id} className="grp" open={ordered.length === 1}>
          <summary>
            <span>{constraintName(id)}</span>
            <span className="m muted">{list.length}</span>
            <span className="grow" />
            <span className="m muted">
              {list
                .slice(0, 5)
                .map((rejection) => rejection.facility_id)
                .join(" ")}
              {list.length > 5 ? " …" : ""}
            </span>
          </summary>
          {list.map((rejection) => {
            const zones = Object.entries(rejection.zone_verdicts);
            return (
              <div key={rejection.facility_id} className="rej">
                <div>
                  <b>{rejection.facility_id}</b>
                  <div className="sub">{facilityName(rejection.facility_id, facilities)}</div>
                </div>
                <div>
                  {rejection.facility_verdicts.map((verdict, index) => (
                    <div key={index}>{capitalize(rejectText(verdict))}</div>
                  ))}
                  {zones.length > 0 && (
                    <small>
                      {zones.map(([zoneId, verdicts]) => (
                        <span key={zoneId} style={{ display: "block" }}>
                          {zoneId}: {verdicts.map(rejectText).join("; ")}
                        </span>
                      ))}
                    </small>
                  )}
                </div>
              </div>
            );
          })}
        </details>
      ))}
    </>
  );
}

export function ShipmentDetail({
  row,
  facilities,
  lanes,
  solve,
  loadError,
  busy,
  live,
  liveNow,
  onSolve,
  onCommit,
  onCancelShipment,
  onSetReady,
  onOpenFacility,
  onClose,
}: Props) {
  const [tab, setTab] = useState<Tab>("route");
  const [readyDraft, setReadyDraft] = useState<string | null>(null);
  const { shipment } = row;
  const record = solve?.record ?? null;
  const chosen = record?.chosen ?? null;
  const booking = shipment.destination;
  const itinerary = chosen?.itinerary ?? null;
  const noRoute = record !== null && chosen === null;
  const [statusLabel, statusTone] = shipment.trapped
    ? statusMark("trapped")
    : noRoute
      ? statusMark("noroute")
      : statusMark(row.status);

  const origin = originName(shipment, facilities);
  const facilityId = chosen?.facility_id ?? row.facilityId;
  const zoneId = chosen?.zone_id ?? row.zoneId;
  const title = shipment.destination_point
    ? `${origin} → ${shipment.destination_point.label}`
    : facilityId
      ? `${origin} → ${facilityName(facilityId, facilities)}`
      : `${origin} → ${noRoute ? "no destination" : "not routed yet"}`;
  const meta = [
    row.kind,
    record ? (record.mode === "batch" ? "batch solve" : "single solve") : "",
    record?.solver
      ? `solver ${record.solver.status.toLowerCase()}` +
        (record.solver.gap !== null && record.solver.gap > 0.0005
          ? `, gap ${(record.solver.gap * 100).toFixed(2)}%`
          : "")
      : "",
    record?.reopt_tier ? `re-optimized after ${record.reopt_trigger ?? "a disruption"}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const eta = itinerary?.delivered_at ?? chosen?.eta ?? row.eta;
  const cost = itinerary?.cost_cents ?? chosen?.route.cost_cents ?? row.cost;
  const slack = shipment.deadline && eta ? minutesBetween(eta, shipment.deadline) : null;
  const winner = chosen
    ? record!.scored.find(
        (c) => c.facility_id === chosen.facility_id && c.zone_id === chosen.zone_id,
      )
    : undefined;
  const cause = noRoute ? uniformReject(record) : null;
  const closedOrigin =
    cause?.constraint_id === "ORIGIN_CLOSED" && typeof cause.data.facility === "string"
      ? cause.data.facility
      : null;
  // The button the sentence points at is live-only: under a history header it
  // is not there to press, so the banner must not send the operator to it.
  const clearing = live
    ? "Cancel shipment below releases it. Today that is the only way to clear it."
    : "Cancelling it is the only way to clear it, and that can only be done live.";

  const tabs: [Tab, string, number?][] = record
    ? [
        ["route", "Route"],
        ...(chosen ? ([["why", "Why here"]] as [Tab, string][]) : []),
        ["rejected", "Ruled out", record.rejected.length],
      ]
    : [];
  const openTab = tabs.some(([key]) => key === tab) ? tab : tabs[0]?.[0];
  const editable = live && (shipment.status === "planned" || shipment.status === "allocated");

  return (
    <aside className="rp">
      <div className="scroll">
        <div className="pad" style={{ paddingBottom: 16 }}>
          <div className="d-top">
            <span className="m" style={{ fontSize: 14 }}>
              {shipment.id}
            </span>
            <Mark tone={statusTone}>{statusLabel}</Mark>
            <span className="grow" />
            <button
              className="x"
              onClick={onClose}
              aria-label="Close"
              title="Close and show the whole network again"
            >
              ✕
            </button>
          </div>
          <div className="d-title">{title}</div>
          <div className="micro" style={{ marginTop: 6 }}>
            {meta}
          </div>

          {/* Two ways to be trapped, and they are not the same sentence: cargo
              that held a booking when the closure landed keeps it, while cargo
              standing at a facility that was already shut never had one. */}
          {shipment.trapped && !noRoute && (
            <div className="banner">
              <b>Trapped at {trappedAt(shipment, facilities)}: manual clearing required</b>
              {booking
                ? "A closure shut around this cargo where it stands: it keeps the booking it already had, and re-optimization will not re-plan it."
                : "A closure has shut the facility this cargo stands in: nothing can be routed out of it while the closure lasts, so no destination can be chosen for it."}{" "}
              {clearing}
            </div>
          )}

          <div className="facts">
            <div>
              <span className="micro">Cargo</span>
              <div>{fmtCargo(shipment.lines)}</div>
              <div className="m muted">{sizeLine(shipment)}</div>
            </div>
            <div>
              <span className="micro">Needs</span>
              {shipment.requirements.temp_c || shipment.requirements.compat_class ? (
                <Tags shipment={shipment} />
              ) : (
                !shipment.hold_days && <div className="muted">nothing special</div>
              )}
              {shipment.hold_days > 0 && <div>held {shipment.hold_days}d before delivery</div>}
            </div>
            <div>
              <span className="micro">Ready</span>
              <div className="m">
                {fmtTime(shipment.ready_at)}{" "}
                <span className="muted">{fmtRelative(shipment.ready_at, liveNow)}</span>
              </div>
            </div>
            <div>
              <span className="micro">{shipment.destination_point ? "Deliver by" : "Due"}</span>
              <div className="m">
                {shipment.deadline ? (
                  <>
                    {fmtTime(shipment.deadline)}{" "}
                    <span className="muted">{fmtRelative(shipment.deadline, liveNow)}</span>
                  </>
                ) : (
                  <span className="muted">no deadline</span>
                )}
              </div>
            </div>
          </div>

          {noRoute ? (
            <div className="banner">
              <b>No feasible destination</b>
              {cause
                ? `${capitalize(rejectText(cause))}.`
                : "Every facility was ruled out; see Ruled out."}
              {closedOrigin &&
                ` Nothing can leave ${closedOrigin} until the closure ends or is ended by hand.`}
              {shipment.trapped && ` ${clearing}`}
              {closedOrigin && (
                <div className="banner-row">
                  <button className="link" onClick={() => onOpenFacility(closedOrigin)}>
                    Open {closedOrigin} in Network
                  </button>
                </div>
              )}
            </div>
          ) : eta && facilityId ? (
            <div className="verdict">
              <div className="micro">{shipment.destination_point ? "Delivers" : "Arrives"}</div>
              <div className="v-big">
                <b>{fmtTime(eta)}</b>
                {slack === null ? (
                  <span className="muted">no deadline</span>
                ) : slack < 0 ? (
                  <span className="bad">{fmtDuration(-slack)} late</span>
                ) : (
                  <span className="ok">{fmtDuration(slack)} before the deadline</span>
                )}
              </div>
              <div className="sub" style={{ marginTop: 6, color: "var(--text-2)" }}>
                {shipment.destination_point
                  ? `Held at ${facilityLabel(facilityId, facilities)}, zone ${zoneId}` +
                    (shipment.hold_days ? `, for ${shipment.hold_days}d` : "")
                  : `Stored at ${facilityLabel(facilityId, facilities)}, zone ${zoneId}` +
                    (chosen || booking
                      ? `, until ${fmtTime(chosen?.departure ?? booking!.departure)}`
                      : "")}
              </div>
              <div className="stats">
                <div>
                  <span className="micro">Cost</span>
                  <b>{cost !== null ? fmtMoney(cost) : "—"}</b>
                </div>
                {chosen && (
                  <>
                    <div>
                      <span className="micro">Distance</span>
                      <b>
                        {fmtKm(
                          itinerary
                            ? itinerary.legs.reduce((total, leg) => total + leg.km, 0)
                            : chosen.route.km,
                        )}
                      </b>
                    </div>
                    <div
                      title={
                        !itinerary && chosen.route.wait_minutes
                          ? `${fmtDuration(chosen.route.minutes)} moving, ${fmtDuration(chosen.route.wait_minutes)} waiting`
                          : undefined
                      }
                    >
                      <span className="micro">{itinerary ? "Total time" : "Transit"}</span>
                      <b>
                        {fmtDuration(
                          itinerary
                            ? minutesBetween(
                                itinerary.legs[0]?.depart ?? shipment.ready_at,
                                itinerary.delivered_at,
                              )
                            : chosen.route.minutes + chosen.route.wait_minutes,
                        )}
                      </b>
                    </div>
                    <div>
                      <span className="micro">Legs</span>
                      <b>{itinerary ? itinerary.legs.length : chosen.route.legs.length}</b>
                    </div>
                    {winner && (
                      <div title="Weighted objective: lower is better">
                        <span className="micro">Score</span>
                        <b>{winner.total.toFixed(3)}</b>
                      </div>
                    )}
                  </>
                )}
              </div>
              {!record && (
                <p className="sub" style={{ marginTop: 10 }}>
                  {loadError
                    ? `The decision recorded for this booking could not be loaded: ${loadError}`
                    : "Loading the decision recorded for this booking…"}
                </p>
              )}
            </div>
          ) : (
            <div className="verdict">
              <div className="micro">{row.booked ? capitalize(shipment.status) : "Not solved yet"}</div>
              <div style={{ marginTop: 6, color: "var(--text-2)" }}>
                {row.booked
                  ? loadError
                    ? `Its recorded decision could not be loaded: ${loadError}`
                    : "Loading its recorded decision…"
                  : "Solve to survey every facility for this shipment, or plan all unbooked shipments together."}
              </div>
            </div>
          )}
        </div>
        {record && openTab && (
          <>
            <div className="dtabs">
              {tabs.map(([key, label, count]) => (
                <button
                  key={key}
                  className={key === openTab ? "tab on" : "tab"}
                  onClick={() => setTab(key)}
                >
                  {label}
                  {count !== undefined && <span className="n">{count}</span>}
                </button>
              ))}
            </div>
            <div className="pad">
              {openTab === "route" &&
                (chosen ? (
                  <Timeline rows={timeline(shipment, chosen, facilities, lanes)} />
                ) : (
                  <p className="muted">
                    No route: there is nowhere this shipment can go right now.
                  </p>
                ))}
              {openTab === "why" && <WhyHere record={record} />}
              {openTab === "rejected" && <RuledOut record={record} facilities={facilities} />}
            </div>
          </>
        )}
      </div>
      {/* History is read-only: nothing is solved, committed or changed there. */}
      {editable && readyDraft !== null && (
        <div className="actions">
          <span className="micro">Ready (UTC)</span>
          <input
            className="field"
            type="datetime-local"
            value={readyDraft}
            onChange={(event) => setReadyDraft(event.target.value)}
          />
          <span className="grow" />
          <button className="btn" onClick={() => setReadyDraft(null)}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !readyDraft || readyDraft === shipment.ready_at.slice(0, 16)}
            onClick={() => {
              onSetReady(`${readyDraft}:00+00:00`);
              setReadyDraft(null);
            }}
          >
            Save
          </button>
        </div>
      )}
      {editable && readyDraft === null && (
        <div className="actions">
          <button
            className="btn"
            disabled={busy}
            title="Move readiness; delaying a booked shipment re-optimizes it"
            onClick={() => setReadyDraft(shipment.ready_at.slice(0, 16))}
          >
            Change ready time
          </button>
          <ConfirmButton
            label="Cancel shipment"
            confirm="Confirm cancel?"
            className="btn danger"
            disabled={busy}
            title="Cancel this shipment; a booked one releases its reservations"
            onConfirm={onCancelShipment}
          />
          <span className="grow" />
          {row.inPlan ? (
            <span className="micro">
              {row.noRoute ? "Not in the plan's bookings" : "Booked when the plan is committed"}
            </span>
          ) : (
            !row.booked && (
              <>
                <button className="btn" disabled={busy} onClick={onSolve}>
                  {record ? "Re-solve" : "Solve"}
                </button>
                <button
                  className="btn primary"
                  disabled={busy || !chosen || solve?.committed === true}
                  onClick={onCommit}
                >
                  Commit
                </button>
              </>
            )
          )}
        </div>
      )}
    </aside>
  );
}
