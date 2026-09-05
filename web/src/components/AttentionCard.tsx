/* What an operator should look at first, floating over the map: shipments
   nothing can route, trapped cargo, live disruptions and full facilities.
   Each line opens the thing it names. */

import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import type { DisruptionSummary, FacilitySummary } from "../api";
import { fmtRelative, fmtTime } from "../fmt";
import { disruptionEffect, rejectText, trappedAt, uniformReject } from "../view";
import type { ShipmentRow, Tone } from "../view";
import { Mark } from "./Bits";

interface Props {
  /** The window is wide enough for the open card to sit beside the network. */
  wide: boolean;
  rows: ShipmentRow[];
  facilities: FacilitySummary[];
  disruptions: DisruptionSummary[];
  liveNow: string | null;
  onSelectShipment: (shipmentId: string) => void;
  onOpenFacility: (facilityId: string) => void;
  onOpenNetwork: () => void;
}

interface Item {
  key: string;
  tone: Tone;
  label: string;
  text: ReactNode;
  open: () => void;
}

export function AttentionCard({
  wide,
  rows,
  facilities,
  disruptions,
  liveNow,
  onSelectShipment,
  onOpenFacility,
  onOpenNetwork,
}: Props) {
  const [open, setOpen] = useState(wide);
  useEffect(() => {
    if (!wide) setOpen(false);
  }, [wide]);
  const items: Item[] = [];
  for (const row of rows.filter((r) => r.noRoute)) {
    const cause = uniformReject(row.planRecord);
    items.push({
      key: `route-${row.shipment.id}`,
      tone: "bad",
      label: "No route",
      text: (
        <>
          <b>{row.shipment.id}</b> can't be routed:{" "}
          {cause ? rejectText(cause) : "every facility was ruled out"}
        </>
      ),
      open: () => onSelectShipment(row.shipment.id),
    });
  }
  for (const row of rows.filter((r) => r.shipment.trapped && !r.noRoute)) {
    items.push({
      key: `trapped-${row.shipment.id}`,
      tone: "bad",
      label: "Trapped",
      text: (
        <>
          <b>{row.shipment.id}</b> is trapped at {trappedAt(row.shipment, facilities)}; only an
          operator can clear it
        </>
      ),
      open: () => onSelectShipment(row.shipment.id),
    });
  }
  for (const disruption of disruptions.filter((d) => d.status === "active")) {
    const facilityId = disruption.facility_id;
    items.push({
      key: disruption.id,
      tone: "warn",
      label: disruption.kind === "facility_closed" ? "Closure" : "Disruption",
      text: (
        <>
          <b>{disruption.target_id}</b> {disruptionEffect(disruption)} until{" "}
          {fmtTime(disruption.until_ts)}{" "}
          <span className="muted">{fmtRelative(disruption.until_ts, liveNow)}</span>
        </>
      ),
      open: facilityId ? () => onOpenFacility(facilityId) : onOpenNetwork,
    });
  }
  const closed = new Set(
    disruptions
      .filter((d) => d.status === "active" && d.kind === "facility_closed")
      .map((d) => d.target_id),
  );
  const full = facilities
    .filter((f) => f.utilization >= 0.9 && !closed.has(f.id))
    .sort((a, b) => b.utilization - a.utilization);
  if (full.length > 0) {
    items.push({
      key: "capacity",
      tone: "warn",
      label: "Capacity",
      text: (
        <>
          {full.length} {full.length === 1 ? "facility" : "facilities"} at 90% or more:{" "}
          {full.map((facility, index) => (
            <span key={facility.id}>
              {index > 0 && ", "}
              <b>{facility.id}</b> {Math.round(facility.utilization * 100)}%
            </span>
          ))}
        </>
      ),
      open: onOpenNetwork,
    });
  }
  if (items.length === 0) return null;
  return (
    <aside className={open ? "float attn" : "float attn shut"}>
      <button className="micro attn-h" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>Needs attention</span>
        <span>
          <span className="bad">{items.length}</span> {open ? "−" : "+"}
        </span>
      </button>
      {open &&
        items.map((item) => (
          <button key={item.key} className="item" onClick={item.open}>
            <Mark tone={item.tone}>{item.label}</Mark>
            <span>{item.text}</span>
          </button>
        ))}
    </aside>
  );
}
