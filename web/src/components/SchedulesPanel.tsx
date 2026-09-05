/* Schedule: one row per window the booked goods occupy, every dwell on the way
   and the last mile that ends a delivery, in time order and grouped by day. A
   shipment fills as many rows as it has windows. */

import { Fragment, useEffect, useState } from "react";

import { api } from "../api";
import type { FacilitySummary, MovementRole, ScheduleData } from "../api";
import { fmtDay, fmtDuration, fmtTime } from "../fmt";
import { facilityName, minutesBetween, statusMark } from "../view";
import { Mark } from "./Bits";

const ROLE: Record<MovementRole, string> = {
  entry: "Entry",
  transit: "Cross-dock",
  hold: "Storage / hold",
  exit: "Exit",
  last_mile: "Last mile",
};

interface Props {
  at: string | null;
  /** The log head the view was opened at: a move refetches. */
  version: number | undefined;
  facilities: FacilitySummary[];
  onSelectShipment: (shipmentId: string) => void;
}

const clock = (iso: string) => fmtTime(iso).split(" · ")[1] ?? "";

export function SchedulesPanel({ at, version, facilities, onSelectShipment }: Props) {
  const [data, setData] = useState<ScheduleData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [facility, setFacility] = useState("all");
  const [role, setRole] = useState("all");
  const [query, setQuery] = useState("");

  useEffect(() => {
    let cancelled = false;
    api
      .schedules(at)
      .then((body) => {
        if (!cancelled) setData(body);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [at, version]);

  const movements = data?.movements ?? [];
  const facilityIds = [...new Set(movements.map((m) => m.facility_id))].sort();
  const needle = query.trim().toLowerCase();
  const rows = movements
    .filter(
      (m) =>
        (facility === "all" || m.facility_id === facility) &&
        (role === "all" || m.role === role) &&
        (!needle || m.shipment_id.toLowerCase().includes(needle)),
    )
    .sort((a, b) => (a.arrive ?? "").localeCompare(b.arrive ?? ""));
  const perDay = new Map<string, number>();
  for (const m of rows) perDay.set(fmtDay(m.arrive), (perDay.get(fmtDay(m.arrive)) ?? 0) + 1);
  const filtered = facility !== "all" || role !== "all" || needle !== "";

  return (
    <section className="sheet">
      <div className="tools">
        <select
          className="field"
          value={facility}
          aria-label="Facility"
          onChange={(event) => setFacility(event.target.value)}
        >
          <option value="all">All facilities</option>
          {facilityIds.map((id) => (
            <option key={id} value={id}>
              {id} · {facilityName(id, facilities)}
            </option>
          ))}
        </select>
        <select
          className="field"
          value={role}
          aria-label="Stop type"
          onChange={(event) => setRole(event.target.value)}
        >
          <option value="all">All stop types</option>
          {Object.entries(ROLE).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <input
          className="field"
          style={{ width: 240 }}
          value={query}
          placeholder="Search shipment ID"
          aria-label="Search schedule"
          onChange={(event) => setQuery(event.target.value)}
        />
        <span className="grow" />
        {/* Rows are windows, not shipments: say both, or the count reads as a
            queue that suddenly grew. */}
        <span className="micro">
          {rows.length} booked windows · {new Set(rows.map((m) => m.shipment_id)).size} shipments
        </span>
      </div>
      <div className="scroll">
        <table className="t tight">
          <thead>
            <tr>
              <th>Arrives</th>
              <th>Shipment</th>
              <th>Stop</th>
              <th>Where</th>
              <th>Leaves</th>
              <th className="num">Stays</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((movement, index) => {
              const day = fmtDay(movement.arrive);
              const newDay = index === 0 || fmtDay(rows[index - 1]!.arrive) !== day;
              // A window with no length, the last mile, has no departure to
              // state; showing the arrival twice would read as a stay.
              const stays =
                movement.arrive !== null &&
                movement.depart !== null &&
                movement.depart !== movement.arrive;
              const [label, tone] = statusMark(movement.status);
              return (
                <Fragment key={movement.id}>
                  {newDay && (
                    <tr className="group">
                      <td colSpan={7}>
                        <span className="micro amber">{day}</span>
                        <span className="micro">&ensp;{perDay.get(day)} windows</span>
                      </td>
                    </tr>
                  )}
                  <tr
                    tabIndex={0}
                    className="row"
                    onClick={() => onSelectShipment(movement.shipment_id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") onSelectShipment(movement.shipment_id);
                    }}
                  >
                    <td className="m nowrap">{movement.arrive ? clock(movement.arrive) : "—"}</td>
                    <td className="m id">{movement.shipment_id}</td>
                    <td>{ROLE[movement.role]}</td>
                    <td>
                      {movement.role === "last_mile" ? (
                        <>
                          {/* The last mile ends at the customer; the facility
                              is only where it departs from. */}
                          {movement.customer_label ?? "customer"}{" "}
                          <span className="sub">from {movement.facility_id}</span>
                        </>
                      ) : (
                        <>
                          <span className="m id">{movement.facility_id}</span>&ensp;
                          {facilityName(movement.facility_id, facilities)}
                          {movement.zone_id && <span className="sub"> {movement.zone_id}</span>}
                        </>
                      )}
                    </td>
                    <td className="m nowrap">
                      {stays ? fmtTime(movement.depart) : <span className="muted">—</span>}
                    </td>
                    <td className="num m nowrap">
                      {stays ? (
                        fmtDuration(minutesBetween(movement.arrive!, movement.depart!))
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      <Mark tone={tone}>{label}</Mark>
                    </td>
                  </tr>
                </Fragment>
              );
            })}
            {error && (
              <tr>
                <td colSpan={7} className="empty problem">
                  {error}
                </td>
              </tr>
            )}
            {data && rows.length === 0 && (
              <tr>
                <td colSpan={7} className="empty">
                  {filtered ? "Nothing booked matches these filters. " : "Nothing is booked yet."}
                  {filtered && (
                    <button
                      className="link"
                      onClick={() => {
                        setFacility("all");
                        setRole("all");
                        setQuery("");
                      }}
                    >
                      Clear filters
                    </button>
                  )}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="foot micro">
        One row per window a booked shipment occupies a facility, plus each delivery's last mile ·
        UTC
      </div>
    </section>
  );
}
