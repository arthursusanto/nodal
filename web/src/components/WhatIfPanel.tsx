/* What-if: compose hypothetical changes, run them against a copy of the
   network, and compare with the untouched baseline. The changes are written
   in the engine's own grammar; nothing here touches the log. */

import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { api } from "../api";
import type { FacilitySummary, ShipmentSummary, WhatIfResult } from "../api";
import { fmtMoney, fmtTime, fmtTrapped } from "../fmt";

/** The engine's plain-text report carries ISO stamps; show them the UI's way. */
const readableStamps = (text: string) =>
  text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?/g, (m) =>
    `${fmtTime(m)} UTC`,
  );

type Change = "close" | "cut" | "delay" | "spike";

interface Props {
  facilities: FacilitySummary[];
  shipments: ShipmentSummary[];
  /** History stamp: a scenario under a history header runs at that time, not live. */
  at: string | null;
  onSelectShipment: (shipmentId: string) => void;
}

function Delta({ from, to, money, moreIsGood }: { from: number; to: number; money?: boolean; moreIsGood?: boolean }) {
  const change = to - from;
  if (!change) return <span className="muted">no change</span>;
  const size = money ? fmtMoney(Math.abs(change)) : Math.abs(change);
  return (
    <span className={change > 0 === (moreIsGood ?? false) ? "ok" : "bad"}>
      {change > 0 ? "+" : "−"}
      {size}
    </span>
  );
}

export function WhatIfPanel({ facilities, shipments, at, onSelectShipment }: Props) {
  // The busiest hub: closing it is the hypothesis that moves things.
  const busiest = [...facilities].sort(
    (a, b) => b.utilization - a.utilization || a.id.localeCompare(b.id),
  )[0];
  const zoneIds = facilities.flatMap((facility) => facility.zones.map((zone) => zone.id));
  const delayable = shipments.filter((s) => s.status === "planned" || s.status === "allocated");

  const [change, setChange] = useState<Change>("close");
  const [facilityId, setFacilityId] = useState(busiest?.id ?? "");
  const [zoneId, setZoneId] = useState(zoneIds[0] ?? "");
  const [shipmentId, setShipmentId] = useState(delayable[0]?.id ?? "");
  const [days, setDays] = useState(7);
  const [percent, setPercent] = useState(50);
  const [hours, setHours] = useState(24);
  const [count, setCount] = useState(5);
  const [slots, setSlots] = useState(12);
  const [events, setEvents] = useState<string[]>([]);
  const [result, setResult] = useState<WhatIfResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Moving to a different time invalidates a result computed at the old one.
  useEffect(() => {
    setResult(null);
  }, [at]);

  const line =
    change === "close"
      ? facilityId && `close ${facilityId} ${days}d`
      : change === "cut"
        ? zoneId && `cut ${zoneId} ${percent / 100} ${days}d`
        : change === "delay"
          ? shipmentId && `delay ${shipmentId} ${hours}h`
          : `spike ${count} ${slots}`;

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setResult(await api.whatif(events, at));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  const number = (
    label: string,
    value: number,
    set: (value: number) => void,
    min: number,
    max: number,
  ): ReactNode => (
    <label className="f">
      <span className="micro">{label}</span>
      <input
        className="field"
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(event) =>
          set(Math.min(max, Math.max(min, Math.round(Number(event.target.value) || min))))
        }
      />
    </label>
  );
  const target = (
    label: string,
    value: string,
    set: (value: string) => void,
    options: [string, string][],
  ): ReactNode => (
    <label className="f">
      <span className="micro">{label}</span>
      <select className="field" value={value} onChange={(event) => set(event.target.value)}>
        {options.map(([id, text]) => (
          <option key={id} value={id}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );

  // Everything every hypothetical closure would strand, across the
  // re-optimizations the scenario ran. It never re-routes, so it never shows
  // up as a change: this is the only place it can be seen.
  const trapped = result ? result.reopts.flatMap((reopt) => reopt.trapped) : [];
  const reopt = result?.reopts[0];

  return (
    <section className="sheet one">
      <div className="two">
        <div className="pad">
          <div className="d-title">What if</div>
          <p style={{ margin: "6px 0 16px", color: "var(--text-2)" }}>
            Try a change against a copy of the network{at ? ` as of ${fmtTime(at)} UTC` : ""}. The
            log is never touched.
          </p>
          <div className="form">
            <label className="f">
              <span className="micro">Change</span>
              <select
                className="field"
                value={change}
                onChange={(event) => setChange(event.target.value as Change)}
              >
                <option value="close">Close a facility</option>
                <option value="cut">Cut a zone's capacity</option>
                <option value="delay">Delay a shipment</option>
                <option value="spike">Demand spike</option>
              </select>
            </label>
            <div className="rowf">
              {change === "close" && (
                <>
                  {target(
                    "Facility",
                    facilityId,
                    setFacilityId,
                    facilities.map((f) => [f.id, `${f.id} · ${f.name}`]),
                  )}
                  {number("Days", days, setDays, 1, 365)}
                </>
              )}
              {change === "cut" && (
                <>
                  {target(
                    "Zone",
                    zoneId,
                    setZoneId,
                    zoneIds.map((id) => [id, id]),
                  )}
                  {number("Cut %", percent, setPercent, 1, 100)}
                  {number("Days", days, setDays, 1, 365)}
                </>
              )}
              {change === "delay" && (
                <>
                  {target(
                    "Shipment",
                    shipmentId,
                    setShipmentId,
                    delayable.map((s) => [s.id, s.id]),
                  )}
                  {number("Hours", hours, setHours, 1, 720)}
                </>
              )}
              {change === "spike" && (
                <>
                  {number("New shipments", count, setCount, 1, 200)}
                  {number("Slots each", slots, setSlots, 1, 1000)}
                </>
              )}
            </div>
            <div>
              <button
                className="btn"
                disabled={!line}
                onClick={() => {
                  if (!line) return;
                  setEvents((current) => [...current, line]);
                  setResult(null);
                }}
              >
                Add to scenario
              </button>
            </div>
          </div>
          <p className="micro" style={{ margin: "22px 0 8px" }}>
            In this scenario
          </p>
          <div className="chips" style={{ marginBottom: 16 }}>
            {events.map((text, index) => (
              <span key={`${text}-${index}`} className="chipx">
                {text}
                <button
                  aria-label="Remove"
                  onClick={() => {
                    setEvents((current) => current.filter((_, i) => i !== index));
                    setResult(null);
                  }}
                >
                  ✕
                </button>
              </span>
            ))}
            {events.length === 0 && <span className="muted">Nothing yet</span>}
          </div>
          <button
            className="btn primary"
            disabled={busy || events.length === 0}
            onClick={() => void run()}
          >
            {busy ? "Running…" : "Run scenario"}
          </button>
        </div>
        <div className="pad">
          {error && <p className="problem">{error}</p>}
          {!result && !error && (
            <p className="muted">
              Add at least one change, then run the scenario. Nothing is written to the log.
            </p>
          )}
          {result && (
            <>
              <p className="micro">Scenario against the baseline · as of {fmtTime(result.at)} UTC</p>
              <div className="cmp">
                <div>
                  <span className="micro">Shipments booked</span>
                  <b>{result.fork.allocated}</b>
                  <span className="sub">was {result.baseline.allocated} · </span>
                  <Delta from={result.baseline.allocated} to={result.fork.allocated} moreIsGood />
                </div>
                <div>
                  <span className="micro">Left unassigned</span>
                  <b>{result.fork.unassigned}</b>
                  <span className="sub">was {result.baseline.unassigned} · </span>
                  <Delta from={result.baseline.unassigned} to={result.fork.unassigned} />
                </div>
                {/* Incumbent bookings count at $0: only decisions the scenario
                    makes, or re-makes, carry transport cost. */}
                <div>
                  <span className="micro">Cost of new routes</span>
                  <b>{fmtMoney(result.fork.cost_cents)}</b>
                  <span className="sub">was {fmtMoney(result.baseline.cost_cents)} · </span>
                  <Delta from={result.baseline.cost_cents} to={result.fork.cost_cents} money />
                </div>
              </div>
              <p className="micro">
                {result.changes.length} {result.changes.length === 1 ? "shipment" : "shipments"}{" "}
                re-routed
                {reopt ? ` · tier ${reopt.tier} re-optimization · ${reopt.affected.length} affected` : ""}
              </p>
              {result.changes.length > 0 ? (
                <table className="t inset">
                  <thead>
                    <tr>
                      <th>Shipment</th>
                      <th>Baseline</th>
                      <th>In this scenario</th>
                      <th className="num">Cost change</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.changes.map((row) => (
                      <tr
                        key={row.shipment_id}
                        tabIndex={0}
                        className="row"
                        onClick={() => onSelectShipment(row.shipment_id)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") onSelectShipment(row.shipment_id);
                        }}
                      >
                        <td className="m id">{row.shipment_id}</td>
                        <td>
                          {row.before ? (
                            <>
                              <b>{row.before[0]}</b> <span className="sub">{row.before[1]}</span>
                            </>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          {row.after ? (
                            <>
                              <b>{row.after[0]}</b> <span className="sub">{row.after[1]}</span>
                            </>
                          ) : (
                            <span className="bad">Unassigned</span>
                          )}
                        </td>
                        <td className="num m">
                          <Delta from={0} to={row.cost_delta_cents} money />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="sub" style={{ marginTop: 8 }}>
                  No decisions change under this scenario.
                </p>
              )}
              {trapped.length > 0 ? (
                <div className="banner">
                  <b>
                    {trapped.length} {trapped.length === 1 ? "shipment" : "shipments"} would be
                    trapped
                  </b>
                  {fmtTrapped(trapped)}
                </div>
              ) : (
                <p className="sub" style={{ marginTop: 12 }}>
                  No cargo would be trapped.
                </p>
              )}
              <details style={{ marginTop: 18 }}>
                <summary className="link" style={{ cursor: "pointer" }}>
                  Engine report
                </summary>
                <pre className="report">{readableStamps(result.rendered)}</pre>
              </details>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
