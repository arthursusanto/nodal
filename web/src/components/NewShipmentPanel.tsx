/* New-shipment dialog: registers a shipment into the log; it joins the
   worklist as unbooked.

   Two shapes of shipment come out of this one form: leave the destination
   blank and the optimizer picks a storage facility; name a customer point and
   it becomes an A→B delivery with a first mile, a hold and a last mile. Both
   ends can be found by business name when a maps provider is configured. */

import { useState } from "react";

import { api } from "../api";
import type { FacilitySummary, NewShipment, PlaceResult } from "../api";

/** Business search for one end of the shipment. The provider's absence is
    reported as such (once learned, the parent hides both searches) rather
    than leaving a control that answers nothing. */
function PlaceSearch({
  what,
  busy,
  onOff,
  onPick,
}: {
  what: string;
  busy: boolean;
  onOff: () => void;
  onPick: (place: PlaceResult) => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PlaceResult[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);

  const run = async () => {
    const text = query.trim();
    if (text === "" || searching) return;
    setSearching(true);
    setNote(null);
    try {
      const body = await api.placesSearch(text);
      if (!body.enabled) {
        setResults([]);
        onOff();
        return;
      }
      setResults(body.places);
      setNote(body.places.length === 0 ? "Nothing matched." : null);
    } catch (err) {
      setResults([]);
      setNote(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  };

  return (
    <>
      <div className="searchrow">
        <input
          className="field grow"
          placeholder={`Find the ${what} by name`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            void run();
          }}
        />
        <button
          className="btn"
          disabled={busy || searching || query.trim() === ""}
          onClick={() => void run()}
        >
          {searching ? "Searching…" : "Search"}
        </button>
      </div>
      {note && <span className="sub">{note}</span>}
      {results.length > 0 && (
        <div className="place-results">
          {results.map((place) => (
            <button
              key={`${place.lat},${place.lon},${place.name}`}
              className="place-hit"
              onClick={() => {
                onPick(place);
                setResults([]);
                setNote(null);
              }}
            >
              <span>{place.name || place.address}</span>
              <span className="sub">{place.address}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

interface Props {
  facilities: FacilitySummary[];
  /** The live head; readiness defaults to it. */
  liveNow: string | null;
  busy: boolean;
  onCreate: (body: NewShipment) => void;
  onClose: () => void;
}

/** A picked coordinate, at metre precision — enough for a loading dock, and
    short enough to read in the field. */
const coord = (value: number) => String(Number(value.toFixed(5)));

const toInput = (iso: string | null) => (iso ? iso.slice(0, 16) : "");
const fromInput = (value: string) => (value ? `${value}:00+00:00` : null);

export function NewShipmentPanel({ facilities, liveNow, busy, onCreate, onClose }: Props) {
  const [originMode, setOriginMode] = useState<"facility" | "coords">("facility");
  const [facilityId, setFacilityId] = useState(facilities[0]?.id ?? "");
  const [label, setLabel] = useState("");
  const [lat, setLat] = useState("");
  const [lon, setLon] = useState("");
  const [sku, setSku] = useState("CARGO-1");
  const [group, setGroup] = useState("general");
  const [quantity, setQuantity] = useState(10);
  const [uom, setUom] = useState("unit");
  const [slots, setSlots] = useState(10);
  const [weightKg, setWeightKg] = useState(4500);
  const [cold, setCold] = useState(false);
  const [tempLo, setTempLo] = useState(-5);
  const [tempHi, setTempHi] = useState(4);
  const [compatClass, setCompatClass] = useState("");
  const [ready, setReady] = useState(toInput(liveNow));
  const [deadline, setDeadline] = useState("");
  const [dwellDays, setDwellDays] = useState(5);
  const [destLabel, setDestLabel] = useState("");
  const [destLat, setDestLat] = useState("");
  const [destLon, setDestLon] = useState("");
  const [holdDays, setHoldDays] = useState(0);
  // A search answered "no provider configured": say so instead of offering a
  // control that can only ever come back empty.
  const [searchOff, setSearchOff] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const destFields = [destLabel.trim(), destLat.trim(), destLon.trim()];
  const destGiven = destFields.filter((value) => value !== "").length;
  const isDelivery = destGiven > 0;

  const submit = () => {
    if (originMode === "coords") {
      // Number("") is 0 — an empty field must never silently become 0°N 0°E.
      const latNum = lat.trim() === "" ? NaN : Number(lat);
      const lonNum = lon.trim() === "" ? NaN : Number(lon);
      if (!Number.isFinite(latNum) || latNum < -90 || latNum > 90) {
        setProblem("Latitude must be a number between −90 and 90.");
        return;
      }
      if (!Number.isFinite(lonNum) || lonNum < -180 || lonNum > 180) {
        setProblem("Longitude must be a number between −180 and 180.");
        return;
      }
    }
    if (slots <= 0 || quantity <= 0) {
      setProblem("Quantity and slots must be positive.");
      return;
    }
    if (cold && tempLo > tempHi) {
      setProblem("The cold band's low bound must not exceed its high bound.");
      return;
    }
    // The server's rule, mirrored: a half-specified customer point could never
    // be routed to, so it is all three fields or none.
    if (destGiven > 0 && destGiven < 3) {
      setProblem(
        "A destination needs a label, a latitude and a longitude, " +
          "or leave all three blank for an ordinary allocation.",
      );
      return;
    }
    const destLatNum = Number(destLat);
    const destLonNum = Number(destLon);
    if (isDelivery) {
      if (!Number.isFinite(destLatNum) || destLatNum < -90 || destLatNum > 90) {
        setProblem("The destination latitude must be a number between −90 and 90.");
        return;
      }
      if (!Number.isFinite(destLonNum) || destLonNum < -180 || destLonNum > 180) {
        setProblem("The destination longitude must be a number between −180 and 180.");
        return;
      }
      if (!Number.isInteger(holdDays) || holdDays < 0 || holdDays > 365) {
        setProblem("The hold must be a whole number of days between 0 and 365.");
        return;
      }
    }
    setProblem(null);
    onCreate({
      origin_facility_id: originMode === "facility" ? facilityId : null,
      origin_label: originMode === "coords" ? label.trim() || "origin" : null,
      origin_lat: originMode === "coords" ? Number(lat) : null,
      origin_lon: originMode === "coords" ? Number(lon) : null,
      sku: sku.trim() || "SKU",
      group: group.trim() || "general",
      quantity: Math.round(quantity),
      uom: uom.trim() || "unit",
      slots: Math.round(slots),
      weight_kg: weightKg > 0 ? weightKg : null,
      temp_c: cold ? [tempLo, tempHi] : null,
      compat_class: compatClass.trim() || null,
      ready: fromInput(ready),
      deadline: fromInput(deadline),
      dwell_days: isDelivery ? null : dwellDays > 0 ? Math.round(dwellDays) : null,
      destination_label: isDelivery ? destLabel.trim() : null,
      destination_lat: isDelivery ? destLatNum : null,
      destination_lon: isDelivery ? destLonNum : null,
      hold_days: isDelivery ? Math.round(holdDays) : 0,
    });
  };

  const noSearch = (
    <span className="sub">
      Place search is unavailable: no maps provider is configured. Enter coordinates.
    </span>
  );
  const text = (
    label: string,
    value: string,
    set: (value: string) => void,
    placeholder?: string,
  ) => (
    <label className="f">
      <span className="micro">{label}</span>
      <input
        className="field"
        value={value}
        placeholder={placeholder}
        onChange={(event) => set(event.target.value)}
      />
    </label>
  );
  const number = (
    label: string,
    value: number,
    set: (value: number) => void,
    min: number,
    max?: number,
  ) => (
    <label className="f">
      <span className="micro">{label}</span>
      <input
        className="field"
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(event) =>
          set(Math.min(max ?? Infinity, Math.max(min, Number(event.target.value) || min)))
        }
      />
    </label>
  );

  return (
    <div className="scrim">
      <div className="modal" role="dialog" aria-label="New shipment">
        <header>
          New shipment
          <button className="x" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <div className="scroll pad">
          <div className="form">
            <h4>Where</h4>
            <div className="rowf">
              <label className="f">
                <span className="micro">From</span>
                <select
                  className="field"
                  value={originMode}
                  onChange={(event) => setOriginMode(event.target.value as "facility" | "coords")}
                >
                  <option value="facility">A facility in the network</option>
                  <option value="coords">Somewhere else</option>
                </select>
              </label>
              {originMode === "facility" && (
                <label className="f">
                  <span className="micro">Origin facility</span>
                  <select
                    className="field"
                    value={facilityId}
                    onChange={(event) => setFacilityId(event.target.value)}
                  >
                    {facilities.map((facility) => (
                      <option key={facility.id} value={facility.id}>
                        {facility.id} · {facility.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {/* Both ends read the same way: a search row, then the label and
                the coordinates it fills in. */}
            {originMode === "coords" && (
              <>
                {searchOff ? (
                  noSearch
                ) : (
                  <PlaceSearch
                    what="origin"
                    busy={busy}
                    onOff={() => setSearchOff(true)}
                    onPick={(place) => {
                      setLabel(place.name || place.address);
                      setLat(coord(place.lat));
                      setLon(coord(place.lon));
                    }}
                  />
                )}
                <div className="rowf">
                  {text("Origin label", label, setLabel)}
                  {text("Origin latitude", lat, setLat)}
                  {text("Origin longitude", lon, setLon)}
                </div>
              </>
            )}
            <span className="micro">To · optional</span>
            {searchOff ? (
              noSearch
            ) : (
              <PlaceSearch
                what="customer"
                busy={busy}
                onOff={() => setSearchOff(true)}
                onPick={(place) => {
                  setDestLabel(place.name || place.address);
                  setDestLat(coord(place.lat));
                  setDestLon(coord(place.lon));
                }}
              />
            )}
            <div className="rowf">
              {text("Customer label", destLabel, setDestLabel)}
              {text("Customer latitude", destLat, setDestLat)}
              {text("Customer longitude", destLon, setDestLon)}
            </div>
            <p className="sub" style={{ marginTop: -6 }}>
              {isDelivery
                ? "A delivery: first mile, hold, last mile to the customer."
                : "Left empty, the optimizer picks the storage facility. Name a customer and it becomes a delivery."}
            </p>
            <h4>Cargo</h4>
            <div className="rowf">
              {number("Quantity", quantity, setQuantity, 1)}
              {text("Unit", uom, setUom)}
              {text("SKU", sku, setSku)}
              {text("Group", group, setGroup)}
            </div>
            <div className="rowf">
              {number("Slots", slots, setSlots, 1)}
              {number("Weight, kg", weightKg, setWeightKg, 0)}
            </div>
            <h4>Requirements</h4>
            <div className="rowf">
              <label className="check" style={{ height: 30 }}>
                <input
                  type="checkbox"
                  checked={cold}
                  onChange={(event) => setCold(event.target.checked)}
                />
                Cold chain
              </label>
              {cold && (
                <>
                  <label className="f">
                    <span className="micro">Lowest °C</span>
                    <input
                      className="field"
                      type="number"
                      value={tempLo}
                      onChange={(event) => setTempLo(Number(event.target.value) || 0)}
                    />
                  </label>
                  <label className="f">
                    <span className="micro">Highest °C</span>
                    <input
                      className="field"
                      type="number"
                      value={tempHi}
                      onChange={(event) => setTempHi(Number(event.target.value) || 0)}
                    />
                  </label>
                </>
              )}
              {text("Hazard class · optional", compatClass, setCompatClass, "flammable, oxidizer…")}
            </div>
            <h4>Timing · UTC</h4>
            <div className="rowf">
              <label className="f">
                <span className="micro">Ready</span>
                <input
                  className="field"
                  type="datetime-local"
                  value={ready}
                  onChange={(event) => setReady(event.target.value)}
                />
              </label>
              <label className="f">
                <span className="micro">{isDelivery ? "Deliver by · optional" : "Due · optional"}</span>
                <input
                  className="field"
                  type="datetime-local"
                  value={deadline}
                  onChange={(event) => setDeadline(event.target.value)}
                />
              </label>
              {/* With a customer point the hold replaces the dwell: only one
                  of them describes how long the goods stay. */}
              {isDelivery
                ? number("Days held for the customer", holdDays, setHoldDays, 0, 365)
                : number("Days in storage", dwellDays, setDwellDays, 0)}
            </div>
            {problem && <p className="problem">{problem}</p>}
          </div>
        </div>
        <div className="actions">
          <span className="micro">Joins the worklist as unbooked</span>
          <span className="grow" />
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={submit} disabled={busy}>
            Register
          </button>
        </div>
      </div>
    </div>
  );
}
