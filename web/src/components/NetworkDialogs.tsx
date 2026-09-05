/* Dialogs that grow the network: register a facility (with its zones) or a
   lane. Coordinates can be picked off the map. */

import { useState } from "react";

import type { FacilitySummary, NewFacility, NewLane, NewZoneInput } from "../api";
import { ZONE_KINDS } from "./FacilityPanel";

interface ZoneDraft {
  kind: string;
  slots: string;
  tempLo: string;
  tempHi: string;
}

export function FacilityDialog({
  busy,
  picking,
  pickedCoords,
  onPickCoords,
  onCreate,
  onClose,
}: {
  busy: boolean;
  picking: boolean;
  pickedCoords: { lat: number; lon: number } | null;
  onPickCoords: (arm: boolean) => void;
  onCreate: (body: NewFacility) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [lat, setLat] = useState("");
  const [lon, setLon] = useState("");
  const [coldCert, setColdCert] = useState(false);
  const [hazmatCert, setHazmatCert] = useState(false);
  const [zones, setZones] = useState<ZoneDraft[]>([
    { kind: "rack", slots: "120", tempLo: "-25", tempHi: "5" },
  ]);
  const [problem, setProblem] = useState<string | null>(null);

  // A map pick landed since the last render: adopt it once.
  const [consumedPick, setConsumedPick] = useState(pickedCoords);
  if (pickedCoords && pickedCoords !== consumedPick) {
    setConsumedPick(pickedCoords);
    setLat(pickedCoords.lat.toFixed(3));
    setLon(pickedCoords.lon.toFixed(3));
  }

  const editZone = (index: number, change: Partial<ZoneDraft>) =>
    setZones((current) => current.map((zone, i) => (i === index ? { ...zone, ...change } : zone)));

  const submit = () => {
    const latNum = lat.trim() === "" ? NaN : Number(lat);
    const lonNum = lon.trim() === "" ? NaN : Number(lon);
    if (!Number.isFinite(latNum) || latNum < -90 || latNum > 90) {
      setProblem("Latitude must be a number between −90 and 90 (or pick it on the map).");
      return;
    }
    if (!Number.isFinite(lonNum) || lonNum < -180 || lonNum > 180) {
      setProblem("Longitude must be a number between −180 and 180 (or pick it on the map).");
      return;
    }
    const zoneBodies: NewZoneInput[] = [];
    for (const zone of zones) {
      const slots = Number(zone.slots);
      if (!Number.isFinite(slots) || slots <= 0) {
        setProblem("Every zone needs a positive slot capacity.");
        return;
      }
      const cold = zone.kind === "cold";
      const lo = Number(zone.tempLo);
      const hi = Number(zone.tempHi);
      if (cold && (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi)) {
        setProblem("A cold zone needs an ordered temperature band (low ≤ high).");
        return;
      }
      zoneBodies.push({
        kind: zone.kind,
        slots: Math.round(slots),
        temp_c: cold ? [Math.round(lo), Math.round(hi)] : null,
      });
    }
    setProblem(null);
    onCreate({
      name: name.trim() || null,
      lat: latNum,
      lon: lonNum,
      cold_certified: coldCert || zoneBodies.some((zone) => zone.kind === "cold"),
      hazmat_certified: hazmatCert,
      zones: zoneBodies,
    });
  };

  return (
    <div className={picking ? "scrim picking" : "scrim"}>
      <div className="modal" role="dialog" aria-label="New facility">
        <header>
          New facility
          <button className="x" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <div className="scroll pad">
          <div className="form">
            <h4>Where</h4>
            <label className="f">
              <span className="micro">Name</span>
              <input
                className="field"
                placeholder="e.g. Calgary Foothills"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <div className="rowf">
              <label className="f">
                <span className="micro">Latitude</span>
                <input className="field" value={lat} onChange={(event) => setLat(event.target.value)} />
              </label>
              <label className="f">
                <span className="micro">Longitude</span>
                <input className="field" value={lon} onChange={(event) => setLon(event.target.value)} />
              </label>
              <button
                className="btn"
                disabled={busy}
                title="Then click the map where the facility sits"
                onClick={() => onPickCoords(true)}
              >
                Pick on map
              </button>
            </div>
            <div className="searchrow">
              <label className="check">
                <input
                  type="checkbox"
                  checked={coldCert}
                  onChange={(event) => setColdCert(event.target.checked)}
                />
                Cold certified
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={hazmatCert}
                  onChange={(event) => setHazmatCert(event.target.checked)}
                />
                Hazmat certified
              </label>
            </div>
            <h4>Zones</h4>
            {zones.map((zone, index) => (
              <div className="searchrow" key={index}>
                <select
                  className="field"
                  style={{ width: 110 }}
                  value={zone.kind}
                  aria-label="Zone kind"
                  onChange={(event) => editZone(index, { kind: event.target.value })}
                >
                  {ZONE_KINDS.map((kind) => (
                    <option key={kind}>{kind}</option>
                  ))}
                </select>
                <input
                  className="field short"
                  value={zone.slots}
                  aria-label="Slots"
                  onChange={(event) => editZone(index, { slots: event.target.value })}
                />
                <span className="micro">slots</span>
                {zone.kind === "cold" && (
                  <>
                    <input
                      className="field short"
                      value={zone.tempLo}
                      aria-label="Lowest temperature"
                      onChange={(event) => editZone(index, { tempLo: event.target.value })}
                    />
                    <span className="micro">…</span>
                    <input
                      className="field short"
                      value={zone.tempHi}
                      aria-label="Highest temperature"
                      onChange={(event) => editZone(index, { tempHi: event.target.value })}
                    />
                    <span className="micro">°C</span>
                  </>
                )}
                <span className="grow" />
                {zones.length > 1 && (
                  <button
                    className="x"
                    aria-label="Remove this zone"
                    onClick={() => setZones((current) => current.filter((_, i) => i !== index))}
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
            <div>
              <button
                className="btn sm"
                onClick={() =>
                  setZones((current) => [
                    ...current,
                    { kind: "rack", slots: "60", tempLo: "-25", tempHi: "5" },
                  ])
                }
              >
                + Zone
              </button>
            </div>
            {problem && <p className="problem">{problem}</p>}
          </div>
        </div>
        <div className="actions">
          <span className="micro">No removal: a closure is a disruption</span>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy} onClick={submit}>
            Register facility
          </button>
        </div>
      </div>
    </div>
  );
}

export function LaneDialog({
  facilities,
  busy,
  onCreate,
  onClose,
}: {
  facilities: FacilitySummary[];
  busy: boolean;
  onCreate: (body: NewLane) => void;
  onClose: () => void;
}) {
  const [from, setFrom] = useState(facilities[0]?.id ?? "");
  const [to, setTo] = useState(facilities[1]?.id ?? "");
  const [mode, setMode] = useState("road");
  const [bothWays, setBothWays] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = () => {
    if (from === to) {
      setProblem("A lane needs two distinct facilities.");
      return;
    }
    setProblem(null);
    onCreate({ from_facility_id: from, to_facility_id: to, mode, both_directions: bothWays });
  };
  const options = facilities.map((facility) => (
    <option key={facility.id} value={facility.id}>
      {facility.id} · {facility.name}
    </option>
  ));

  return (
    <div className="scrim">
      <div className="modal" role="dialog" aria-label="New lane">
        <header>
          New lane
          <button className="x" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <div className="scroll pad">
          <div className="form">
            <div className="rowf">
              <label className="f">
                <span className="micro">From</span>
                <select className="field" value={from} onChange={(event) => setFrom(event.target.value)}>
                  {options}
                </select>
              </label>
              <label className="f">
                <span className="micro">To</span>
                <select className="field" value={to} onChange={(event) => setTo(event.target.value)}>
                  {options}
                </select>
              </label>
            </div>
            <div className="rowf">
              <label className="f">
                <span className="micro">Mode</span>
                <select className="field" value={mode} onChange={(event) => setMode(event.target.value)}>
                  <option value="road">Road</option>
                  <option value="sea">Sea</option>
                  <option value="air">Air</option>
                </select>
              </label>
              <label className="check" style={{ height: 30 }}>
                <input
                  type="checkbox"
                  checked={bothWays}
                  onChange={(event) => setBothWays(event.target.checked)}
                />
                Both directions
              </label>
            </div>
            <p className="sub">Distance and time default to the mode's speed.</p>
            {problem && <p className="problem">{problem}</p>}
          </div>
        </div>
        <div className="actions">
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy} onClick={submit}>
            Register lane
          </button>
        </div>
      </div>
    </div>
  );
}
