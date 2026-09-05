/* Facility detail (right panel): each zone's next 14 days as a share of that
   day's capacity, the reservations behind the load, and the operations on the
   facility: disrupt it, end or move a disruption, add or resize a zone. */

import { useEffect, useState } from "react";

import { api } from "../api";
import type { DisruptionSummary, FacilityDetail, FacilitySummary, NewZoneInput } from "../api";
import { fmtDay, fmtRelative, fmtTime } from "../fmt";
import { capitalize, disruptionEffect } from "../view";
import { ConfirmButton, Mark } from "./Bits";

export const ZONE_KINDS = ["rack", "cold", "bulk", "yard", "tank"];

/** End a disruption now, or move its end: an end plus a fresh window. */
export function DisruptionControls({
  disruption,
  busy,
  onEnd,
}: {
  disruption: DisruptionSummary;
  busy: boolean;
  onEnd: (disruptionId: string, until: string | null) => void;
}) {
  const [newEnd, setNewEnd] = useState<string | null>(null);
  if (newEnd !== null) {
    return (
      <>
        <input
          className="field"
          type="datetime-local"
          aria-label="New end (UTC)"
          value={newEnd}
          onChange={(event) => setNewEnd(event.target.value)}
        />
        <button
          className="btn sm"
          disabled={busy || !newEnd}
          title="Ends this disruption now and reopens it until the new time"
          onClick={() => {
            onEnd(disruption.id, `${newEnd}:00+00:00`);
            setNewEnd(null);
          }}
        >
          Set end
        </button>
        <button className="btn sm" onClick={() => setNewEnd(null)}>
          Cancel
        </button>
      </>
    );
  }
  return (
    <>
      <button className="btn sm" disabled={busy} onClick={() => onEnd(disruption.id, null)}>
        End now
      </button>
      <button
        className="btn sm"
        disabled={busy}
        onClick={() => setNewEnd(disruption.until_ts.slice(0, 16))}
      >
        Change end
      </button>
    </>
  );
}

interface Props {
  facilityId: string;
  summary: FacilitySummary | null;
  /** Disruptions landing on this facility (facility- or zone-targeted). */
  disruptions: DisruptionSummary[];
  at: string | null;
  live: boolean;
  liveNow: string | null;
  /** A command is in flight: the controls wait for it. */
  busy: boolean;
  onClose: () => void;
  onDisrupt: (kind: string, targetId: string, days: number, magnitude: number) => void;
  onEndDisruption: (disruptionId: string, until: string | null) => void;
  onAddZone: (body: NewZoneInput) => void;
  onSetZoneCapacity: (zoneId: string, slots: number) => void;
  onSelectShipment: (shipmentId: string) => void;
}

const RESERVED_FOR: Record<string, string> = { hold: "Storage", transit: "Cross-dock" };

export function FacilityPanel({
  facilityId,
  summary,
  disruptions,
  at,
  live,
  liveNow,
  busy,
  onClose,
  onDisrupt,
  onEndDisruption,
  onAddZone,
  onSetZoneCapacity,
  onSelectShipment,
}: Props) {
  const [detail, setDetail] = useState<FacilityDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [days, setDays] = useState(3);
  // Held as the percentage the operator reads on the button, not the fraction
  // the command takes: the field and the label must not disagree.
  const [cutPercent, setCutPercent] = useState(50);
  const [resizes, setResizes] = useState<Record<string, string>>({});
  const [addingZone, setAddingZone] = useState(false);
  const [zoneKind, setZoneKind] = useState("rack");
  const [zoneSlots, setZoneSlots] = useState("60");
  const [zoneTempLo, setZoneTempLo] = useState("-25");
  const [zoneTempHi, setZoneTempHi] = useState("5");
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    // While a command is in flight the log is about to move: refetch when it
    // lands (busy → false), so a new zone or capacity shows immediately.
    if (busy) return;
    let cancelled = false;
    setError(null);
    api
      .facility(facilityId, 14, at)
      .then((body) => {
        if (!cancelled) setDetail(body);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [facilityId, at, busy]);

  // A live closure shuts the facility whatever its standing `open` flag says.
  const closure = disruptions.find(
    (d) => d.status === "active" && d.kind === "facility_closed" && d.target_id === facilityId,
  );
  const shut = closure !== undefined || summary?.open === false;
  const zones = detail?.facility_id === facilityId ? detail.zones : null;

  const submitZone = () => {
    const slots = Number(zoneSlots);
    if (!Number.isFinite(slots) || slots <= 0) {
      setProblem("A zone needs a positive slot capacity.");
      return;
    }
    const cold = zoneKind === "cold";
    const lo = Number(zoneTempLo);
    const hi = Number(zoneTempHi);
    if (cold && (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi)) {
      setProblem("A cold zone needs an ordered temperature band (low ≤ high).");
      return;
    }
    setProblem(null);
    setAddingZone(false);
    onAddZone({
      kind: zoneKind,
      slots: Math.round(slots),
      temp_c: cold ? [Math.round(lo), Math.round(hi)] : null,
    });
  };

  const resize = (zoneId: string) => {
    const text = (resizes[zoneId] ?? "").trim();
    const slots = Number(text);
    if (text === "" || !Number.isFinite(slots) || slots <= 0) {
      setProblem("Resize needs a positive slot count.");
      return;
    }
    setProblem(null);
    onSetZoneCapacity(zoneId, Math.round(slots));
  };

  const period = `${days}d`;

  return (
    <aside className="rp">
      <div className="scroll">
        <div className="pad">
          <div className="d-top">
            <span className="m" style={{ fontSize: 14 }}>
              {facilityId}
            </span>
            {shut ? <Mark tone="bad">Closed</Mark> : <Mark tone="ok">Open</Mark>}
            <span className="grow" />
            <button className="x" onClick={onClose} aria-label="Close">
              ✕
            </button>
          </div>
          <div className="d-title">{summary?.name ?? facilityId}</div>
          {summary && (
            <div className="micro" style={{ marginTop: 6 }}>
              {Math.round(summary.utilization * 100)}% used today · {summary.zones.length}{" "}
              {summary.zones.length === 1 ? "zone" : "zones"}
            </div>
          )}

          {disruptions.map((disruption) => (
            <div
              key={disruption.id}
              className={disruption.kind === "facility_closed" ? "banner" : "banner cut"}
            >
              <b>
                {disruption.kind === "facility_closed"
                  ? "Facility closed"
                  : `${disruption.target_id}: ${disruptionEffect(disruption)}`}
                {disruption.status === "upcoming" ? " (upcoming)" : ""}
              </b>
              <span className="m">
                {disruption.id} · {fmtTime(disruption.from_ts)} until {fmtTime(disruption.until_ts)}{" "}
                ({fmtRelative(disruption.until_ts, liveNow)})
                {disruption.detail ? ` · ${disruption.detail}` : ""}
              </span>
              {live && (
                <div className="banner-row">
                  <DisruptionControls disruption={disruption} busy={busy} onEnd={onEndDisruption} />
                </div>
              )}
            </div>
          ))}

          <p className="micro" style={{ margin: "18px 0 8px" }}>
            Zones · next 14 days
          </p>
          {error && <p className="problem">{error}</p>}
          {!zones && !error && <p className="muted">Loading…</p>}
          {zones?.map((zone) => {
            const today = zone.buckets[0];
            const limited = zone.buckets.some((bucket) => bucket.capacity.slots !== null);
            return (
              <div key={zone.id} className="zone">
                <div className="zone-h">
                  <span className="m id" style={{ fontSize: 13.5 }}>
                    {zone.id}
                  </span>
                  <span className="micro">{zone.kind}</span>
                  <span className="grow" />
                  <span className="m">
                    {today?.occupancy.slots ?? 0}
                    <span className="muted">
                      {today && today.capacity.slots !== null
                        ? ` / ${today.capacity.slots} slots today`
                        : " slots · no slot limit"}
                    </span>
                  </span>
                </div>
                {limited && (
                  <>
                    <div className="bars">
                      {zone.buckets.map((bucket) => {
                        const capacity = bucket.capacity.slots;
                        const occupied = bucket.occupancy.slots;
                        // A day with no capacity left at all (a zone taken
                        // offline) and goods in it is as overbooked as a day
                        // can be: it pins to the top of the chart.
                        const share =
                          capacity !== null && capacity > 0
                            ? occupied / capacity
                            : occupied > 0
                              ? 1.5
                              : 0;
                        return (
                          <div
                            key={bucket.day}
                            className="slot"
                            title={
                              `${fmtDay(bucket.day)}: ${occupied} / ${capacity ?? "no limit"} slots` +
                              (capacity ? ` (${Math.round(share * 100)}%)` : "")
                            }
                          >
                            <i
                              className={share > 1 ? "over" : undefined}
                              style={{ height: `${(Math.min(share, 1.5) / 1.5) * 100}%` }}
                            />
                          </div>
                        );
                      })}
                    </div>
                    <div className="axis micro">
                      <span>{fmtDay(zone.buckets[0]?.day)}</span>
                      <span>share of each day's capacity · dashed = 100%</span>
                      <span>{fmtDay(zone.buckets[zone.buckets.length - 1]?.day)}</span>
                    </div>
                  </>
                )}
                {zone.reservations.length > 0 && (
                  <table className="t tight inset">
                    <thead>
                      <tr>
                        <th>Reserved for</th>
                        <th>Why</th>
                        <th className="num">Slots</th>
                        <th>From</th>
                        <th>Until</th>
                      </tr>
                    </thead>
                    <tbody>
                      {zone.reservations.map((reservation) => (
                        <tr key={reservation.id}>
                          <td>
                            <button
                              className="link m"
                              onClick={() => onSelectShipment(reservation.holder)}
                            >
                              {reservation.holder}
                            </button>
                          </td>
                          <td>{RESERVED_FOR[reservation.role] ?? capitalize(reservation.role)}</td>
                          <td className="num m">{reservation.size.slots}</td>
                          <td className="m nowrap">{fmtTime(reservation.from_ts)}</td>
                          <td className="m nowrap">{fmtTime(reservation.until_ts)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {zone.lots.length > 0 && (
                  <div className="sub" style={{ marginTop: 8 }}>
                    In stock:{" "}
                    {zone.lots
                      .map(
                        (lot) =>
                          `${lot.sku} × ${lot.quantity}${lot.compat_class ? ` (${lot.compat_class})` : ""}`,
                      )
                      .join(", ")}
                  </div>
                )}
                {live && (
                  <div className="zone-acts">
                    <button
                      className="btn sm"
                      disabled={busy}
                      onClick={() => onDisrupt("zone_offline", zone.id, days, 1.0)}
                    >
                      Take offline {period}
                    </button>
                    <button
                      className="btn sm"
                      disabled={busy}
                      onClick={() => onDisrupt("capacity_reduced", zone.id, days, cutPercent / 100)}
                    >
                      Cut {cutPercent}% {period}
                    </button>
                    <span className="grow" />
                    <input
                      className="field short"
                      style={{ height: 26 }}
                      value={resizes[zone.id] ?? ""}
                      placeholder="slots"
                      aria-label={`New slot capacity for ${zone.id}`}
                      onChange={(event) =>
                        setResizes((current) => ({ ...current, [zone.id]: event.target.value }))
                      }
                    />
                    <button
                      className="btn sm"
                      disabled={busy}
                      title="Set this zone's base slot capacity (disruption cuts still apply)"
                      onClick={() => resize(zone.id)}
                    >
                      Resize
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {live && (
        <div className="actions">
          {problem && (
            <span className="problem" style={{ flexBasis: "100%" }}>
              {problem}
            </span>
          )}
          {addingZone ? (
            <>
              <select
                className="field"
                value={zoneKind}
                aria-label="Zone kind"
                onChange={(event) => setZoneKind(event.target.value)}
              >
                {ZONE_KINDS.map((kind) => (
                  <option key={kind}>{kind}</option>
                ))}
              </select>
              <input
                className="field short"
                value={zoneSlots}
                aria-label="Slots"
                onChange={(event) => setZoneSlots(event.target.value)}
              />
              <span className="micro">slots</span>
              {zoneKind === "cold" && (
                <>
                  <input
                    className="field short"
                    value={zoneTempLo}
                    aria-label="Lowest temperature"
                    onChange={(event) => setZoneTempLo(event.target.value)}
                  />
                  <span className="micro">…</span>
                  <input
                    className="field short"
                    value={zoneTempHi}
                    aria-label="Highest temperature"
                    onChange={(event) => setZoneTempHi(event.target.value)}
                  />
                  <span className="micro">°C</span>
                </>
              )}
              <span className="grow" />
              <button className="btn" onClick={() => setAddingZone(false)}>
                Cancel
              </button>
              <button className="btn primary" disabled={busy} onClick={submitZone}>
                Add zone
              </button>
            </>
          ) : (
            <>
              <label className="check micro">
                Days
                <input
                  className="field short"
                  type="number"
                  min={1}
                  max={30}
                  value={days}
                  onChange={(event) => setDays(Math.max(1, Number(event.target.value) || 1))}
                />
              </label>
              <label className="check micro">
                Cut %
                <input
                  className="field short"
                  type="number"
                  min={10}
                  max={100}
                  step={5}
                  value={cutPercent}
                  onChange={(event) =>
                    setCutPercent(
                      Math.min(100, Math.max(10, Math.round(Number(event.target.value) || 50))),
                    )
                  }
                />
              </label>
              <span className="grow" />
              <button className="btn" disabled={busy || !zones} onClick={() => setAddingZone(true)}>
                Add zone
              </button>
              {/* A facility that is already shut has nothing to close: what
                  can be done to a standing closure is on its notice above. */}
              {closure ? (
                <span className="micro">Already closed by {closure.id}</span>
              ) : (
                <ConfirmButton
                  label={`Close for ${days} ${days === 1 ? "day" : "days"}`}
                  confirm="Confirm close?"
                  className="btn danger"
                  disabled={busy}
                  title="Stops routing in, out and through, then re-optimizes"
                  onConfirm={() => onDisrupt("facility_closed", facilityId, days, 1.0)}
                />
              )}
            </>
          )}
        </div>
      )}
    </aside>
  );
}
