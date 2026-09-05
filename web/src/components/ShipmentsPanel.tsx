/* The worklist (left panel): every shipment as one table row, with what needs
   a decision first. With a batch plan under review, unbooked rows show where
   the plan sends them and the plan bar carries the commit and the discard. */

import { useEffect, useState } from "react";

import type { BatchPlan, FacilitySummary } from "../api";
import { fmtDuration, fmtMoney, fmtRelative, fmtTime } from "../fmt";
import {
  facilityName,
  needsAction,
  originName,
  rejectText,
  sizeLine,
  statusMark,
  uniformReject,
} from "../view";
import type { ShipmentRow } from "../view";
import { ConfirmButton, Mark, Tags } from "./Bits";

interface Props {
  rows: ShipmentRow[];
  facilities: FacilitySummary[];
  selected: string | null;
  plan: BatchPlan | null;
  /** Live head (not replay). */
  live: boolean;
  busy: boolean;
  liveNow: string | null;
  onSelect: (shipmentId: string | null) => void;
  onPlanAll: () => void;
  onCommitPlan: () => void;
  onDiscardPlan: () => void;
  onRebalance: () => void;
}

type Filter = "action" | "booked" | "all";
type SortKey = "urgency" | "id" | "route" | "due" | "eta" | "cost";

const time = (iso: string | null) => (iso ? new Date(iso).getTime() : Infinity);

function compare(key: SortKey, facilities: FacilitySummary[]) {
  const byDue = (a: ShipmentRow, b: ShipmentRow) =>
    time(a.shipment.deadline) - time(b.shipment.deadline);
  const byId = (a: ShipmentRow, b: ShipmentRow) => a.shipment.id.localeCompare(b.shipment.id);
  switch (key) {
    case "urgency":
      return (a: ShipmentRow, b: ShipmentRow) => a.rank - b.rank || byDue(a, b) || byId(a, b);
    case "id":
      return byId;
    case "route":
      return (a: ShipmentRow, b: ShipmentRow) =>
        originName(a.shipment, facilities).localeCompare(originName(b.shipment, facilities));
    case "due":
      return byDue;
    case "eta":
      return (a: ShipmentRow, b: ShipmentRow) => time(a.eta) - time(b.eta);
    case "cost":
      return (a: ShipmentRow, b: ShipmentRow) => (a.cost ?? -1) - (b.cost ?? -1);
  }
}

function Destination({ row, facilities }: { row: ShipmentRow; facilities: FacilitySummary[] }) {
  const { shipment, facilityId, zoneId } = row;
  if (row.noRoute) {
    const cause = uniformReject(row.planRecord);
    return (
      <>
        <span className="bad">No feasible route</span>{" "}
        <span className="sub">{cause ? rejectText(cause) : "every facility ruled out"}</span>
      </>
    );
  }
  if (shipment.destination_point) {
    return (
      <>
        {shipment.destination_point.label}{" "}
        <span className="sub">
          {facilityId
            ? `via ${facilityId}${shipment.hold_days ? `, hold ${shipment.hold_days}d` : ""}`
            : "not routed yet"}
        </span>
      </>
    );
  }
  if (facilityId) {
    return (
      <>
        {facilityName(facilityId, facilities)} <span className="sub nowrap">{zoneId}</span>
      </>
    );
  }
  return <span className="muted">not routed yet</span>;
}

export function ShipmentsPanel({
  rows,
  facilities,
  selected,
  plan,
  live,
  busy,
  liveNow,
  onSelect,
  onPlanAll,
  onCommitPlan,
  onDiscardPlan,
  onRebalance,
}: Props) {
  const [filter, setFilter] = useState<Filter>("action");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");
  const [sort, setSort] = useState<SortKey>("urgency");
  const [ascending, setAscending] = useState(true);

  const passes = (row: ShipmentRow) =>
    filter === "all" || (filter === "action" ? needsAction(row) : row.booked);
  const selectedRow = rows.find((row) => row.shipment.id === selected);
  const selectedHidden = selectedRow !== undefined && !passes(selectedRow);
  // A selection made elsewhere (the map, the schedule, a reservation) must be
  // on screen: widen the filter rather than highlight a row nobody can see.
  useEffect(() => {
    if (selectedHidden) setFilter("all");
  }, [selectedHidden]);

  const counts: Record<Filter, number> = {
    action: rows.filter(needsAction).length,
    booked: rows.filter((row) => row.booked).length,
    all: rows.length,
  };
  const needle = query.trim().toLowerCase();
  const order = compare(sort, facilities);
  const shown = rows
    .filter(passes)
    .filter((row) => kind === "all" || row.kind === kind)
    .filter(
      (row) =>
        !needle ||
        [
          row.shipment.id,
          originName(row.shipment, facilities),
          row.shipment.origin_facility_id,
          row.shipment.destination_point?.label,
          row.facilityId,
          row.facilityId && facilityName(row.facilityId, facilities),
          ...row.shipment.lines.map((line) => line.sku),
        ].some((text) => text && text.toLowerCase().includes(needle)),
    )
    .sort((a, b) => (ascending ? order(a, b) : order(b, a)));

  const sortBy = (key: SortKey) => {
    if (sort === key) setAscending(!ascending);
    else {
      setSort(key);
      setAscending(true);
    }
  };
  const header = (key: SortKey, label: string, className = "") => (
    <th
      className={`sortable ${className}${sort === key ? " sorted" : ""}`}
      onClick={() => sortBy(key)}
    >
      {label}
      {sort === key ? (ascending ? " ↑" : " ↓") : ""}
    </th>
  );

  const unbooked = rows.filter((row) => !row.booked).length;
  const proposed = rows.filter((row) => row.status === "proposed");
  const unplaced = rows.filter((row) => row.noRoute).length;
  const late = proposed.filter((row) => row.slack !== null && row.slack < 0).length;
  const filtered = filter !== "all" || kind !== "all" || needle !== "";

  return (
    <section className="lp">
      <div className="head">
        <div className="tabs">
          {(
            [
              ["action", "Needs action"],
              ["booked", "Booked"],
              ["all", "All"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              className={filter === key ? "tab on" : "tab"}
              onClick={() => setFilter(key)}
            >
              {label}
              <span className="n">{counts[key]}</span>
            </button>
          ))}
        </div>
        <span className="grow" />
        {live && (
          <ConfirmButton
            label="Rebalance"
            confirm="Confirm?"
            disabled={busy || plan !== null}
            title={
              plan
                ? "Commit or discard the plan under review first"
                : "Order transfers that bring stock back to target, and book them"
            }
            onConfirm={onRebalance}
          />
        )}
        {live && !plan && unbooked > 1 && (
          <button
            className="btn primary"
            disabled={busy}
            title="Solve every unbooked shipment together; review the plan before committing"
            onClick={onPlanAll}
          >
            Plan {unbooked} unbooked
          </button>
        )}
      </div>
      <div className="tools">
        <input
          className="field grow"
          value={query}
          placeholder="Search ID, place or SKU"
          aria-label="Search shipments"
          onChange={(event) => setQuery(event.target.value)}
        />
        <select
          className="field"
          value={kind}
          aria-label="Shipment type"
          onChange={(event) => setKind(event.target.value)}
        >
          <option value="all">All types</option>
          <option>Storage</option>
          <option>Delivery</option>
          <option>Transfer</option>
        </select>
      </div>
      {plan ? (
        <div className="plan">
          <div className="txt">
            <div className="micro amber">
              Plan {plan.batch_id} · awaiting your decision
              {plan.meta.status ? ` · solver ${plan.meta.status.toLowerCase()}` : ""}
            </div>
            <div>
              <b>
                {proposed.length} of {proposed.length + unplaced}
              </b>{" "}
              can be booked
              {unplaced > 0 && <span className="dotsep bad">{unplaced} with no route</span>}
              <span className="dotsep">
                {fmtMoney(proposed.reduce((total, row) => total + (row.cost ?? 0), 0))} transport
              </span>
              <span className={late ? "dotsep bad" : "dotsep"}>
                {late ? `${late} late` : "none late"}
              </span>
            </div>
          </div>
          <button
            className="btn"
            disabled={busy}
            title="Drop the plan; nothing was booked"
            onClick={onDiscardPlan}
          >
            Discard
          </button>
          <button
            className="btn primary"
            disabled={busy || proposed.length === 0}
            onClick={onCommitPlan}
          >
            Commit {proposed.length} bookings
          </button>
        </div>
      ) : (
        <div />
      )}
      <div className="scroll">
        <table className="t">
          <thead>
            <tr>
              {header("id", "Shipment")}
              {header("route", "From → to", "c-route")}
              <th className="c-cargo">Cargo</th>
              {header("due", "Due", "c-due")}
              {header("eta", "Arrives", "c-eta")}
              {header("cost", "Cost", "c-cost num")}
              {header("urgency", "Status")}
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const { shipment } = row;
              const origin = originName(shipment, facilities);
              const [label, tone] = statusMark(row.status);
              return (
                <tr
                  key={shipment.id}
                  tabIndex={0}
                  className={shipment.id === selected ? "row sel" : "row"}
                  onClick={() => onSelect(shipment.id === selected ? null : shipment.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") onSelect(shipment.id);
                  }}
                >
                  <td>
                    <div className="m id nowrap">{shipment.id}</div>
                    <div className="micro">{row.kind}</div>
                  </td>
                  <td className="c-route">
                    <div>{origin}</div>
                    <div className="to">
                      <span className="arrow">→</span>{" "}
                      <Destination row={row} facilities={facilities} />
                    </div>
                  </td>
                  <td className="c-cargo">
                    <div className="m nowrap">{sizeLine(shipment)}</div>
                    <Tags shipment={shipment} />
                  </td>
                  <td className="c-due nowrap">
                    {shipment.deadline ? (
                      <>
                        <div className="m">{fmtTime(shipment.deadline)}</div>
                        <div className="sub">{fmtRelative(shipment.deadline, liveNow)}</div>
                      </>
                    ) : (
                      <span className="muted">none</span>
                    )}
                  </td>
                  <td className="c-eta nowrap">
                    {row.eta ? (
                      <>
                        <div className="m">{fmtTime(row.eta)}</div>
                        {row.slack === null ? (
                          <div className="sub">no deadline</div>
                        ) : row.slack >= 0 ? (
                          <div className="sub ok">{fmtDuration(row.slack)} early</div>
                        ) : (
                          <div className="sub bad">{fmtDuration(-row.slack)} late</div>
                        )}
                      </>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td className="c-cost num m nowrap">
                    {row.cost !== null ? fmtMoney(row.cost) : <span className="muted">—</span>}
                  </td>
                  <td>
                    <Mark tone={tone}>{label}</Mark>
                  </td>
                </tr>
              );
            })}
            {shown.length === 0 && (
              <tr>
                <td colSpan={7} className="empty">
                  {rows.length === 0 ? (
                    live ? (
                      "No shipments yet. New shipment registers one."
                    ) : (
                      "Nothing had been registered at this point in the log."
                    )
                  ) : (
                    <>
                      {filter === "action" && kind === "all" && !needle
                        ? "Nothing needs action. "
                        : "No shipments match. "}
                      {filtered && (
                        <button
                          className="link"
                          onClick={() => {
                            setFilter("all");
                            setKind("all");
                            setQuery("");
                          }}
                        >
                          Show all shipments
                        </button>
                      )}
                    </>
                  )}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="foot micro">
        {shown.length} of {rows.length} shipments · times in UTC
      </div>
    </section>
  );
}
