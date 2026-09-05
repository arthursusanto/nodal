/* What the engine recorded, in the words an operator reads: status marks,
   rejection sentences, score-factor names, and the one row per shipment the
   worklist, the detail panel and the attention card all draw from. */

import type {
  BatchPlan,
  DecisionRecord,
  DisruptionSummary,
  FacilitySummary,
  Reject,
  RejectedFacility,
  ShipmentSummary,
} from "./api";
import { fmtDay, fmtDuration, fmtTemp, fmtTime, fmtWeight } from "./fmt";

export type Tone = "ok" | "bad" | "amber" | "warn" | "off";

export const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "DEADLINE_UNREACHABLE" / "inv_balance" → "Deadline unreachable" / "Inv balance". */
export const pretty = (id: string) => capitalize(id.replace(/[_.]/g, " ").toLowerCase());

/** Minutes from one engine timestamp to another. Records stamp "…Z" and read
    models "+00:00": both are parsed, never compared as strings. */
export const minutesBetween = (from: string, to: string) =>
  (new Date(to).getTime() - new Date(from).getTime()) / 60000;

export const fmtKm = (km: number) => `${Math.round(km).toLocaleString("en-US")} km`;

export function facilityName(id: string, facilities: FacilitySummary[]): string {
  return facilities.find((f) => f.id === id)?.name ?? id;
}

/** "BOM · Mumbai Nhava Sheva": id plus name when the facility is known. */
export function facilityLabel(id: string, facilities: FacilitySummary[]): string {
  const facility = facilities.find((f) => f.id === id);
  return facility ? `${facility.id} · ${facility.name}` : id;
}

export function originName(shipment: ShipmentSummary, facilities: FacilitySummary[]): string {
  if (shipment.origin_facility_id) return facilityName(shipment.origin_facility_id, facilities);
  return shipment.origin_label ?? "Unknown origin";
}

/** Where trapped cargo physically sits: the facility it was standing in when
    the closure landed, which is the shipment's own origin facility. */
export function trappedAt(shipment: ShipmentSummary, facilities: FacilitySummary[]): string {
  return shipment.origin_facility_id
    ? facilityLabel(shipment.origin_facility_id, facilities)
    : (shipment.origin_label ?? "its origin");
}

/** What a disruption does to its target, as the end of a sentence. */
export function disruptionEffect(disruption: DisruptionSummary): string {
  switch (disruption.kind) {
    case "facility_closed":
      return "closed";
    case "zone_offline":
      return "offline";
    case "capacity_reduced":
      return `capacity cut by ${Math.round(disruption.magnitude * 100)}%`;
    default:
      return pretty(disruption.kind).toLowerCase();
  }
}

export const sizeLine = (shipment: ShipmentSummary) =>
  [fmtWeight(shipment.size.weight_g), `${shipment.size.slots} slots`].filter(Boolean).join(" · ");

export const FACTOR: Record<string, string> = {
  transport_cost: "Transport cost",
  travel_time: "Travel time",
  lateness_risk: "Lateness risk",
  congestion: "Destination congestion",
  inv_balance: "Inventory balance",
  capacity_preservation: "Capacity kept free for later",
  transfers: "Number of transfers",
  op_risk: "Operational risk",
  "coldchain.excursion": "Cold-chain excursion risk",
};

const CONSTRAINT: Record<string, string> = {
  DEADLINE_UNREACHABLE: "Can't arrive before the deadline",
  DELIVERY_DEADLINE_UNREACHABLE: "Can't deliver before the deadline",
  COLDCHAIN_CERT: "Not cold-chain certified",
  FACILITY_CLOSED: "Facility closed",
  ORIGIN_CLOSED: "Origin is closed",
  NO_ELIGIBLE_ZONE: "No suitable zone",
  STOP_NO_STAGING: "No staging space on the way",
  ZONE_KIND: "Wrong zone type",
  TEMP_RANGE: "Temperature not controlled",
  CAPACITY: "Not enough capacity",
  NO_ROUTE: "No route from the origin",
  LANE_BLOCKED: "Lane blocked",
};

export const constraintName = (id: string) => CONSTRAINT[id] ?? pretty(id);

const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function fmtValue(value: unknown): string {
  if (typeof value === "string") {
    if (ISO_STAMP.test(value)) return fmtTime(value);
    if (ISO_DAY.test(value)) return fmtDay(value);
    return value;
  }
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(3);
  if (Array.isArray(value)) return value.map(fmtValue).join(", ");
  return JSON.stringify(value);
}

/** A rejection as a sentence. Constraints this table does not know (a pack's
    own, a newer engine's) fall back to the data exactly as recorded. */
export function rejectText(verdict: Reject): string {
  const d = verdict.data;
  const text = (key: string) => (typeof d[key] === "string" ? (d[key] as string) : null);
  const eta = text("eta");
  const deadline = text("deadline");
  const facility = text("facility");
  const disruption = text("disruption");
  switch (verdict.constraint_id) {
    case "DEADLINE_UNREACHABLE":
      if (eta && deadline) {
        return `would arrive ${fmtTime(eta)}, ${fmtDuration(minutesBetween(deadline, eta))} after the deadline`;
      }
      break;
    case "COLDCHAIN_CERT":
      if (typeof d.max_temp === "number") {
        return `no cold-chain certificate (needed at ≤ ${d.max_temp} °C)`;
      }
      break;
    case "FACILITY_CLOSED":
      if (disruption) return `closed by ${disruption}`;
      break;
    case "ORIGIN_CLOSED": {
      const until = text("until");
      if (facility && disruption) {
        return `origin ${facility} is closed${until ? ` until ${fmtTime(until)}` : ""} (${disruption})`;
      }
      break;
    }
    case "NO_ELIGIBLE_ZONE":
      return "no zone here can take this cargo";
    case "STOP_NO_STAGING":
      if (facility) return `no staging space at ${facility} on the way`;
      break;
    case "ZONE_KIND":
      if (text("kind") && Array.isArray(d.wanted)) {
        return `${text("kind")} zone, needs ${d.wanted.join(" or ")}`;
      }
      break;
    case "TEMP_RANGE":
      if (Array.isArray(d.required) && d.required.length === 2) {
        const held =
          Array.isArray(d.zone_range) && d.zone_range.length === 2
            ? fmtTemp(d.zone_range as [number, number])
            : "uncontrolled";
        return `${held} temperature, needs ${fmtTemp(d.required as [number, number])}`;
      }
      break;
    case "CAPACITY":
      if (d.need !== undefined && text("dimension") && d.headroom !== undefined) {
        const day = text("day");
        return `needs ${fmtValue(d.need)} ${text("dimension")}, headroom ${fmtValue(d.headroom)}${day ? ` on ${fmtDay(day)}` : ""}`;
      }
      break;
  }
  return Object.entries(d)
    .map(([key, value]) => `${key}=${fmtValue(value)}`)
    .join(" · ");
}

/** The first rule a facility failed: what its rejection is filed under. */
export const primaryReject = (rejection: RejectedFacility): string =>
  rejection.facility_verdicts[0]?.constraint_id ??
  Object.values(rejection.zone_verdicts)[0]?.[0]?.constraint_id ??
  "NO_ELIGIBLE_ZONE";

/** The one verdict every facility returned, when they all returned the same
    one (a closed origin, say). That single cause is what a shipment nothing
    could place is really waiting on. */
export function uniformReject(record: DecisionRecord | null | undefined): Reject | null {
  if (!record || record.rejected.length === 0) return null;
  const first = record.rejected[0]?.facility_verdicts[0];
  if (!first) return null;
  return record.rejected.every((r) => r.facility_verdicts[0]?.constraint_id === first.constraint_id)
    ? first
    : null;
}

const STATUS: Record<string, [string, Tone]> = {
  trapped: ["Trapped", "bad"],
  noroute: ["No route", "bad"],
  proposed: ["Proposed", "amber"],
  solved: ["Solved, not booked", "amber"],
  unbooked: ["Unbooked", "off"],
  allocated: ["Booked", "ok"],
  in_transit: ["In transit", "ok"],
  arrived: ["Arrived", "off"],
};

export const statusMark = (status: string): [string, Tone] =>
  STATUS[status] ?? [pretty(status), "off"];

/** One shipment as the worklist shows it. Booked rows read their route off the
    booking; unbooked ones off the plan under review when it covers them, else
    off a single solve of their own. */
export interface ShipmentRow {
  shipment: ShipmentSummary;
  booked: boolean;
  /** Covered by the plan under review. */
  inPlan: boolean;
  /** The plan's record for an unbooked shipment, else its single solve's. */
  planRecord: DecisionRecord | null;
  kind: "Storage" | "Delivery" | "Transfer";
  /** Holding facility and zone: the booking's, else the plan's. */
  facilityId: string | null;
  zoneId: string | null;
  /** When the goods arrive: at the customer for a delivery, else at the facility. */
  eta: string | null;
  cost: number | null;
  /** Minutes of slack against the deadline; negative = late. */
  slack: number | null;
  /** The plan or the solve looked and found nowhere to send it. */
  noRoute: boolean;
  status: string;
  /** Worklist order: blocked first, then waiting on a decision, then booked. */
  rank: number;
}

export function shipmentRow(
  shipment: ShipmentSummary,
  plan: BatchPlan | null,
  /** This shipment's own single solve, when it has one that is not booked. */
  solved: DecisionRecord | null,
): ShipmentRow {
  const booked = shipment.status !== "planned";
  const inPlan = !booked && plan !== null && shipment.id in plan.assignments;
  const planRecord = inPlan ? (plan!.records[shipment.id] ?? null) : booked ? null : solved;
  const chosen = planRecord?.chosen ?? null;
  const booking = shipment.destination;
  const eta = booking
    ? (booking.delivered_at ?? booking.eta)
    : (chosen?.itinerary?.delivered_at ?? chosen?.eta ?? null);
  const cost = booking
    ? booking.cost_cents
    : (chosen?.itinerary?.cost_cents ?? chosen?.route.cost_cents ?? null);
  const noRoute = (inPlan || planRecord !== null) && chosen === null;
  const status = shipment.trapped
    ? "trapped"
    : booked
      ? shipment.status
      : noRoute
        ? "noroute"
        : inPlan
          ? "proposed"
          : solved
            ? "solved"
            : "unbooked";
  return {
    shipment,
    booked,
    inPlan,
    planRecord,
    kind: shipment.is_transfer ? "Transfer" : shipment.destination_point ? "Delivery" : "Storage",
    facilityId: booking?.facility_id ?? chosen?.facility_id ?? null,
    zoneId: booking?.zone_id ?? chosen?.zone_id ?? null,
    eta,
    cost,
    slack: shipment.deadline && eta ? minutesBetween(eta, shipment.deadline) : null,
    noRoute,
    status,
    rank: shipment.trapped || noRoute ? 0 : booked ? 2 : 1,
  };
}

export const needsAction = (row: ShipmentRow) => !row.booked || row.shipment.trapped;
