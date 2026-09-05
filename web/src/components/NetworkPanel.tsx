/* The network (left panel): facilities by utilization, lanes, and disruptions.
   Everything is an event: there is no removal, and a facility that should stop
   taking work gets closed with a disruption. */

import { useState } from "react";

import type { DisruptionSummary, FacilitySummary, LaneSummary } from "../api";
import { fmtDay, fmtDuration, fmtRelative, fmtTime } from "../fmt";
import { capitalize, disruptionEffect, facilityName, fmtKm } from "../view";
import { Mark, Util } from "./Bits";
import { DisruptionControls } from "./FacilityPanel";

type Tab = "facilities" | "lanes" | "disruptions";

interface Props {
  facilities: FacilitySummary[];
  lanes: LaneSummary[];
  disruptions: DisruptionSummary[];
  selected: string | null;
  live: boolean;
  busy: boolean;
  liveNow: string | null;
  onSelect: (facilityId: string | null) => void;
  onEndDisruption: (disruptionId: string, until: string | null) => void;
  onNew: (what: "facility" | "lane") => void;
}

export function NetworkPanel({
  facilities,
  lanes,
  disruptions,
  selected,
  live,
  busy,
  liveNow,
  onSelect,
  onEndDisruption,
  onNew,
}: Props) {
  const [tab, setTab] = useState<Tab>("facilities");
  const active = disruptions.filter((d) => d.status === "active");
  const tabs: [Tab, string, number, boolean][] = [
    ["facilities", "Facilities", facilities.length, false],
    ["lanes", "Lanes", lanes.length, false],
    ["disruptions", "Disruptions", disruptions.length, active.length > 0],
  ];
  const byUtilization = [...facilities].sort(
    (a, b) => b.utilization - a.utilization || a.id.localeCompare(b.id),
  );

  return (
    <section className="lp">
      <div className="head">
        <div className="tabs">
          {tabs.map(([key, label, count, hot]) => (
            <button key={key} className={tab === key ? "tab on" : "tab"} onClick={() => setTab(key)}>
              {label}
              <span className={hot ? "n hot" : "n"}>{count}</span>
            </button>
          ))}
        </div>
        <span className="grow" />
        {live && (
          <>
            <button
              className="btn"
              disabled={busy || facilities.length < 2}
              onClick={() => onNew("lane")}
            >
              + Lane
            </button>
            <button className="btn" disabled={busy} onClick={() => onNew("facility")}>
              + Facility
            </button>
          </>
        )}
      </div>
      <div />
      <div />
      <div className="scroll">
        {tab === "facilities" && (
          <table className="t">
            <thead>
              <tr>
                <th>Facility</th>
                <th>State</th>
                <th style={{ width: "24%" }}>Utilization today</th>
                <th className="c-due num">Slots</th>
                <th className="c-cargo">Zones</th>
              </tr>
            </thead>
            <tbody>
              {byUtilization.map((facility) => {
                const here = active.filter((d) => d.facility_id === facility.id);
                const closure = here.find((d) => d.kind === "facility_closed");
                const zoneCuts = here.filter((d) => d.kind !== "facility_closed");
                let used = 0;
                let capacity = 0;
                for (const zone of facility.zones) {
                  if (zone.capacity.slots !== null) {
                    used += zone.occupancy.slots;
                    capacity += zone.capacity.slots;
                  }
                }
                return (
                  <tr
                    key={facility.id}
                    tabIndex={0}
                    className={facility.id === selected ? "row sel" : "row"}
                    onClick={() => onSelect(facility.id === selected ? null : facility.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") onSelect(facility.id);
                    }}
                  >
                    <td className="nowrap">
                      <span className="m id">{facility.id}</span>&ensp;{facility.name}
                    </td>
                    <td className="nowrap">
                      {closure ? (
                        <>
                          <Mark tone="bad">Closed</Mark>{" "}
                          <span className="sub">to {fmtDay(closure.until_ts)}</span>
                        </>
                      ) : !facility.open ? (
                        <Mark tone="bad">Closed</Mark>
                      ) : zoneCuts.length > 0 ? (
                        zoneCuts.map((d) => (
                          <Mark key={d.id} tone="warn">
                            {d.target_id}{" "}
                            {d.kind === "capacity_reduced"
                              ? `−${Math.round(d.magnitude * 100)}%`
                              : disruptionEffect(d)}
                          </Mark>
                        ))
                      ) : (
                        <Mark tone="off">Open</Mark>
                      )}
                    </td>
                    <td>
                      <Util value={facility.utilization} />
                    </td>
                    <td className="c-due num m nowrap">
                      {used}
                      <span className="muted"> / {capacity}</span>
                    </td>
                    <td className="c-cargo sub nowrap">
                      {facility.zones.map((zone) => zone.kind).join(" · ")}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {tab === "lanes" && (
          <table className="t tight">
            <thead>
              <tr>
                <th>From</th>
                <th>To</th>
                <th>Mode</th>
                <th className="num">Distance</th>
                <th className="num">Transit</th>
              </tr>
            </thead>
            <tbody>
              {lanes.map((lane) => (
                <tr key={lane.id}>
                  <td className="nowrap">
                    <span className="m id">{lane.from}</span>{" "}
                    <span className="sub">{facilityName(lane.from, facilities)}</span>
                  </td>
                  <td className="nowrap">
                    <span className="m id">{lane.to}</span>{" "}
                    <span className="sub">{facilityName(lane.to, facilities)}</span>
                  </td>
                  <td>{capitalize(lane.mode)}</td>
                  <td className="num m">{fmtKm(lane.km)}</td>
                  <td className="num m">{fmtDuration(lane.minutes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {tab === "disruptions" && (
          <table className="t">
            <thead>
              <tr>
                <th>Disruption</th>
                <th>Effect</th>
                <th>Until</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {disruptions.map((disruption) => (
                <tr key={disruption.id}>
                  <td>
                    <div className="m id">{disruption.id}</div>
                    <div style={{ marginTop: 3 }}>
                      <Mark tone={disruption.status === "active" ? "bad" : "off"}>
                        {disruption.status}
                      </Mark>
                    </div>
                  </td>
                  <td>
                    {disruption.facility_id ? (
                      <button className="link" onClick={() => onSelect(disruption.facility_id)}>
                        {disruption.target_id}
                      </button>
                    ) : (
                      <b>{disruption.target_id}</b>
                    )}{" "}
                    {disruption.kind === "facility_closed"
                      ? "closed: nothing in, out or through"
                      : disruptionEffect(disruption)}
                    <div className="sub">since {fmtTime(disruption.from_ts)}</div>
                  </td>
                  <td className="nowrap">
                    <div className="m">{fmtTime(disruption.until_ts)}</div>
                    <div className="sub">{fmtRelative(disruption.until_ts, liveNow)}</div>
                  </td>
                  <td className="num">
                    {live && (
                      <div className="banner-row" style={{ marginTop: 0, justifyContent: "flex-end" }}>
                        <DisruptionControls
                          disruption={disruption}
                          busy={busy}
                          onEnd={onEndDisruption}
                        />
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {disruptions.length === 0 && (
                <tr>
                  <td colSpan={4} className="empty">
                    No disruptions. Open a facility to close it or cut a zone.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>
      <div className="foot micro">
        {tab === "facilities"
          ? "Highest utilization first"
          : tab === "lanes"
            ? `${lanes.length} lanes`
            : "A closure stops routing in, out and through; cargo inside is trapped"}
      </div>
    </section>
  );
}
