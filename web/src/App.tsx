/* NODAL: one stage under a top bar of views. The network map is the base
   layer; the shipments and network views dock a worklist and a detail panel
   over it, and the table-only views cover it with a sheet. No CSS animations
   anywhere (OS reduced-motion parity by construction). */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { api, ApiError, AuthError, hasAuthToken, onAuthFailure, setAuthToken } from "./api";
import type {
  BatchPlan,
  DecisionRecord,
  MapState,
  NewFacility,
  NewLane,
  NewShipment,
  NewZoneInput,
  ReoptSummary,
} from "./api";
import { fmtDuration, fmtTime, fmtTrapped } from "./fmt";
import { applyPanelGeometry, panelGeometry } from "./layout";
import { facilityLabel, needsAction, shipmentRow } from "./view";
import { AttentionCard } from "./components/AttentionCard";
import { Mark } from "./components/Bits";
import { FacilityPanel } from "./components/FacilityPanel";
import { ForecastPanel } from "./components/ForecastPanel";
import { HistoryPanel, Scrubber } from "./components/HistoryPanel";
import { Login } from "./components/Login";
import { MapView } from "./components/MapView";
import { FacilityDialog, LaneDialog } from "./components/NetworkDialogs";
import { NetworkPanel } from "./components/NetworkPanel";
import { NewShipmentPanel } from "./components/NewShipmentPanel";
import { SchedulesPanel } from "./components/SchedulesPanel";
import { ShipmentDetail } from "./components/ShipmentDetail";
import { ShipmentsPanel } from "./components/ShipmentsPanel";
import { WhatIfPanel } from "./components/WhatIfPanel";

type View = "shipments" | "network" | "schedule" | "forecast" | "whatif" | "history";

const VIEWS: [View, string][] = [
  ["shipments", "Shipments"],
  ["network", "Network"],
  ["schedule", "Schedule"],
  ["forecast", "Forecast"],
  ["whatif", "What-if"],
  ["history", "History"],
];

export interface Solve {
  record: DecisionRecord;
  committed: boolean;
  /** The record came from a batch plan under review, not a single solve. */
  fromPlan: boolean;
}

const NOTICE_MS = 7000;

const assignedCount = (plan: BatchPlan): number =>
  Object.values(plan.assignments).filter((pair) => pair !== null).length;

/** What a command's re-optimization stranded, as a clause for its notice:
    nothing at all when it stranded nothing. Every command that can trap cargo
    says so: the worklist mark is not the only place it is reported. */
const trappedClause = (reopt: ReoptSummary | null): string => {
  const text = reopt ? fmtTrapped(reopt.trapped) : "";
  return text ? ` · ${text}` : "";
};

export function App() {
  const [connected, setConnected] = useState(hasAuthToken);
  const [view, setView] = useState<View>("shipments");
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [world, setWorld] = useState<MapState | null>(null);
  const [liveNow, setLiveNow] = useState<string | null>(null);
  const [logStart, setLogStart] = useState<string | null>(null);
  const [replayAt, setReplayAt] = useState<string | null>(null);
  const [selectedShipment, setSelectedShipment] = useState<string | null>(null);
  const [solve, setSolve] = useState<Solve | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [plan, setPlan] = useState<BatchPlan | null>(null);
  const [selectedFacility, setSelectedFacility] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"shipment" | "facility" | "lane" | null>(null);
  // Picking coordinates off the map for the facility dialog.
  const [pickingCoords, setPickingCoords] = useState(false);
  const [pickedCoords, setPickedCoords] = useState<{ lat: number; lon: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const eventsHead = useRef<number | null>(null);
  const mapToken = useRef(0);
  // Mirrors `plan` for code that runs between renders (the poll, command
  // continuations); commands that drop the plan clear BOTH synchronously.
  const planRef = useRef<BatchPlan | null>(null);
  planRef.current = plan;
  // Count of OUR log-moving commands in flight: while non-zero the poll
  // leaves plan bookkeeping to those commands instead of racing them.
  const commandsInFlight = useRef(0);

  const shipment = useMemo(
    () => world?.shipments.find((s) => s.id === selectedShipment) ?? null,
    [world, selectedShipment],
  );
  const shipmentStatus = shipment?.status;
  const shipmentStatusRef = useRef(shipmentStatus);
  shipmentStatusRef.current = shipmentStatus;

  useEffect(() => {
    const onResize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Notices fade on a timer (plain JS, no CSS animation); errors stay until
  // dismissed.
  useEffect(() => {
    if (notice === null) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Any 401 anywhere — commands, polls, panel-local fetches — drops back to
  // the connect screen via the api layer's hook, BEFORE the AuthError even
  // propagates to whichever catch is nearest.
  useEffect(() => {
    onAuthFailure(() => {
      setAuthToken(null);
      planRef.current = null;
      setPlan(null);
      setConnected(false);
    });
    return () => onAuthFailure(null);
  }, []);

  // Command/read failures surface as a toast; AuthErrors are swallowed here
  // because the onAuthFailure hook above has already handled them.
  const handleError = useCallback((err: unknown) => {
    if (err instanceof AuthError) return;
    setError(err instanceof Error ? err.message : String(err));
  }, []);

  // A fresh connect may be a different server or a rebuilt log: session-
  // scoped state must not leak through the connect screen (a stale plan
  // would put a commit button on a plan that no longer exists).
  const handleConnected = useCallback(() => {
    planRef.current = null;
    setPlan(null);
    setDecisionError(null);
    setError(null);
    setNotice(null);
    setSolve(null);
    setSelectedShipment(null);
    setSelectedFacility(null);
    setReplayAt(null);
    setLogStart(null);
    eventsHead.current = null;
    setConnected(true);
  }, []);

  // A single solve's record is transient; a booked shipment's record is the
  // log's. Plan changes may only wipe the former — wiping the latter left
  // the panel "loading" a record nothing would ever re-fetch.
  const clearTransientSolve = useCallback(() => {
    if (shipmentStatusRef.current === "planned") setSolve(null);
  }, []);

  // Drop the plan now — ref and state together — so nothing that runs before
  // the next render can still see it.
  const dropPlan = useCallback(() => {
    const had = planRef.current !== null;
    planRef.current = null;
    setPlan(null);
    if (had) clearTransientSolve();
    return had;
  }, [clearTransientSolve]);

  // After one of our commands moved the log, adopt the new head so the poll
  // never mistakes our own write for another operator's.
  const syncHead = useCallback(async () => {
    try {
      const probe = await api.events(0, 1);
      eventsHead.current = probe.head;
      setLogStart((current) => current ?? probe.events[0]?.ts ?? null);
    } catch {
      // The poll will catch up.
    }
  }, []);

  const refreshMap = useCallback(
    async (at: string | null) => {
      const token = ++mapToken.current;
      try {
        const state = await api.map(at ?? undefined);
        if (token !== mapToken.current) return; // a newer request superseded us
        setWorld(state);
        if (!at && state.now) setLiveNow(state.now);
        setError(null);
      } catch (err) {
        if (token === mapToken.current) handleError(err);
      }
    },
    [handleError],
  );

  useEffect(() => {
    if (!connected) return;
    void refreshMap(replayAt);
  }, [refreshMap, replayAt, connected]);

  // Poll the log head: a moved head refreshes the live map (committed
  // decisions, disruptions, other operators) and invalidates any dry-run
  // plan, which described a world that no longer exists. The first probe
  // also learns when the log starts — the replay range.
  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const probe = await api.events(0, 1);
        if (cancelled) return;
        if (eventsHead.current === null) {
          eventsHead.current = probe.head;
          setLogStart(probe.events[0]?.ts ?? null);
          return;
        }
        if (probe.head !== eventsHead.current) {
          eventsHead.current = probe.head;
          // A move while our own command is in flight is that command's
          // business (it discards or confirms the plan itself); anything
          // else is another operator, and the reviewed plan is stale.
          if (commandsInFlight.current === 0 && dropPlan()) {
            // Nothing of the operator's was thrown away: the review was
            // superseded by whatever moved the log (a newer draft, if one
            // exists, is adopted on this refresh).
            setNotice("Plan superseded: the log moved underneath it.");
          }
          if (replayAt === null) void refreshMap(null);
        }
      } catch {
        // Transient failures retry on the next tick; a 401 (server restart)
        // already dropped us to the connect screen via onAuthFailure.
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [refreshMap, replayAt, connected, dropPlan]);

  // A drafted plan is a fact about the world, not a browser artifact (§7.5):
  // it stands at the log head until it is committed or discarded. So whenever
  // the live map says a review is open and it is not the one we are already
  // holding, fetch the plan itself and enter review with it — on first load,
  // after a reload mid-review, and when another operator proposes one.
  // Adoption only: a plan that leaves the head moves it, and the poll below
  // drops the stale one. At the head and nowhere else: a draft and the commit
  // or discard that ends it are stamped with the SAME log timestamp (every
  // command takes the last event's ts), so no replayed stamp can fall between
  // them — a review is never open in history.
  const pendingBatchId = world?.pending_plan?.batch_id ?? null;
  // Which plan we are HOLDING, read from state rather than the ref: letting go
  // of one has to re-run this effect. A commit the server refuses drops the
  // review on screen while the plan is still pending, and the map's pending id
  // has not changed — so nothing else here would ever bring it back.
  const heldBatchId = plan?.batch_id ?? null;
  useEffect(() => {
    if (!connected || replayAt !== null || pendingBatchId === null) return;
    if (heldBatchId === pendingBatchId) return;
    let cancelled = false;
    api
      .plan()
      .then((body) => {
        if (cancelled || !body.batch || body.batch.batch_id !== pendingBatchId) return;
        planRef.current = body.batch;
        setPlan(body.batch);
        clearTransientSolve();
      })
      .catch(() => {
        // Transient: the next map refresh brings us back here.
      });
    return () => {
      cancelled = true;
    };
  }, [connected, pendingBatchId, heldBatchId, replayAt, clearTransientSolve]);

  const selectShipment = useCallback((shipmentId: string | null) => {
    setSelectedShipment(shipmentId);
    setSolve(null);
    setDecisionError(null);
  }, []);

  // A non-planned selection loads its RECORDED decision from the log — the
  // committed explanation, re-optimization records included (§7.5, §7.6).
  useEffect(() => {
    if (!selectedShipment || shipmentStatus === undefined || shipmentStatus === "planned") {
      return;
    }
    let cancelled = false;
    setDecisionError(null);
    api
      .decision(selectedShipment)
      .then((body) => {
        if (!cancelled) setSolve({ record: body.record, committed: true, fromPlan: false });
      })
      .catch((err: unknown) => {
        // e.g. a cancelled shipment with no decision recorded — say so
        // rather than sit on "loading" (401s disconnect via onAuthFailure
        // before this catch runs).
        if (cancelled || err instanceof AuthError) return;
        setSolve(null);
        setDecisionError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedShipment, shipmentStatus]);

  const runSolve = useCallback(async () => {
    if (!selectedShipment) return;
    setBusy(true);
    try {
      const result = await api.allocate(selectedShipment, false);
      setSolve({ record: result.record, committed: false, fromPlan: false });
      setError(null);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy(false);
    }
  }, [selectedShipment, handleError]);

  const commitSolve = useCallback(async () => {
    if (!selectedShipment) return;
    setBusy(true);
    commandsInFlight.current += 1;
    try {
      const result = await api.allocate(selectedShipment, true);
      const dropped = dropPlan(); // the log moved: any plan is stale now
      setSolve({ record: result.record, committed: true, fromPlan: false });
      setNotice(
        `${selectedShipment} booked to ${result.record.chosen?.facility_id ?? "?"}` +
          (dropped ? " · plan discarded (log moved)" : ""),
      );
      await syncHead();
      await refreshMap(null);
    } catch (err) {
      handleError(err);
    } finally {
      commandsInFlight.current -= 1;
      setBusy(false);
    }
  }, [refreshMap, selectedShipment, handleError, dropPlan, syncHead]);

  // Planning every unbooked shipment is a dry run: the plan lands on the map
  // and in the worklist for review; committing books it, discarding drops it.
  // Nothing is booked until the operator commits.
  const optimizeAll = useCallback(async () => {
    setBusy(true);
    commandsInFlight.current += 1;
    try {
      if (eventsHead.current === null) await syncHead(); // before the first poll lands
      const headBefore = eventsHead.current;
      const result = await api.optimize(false);
      if (!result.batch) {
        setNotice("Nothing to plan: no unbooked shipments.");
        return;
      }
      // The dry run DRAFTS the proposal into the log (§7.5), so it moves the
      // head by one — our own write, which the poll must not read as another
      // operator's and throw the review away. Adopt the head the server wrote
      // the draft at BEFORE judging movement: the draft is on the log either
      // way, so telling the operator to plan again would be a lie: the review
      // below is that draft, and the map's pending plan would hand it straight
      // back.
      const observed = eventsHead.current;
      eventsHead.current = result.head;
      const moved = observed !== headBefore && observed !== result.head;
      const assigned = assignedCount(result.batch);
      const total = Object.keys(result.batch.assignments).length;
      planRef.current = result.batch;
      setPlan(result.batch);
      clearTransientSolve();
      setNotice(
        (assigned === 0
          ? "Plan: nothing can be booked, every unbooked shipment was ruled out. " +
            "Select a row to see why."
          : `Plan ready: ${assigned} of ${total} can be booked. Review it, then commit.`) +
          // Someone else wrote while the solve ran: the numbers were read
          // against an older world, so say so rather than pretend otherwise.
          (moved ? " The log moved while planning: re-check before committing." : ""),
      );
    } catch (err) {
      handleError(err);
    } finally {
      commandsInFlight.current -= 1;
      setBusy(false);
    }
  }, [handleError, clearTransientSolve, syncHead]);

  const commitPlan = useCallback(async () => {
    const current = planRef.current;
    if (!current) return;
    setBusy(true);
    commandsInFlight.current += 1;
    try {
      // expected_head AND batch_id: the server refuses (409) to book anything
      // but the plan the operator reviewed — neither a plan drafted since, nor
      // one drafted against a different head.
      const result = await api.optimize(true, current.head, current.batch_id);
      dropPlan();
      setNotice(
        result.batch
          ? `Plan committed: ${assignedCount(result.batch)} of ` +
              `${Object.keys(result.batch.assignments).length} shipments booked.`
          : "Nothing to commit: no unbooked shipments remain.",
      );
      await syncHead();
      await refreshMap(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // The server refused this plan: it is not the one standing at the
        // head. Nothing was booked and nothing was discarded — drop what is on
        // screen and let the refresh below hand back whatever IS pending.
        dropPlan();
        setNotice(`Plan not committed: ${err.message}`);
        await syncHead();
        await refreshMap(null);
      } else {
        // Any other failure leaves the reviewed plan in place.
        handleError(err);
      }
    } finally {
      commandsInFlight.current -= 1;
      setBusy(false);
    }
  }, [refreshMap, handleError, dropPlan, syncHead]);

  // Saying NO is history too (§7.5): the discard goes in the log, and being an
  // event at all is what un-pends the plan — for this browser and every other
  // one looking at the same head.
  const discardPlan = useCallback(async () => {
    const current = planRef.current;
    if (!current) return;
    setBusy(true);
    commandsInFlight.current += 1;
    try {
      const result = await api.discardPlan(current.batch_id);
      eventsHead.current = result.head;
      dropPlan();
      setNotice("Plan discarded. Nothing was booked.");
      await refreshMap(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // Someone got there first, or the log moved: it is off the head either
        // way, so there is nothing left to review.
        dropPlan();
        setNotice(`Plan discarded: ${err.message}`);
        await syncHead();
        await refreshMap(null);
      } else {
        handleError(err);
      }
    } finally {
      commandsInFlight.current -= 1;
      setBusy(false);
    }
  }, [dropPlan, handleError, refreshMap, syncHead]);

  const disrupt = useCallback(
    async (kind: string, targetId: string, days: number, magnitude: number) => {
      setBusy(true);
      commandsInFlight.current += 1;
      try {
        const result = await api.disrupt(kind, targetId, days, magnitude);
        const reopt: ReoptSummary | null = result.reopt;
        const dropped = dropPlan(); // the log moved: any plan is stale now
        setNotice(
          (reopt === null
            ? `${result.disruption_id} is in the log, but re-optimization failed: ` +
              `${result.reopt_error ?? "unknown"}. Plan the unbooked shipments to retry.`
            : reopt.tier === 0
              ? // Tier 0 with trapped cargo is not "nothing happened": the
                // closure stranded goods that nothing could re-plan.
                `${result.disruption_id}: ${
                  reopt.trapped.length > 0 ? "nothing could be re-planned" : "no bookings affected"
                }`
              : `${result.disruption_id}: tier ${reopt.tier} re-opt, ` +
                `${reopt.affected.length} affected, ${reopt.moved.length} changed` +
                (reopt.released.length > 0 ? `, ${reopt.released.length} released` : "")) +
            trappedClause(reopt) +
            (dropped ? " · plan discarded (log moved)" : ""),
        );
        await syncHead();
        await refreshMap(null);
      } catch (err) {
        handleError(err);
      } finally {
        commandsInFlight.current -= 1;
        setBusy(false);
      }
    },
    [refreshMap, handleError, dropPlan, syncHead],
  );

  // End a disruption now, or move its end (an end plus a fresh window).
  const endDisruption = useCallback(
    async (disruptionId: string, until: string | null) => {
      setBusy(true);
      commandsInFlight.current += 1;
      try {
        const result = await api.endDisruption(disruptionId, until);
        const dropped = dropPlan();
        const reopt = result.reopt;
        setNotice(
          (result.disruption_id
            ? `${disruptionId} now ends ${until ? fmtTime(until) : "?"} (as ${result.disruption_id})` +
              (reopt && reopt.tier > 0
                ? ` · tier ${reopt.tier} re-opt, ${reopt.moved.length} changed`
                : result.reopt_error
                  ? ` · re-optimization failed: ${result.reopt_error}`
                  : " · no bookings affected")
            : `${disruptionId} ended now`) +
            trappedClause(reopt) +
            (dropped ? " · plan discarded (log moved)" : ""),
        );
        await syncHead();
        await refreshMap(null);
      } catch (err) {
        handleError(err);
      } finally {
        commandsInFlight.current -= 1;
        setBusy(false);
      }
    },
    [refreshMap, handleError, dropPlan, syncHead],
  );

  // -- shipment lifecycle ---------------------------------------------------

  const createShipment = useCallback(
    async (body: NewShipment) => {
      setBusy(true);
      commandsInFlight.current += 1;
      try {
        const result = await api.registerShipment(body);
        const dropped = dropPlan();
        setNotice(
          `${result.shipment_id} registered: it joins the worklist as unbooked` +
            (dropped ? " · plan discarded (log moved)" : ""),
        );
        setDialog(null);
        setView("shipments");
        await syncHead();
        await refreshMap(null);
        setSelectedShipment(result.shipment_id);
        setSolve(null);
        setDecisionError(null);
      } catch (err) {
        handleError(err);
      } finally {
        commandsInFlight.current -= 1;
        setBusy(false);
      }
    },
    [refreshMap, handleError, dropPlan, syncHead],
  );

  const cancelShipment = useCallback(
    async (shipmentId: string) => {
      setBusy(true);
      commandsInFlight.current += 1;
      try {
        await api.cancelShipment(shipmentId);
        const dropped = dropPlan();
        setNotice(
          `${shipmentId} cancelled: its reservations are released` +
            (dropped ? " · plan discarded (log moved)" : ""),
        );
        selectShipment(null);
        await syncHead();
        await refreshMap(null);
      } catch (err) {
        handleError(err);
      } finally {
        commandsInFlight.current -= 1;
        setBusy(false);
      }
    },
    [refreshMap, handleError, dropPlan, syncHead, selectShipment],
  );

  const setShipmentReady = useCallback(
    async (shipmentId: string, newReady: string) => {
      setBusy(true);
      commandsInFlight.current += 1;
      try {
        const result = await api.setReady(shipmentId, newReady);
        const dropped = dropPlan();
        const reopt = result.reopt;
        setNotice(
          `${shipmentId} now ready ${fmtTime(result.new_ready)}` +
            (reopt
              ? reopt.tier > 0
                ? ` · tier ${reopt.tier} re-opt, ${reopt.moved.length} changed` +
                  (reopt.released.length > 0 ? `, ${reopt.released.length} released` : "")
                : " · booking unaffected"
              : result.reopt_error
                ? ` · re-optimization failed: ${result.reopt_error}`
                : "") +
            trappedClause(reopt) +
            (dropped ? " · plan discarded (log moved)" : ""),
        );
        setSolve(null);
        await syncHead();
        await refreshMap(null);
      } catch (err) {
        handleError(err);
      } finally {
        commandsInFlight.current -= 1;
        setBusy(false);
      }
    },
    [refreshMap, handleError, dropPlan, syncHead],
  );

  // Order rebalancing transfers between facilities and book them.
  const rebalance = useCallback(async () => {
    setBusy(true);
    commandsInFlight.current += 1;
    try {
      const result = await api.rebalance();
      const dropped = dropPlan();
      setNotice(
        (result.transfers_registered > 0
          ? `${result.transfers_registered} rebalancing transfer${result.transfers_registered === 1 ? "" : "s"} ordered and booked`
          : "Stock already balanced: no transfers worth making") +
          (dropped ? " · plan discarded (log moved)" : ""),
      );
      await syncHead();
      await refreshMap(null);
    } catch (err) {
      handleError(err);
    } finally {
      commandsInFlight.current -= 1;
      setBusy(false);
    }
  }, [refreshMap, handleError, dropPlan, syncHead]);

  // -- network operations ---------------------------------------------------

  // A picked coordinate must not outlive its dialog: reopening the facility
  // form later must not silently reuse an abandoned pick.
  const closeDialog = useCallback(() => {
    setDialog(null);
    setPickingCoords(false);
    setPickedCoords(null);
  }, []);

  const createFacility = useCallback(
    async (body: NewFacility) => {
      setBusy(true);
      commandsInFlight.current += 1;
      try {
        const result = await api.registerFacility(body);
        const dropped = dropPlan();
        setNotice(
          `${result.facility_id} registered with ${result.zone_ids.length} ` +
            `zone${result.zone_ids.length === 1 ? "" : "s"}: connect it with a lane` +
            (dropped ? " · plan discarded (log moved)" : ""),
        );
        closeDialog();
        await syncHead();
        await refreshMap(null);
      } catch (err) {
        handleError(err);
      } finally {
        commandsInFlight.current -= 1;
        setBusy(false);
      }
    },
    [refreshMap, handleError, dropPlan, syncHead, closeDialog],
  );

  const createLane = useCallback(
    async (body: NewLane) => {
      setBusy(true);
      commandsInFlight.current += 1;
      try {
        const result = await api.registerLane(body);
        const dropped = dropPlan();
        setNotice(
          `${result.lane_ids.join(" and ")} registered: ` +
            `${Math.round(result.km).toLocaleString("en-US")} km, ${fmtDuration(result.minutes)}` +
            (dropped ? " · plan discarded (log moved)" : ""),
        );
        closeDialog();
        await syncHead();
        await refreshMap(null);
      } catch (err) {
        handleError(err);
      } finally {
        commandsInFlight.current -= 1;
        setBusy(false);
      }
    },
    [refreshMap, handleError, dropPlan, syncHead, closeDialog],
  );

  const addZone = useCallback(
    async (facilityId: string, body: NewZoneInput) => {
      setBusy(true);
      commandsInFlight.current += 1;
      try {
        const result = await api.addZone({ ...body, facility_id: facilityId });
        const dropped = dropPlan();
        setNotice(
          `${result.zone_id} added to ${facilityId}` +
            (dropped ? " · plan discarded (log moved)" : ""),
        );
        await syncHead();
        await refreshMap(null);
      } catch (err) {
        handleError(err);
      } finally {
        commandsInFlight.current -= 1;
        setBusy(false);
      }
    },
    [refreshMap, handleError, dropPlan, syncHead],
  );

  const setZoneCapacity = useCallback(
    async (zoneId: string, slots: number) => {
      setBusy(true);
      commandsInFlight.current += 1;
      try {
        await api.setZoneCapacity(zoneId, slots);
        const dropped = dropPlan();
        setNotice(
          `${zoneId} base capacity is now ${slots} slots` +
            (dropped ? " · plan discarded (log moved)" : ""),
        );
        await syncHead();
        await refreshMap(null);
      } catch (err) {
        handleError(err);
      } finally {
        commandsInFlight.current -= 1;
        setBusy(false);
      }
    },
    [refreshMap, handleError, dropPlan, syncHead],
  );

  // History is a view of the past; a plan is an artifact of the live head, so
  // looking away from the head closes its review.
  const scrub = useCallback(
    (at: string | null) => {
      // Nothing is discarded by looking away: the plan stands in the log, and
      // going back to live adopts it again.
      if (dropPlan() && at !== null) {
        setNotice("The plan stays at the live head: Back to live returns to it.");
      }
      setReplayAt(at);
    },
    [dropPlan],
  );

  const go = useCallback((next: View) => {
    setView(next);
    setPickingCoords(false);
  }, []);

  // Anything that names a shipment (a map marker, a schedule row, a
  // reservation, a what-if change) opens it in the worklist.
  const openShipment = useCallback(
    (shipmentId: string) => {
      if (!world?.shipments.some((s) => s.id === shipmentId)) {
        setNotice(`${shipmentId} is not a shipment at this point in the log.`);
        return;
      }
      go("shipments");
      selectShipment(shipmentId);
    },
    [world, go, selectShipment],
  );

  const openFacility = useCallback(
    (facilityId: string) => {
      go("network");
      setSelectedFacility(facilityId);
    },
    [go],
  );

  // Escape closes the topmost thing: an armed pick, a standing error, a
  // dialog, then the detail panel of the view on screen.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (pickingCoords) setPickingCoords(false);
      else if (error) setError(null);
      else if (dialog) closeDialog();
      else if (view === "network" && selectedFacility) setSelectedFacility(null);
      else if (view === "shipments" && selectedShipment) selectShipment(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    pickingCoords,
    error,
    dialog,
    view,
    selectedFacility,
    selectedShipment,
    selectShipment,
    closeDialog,
  ]);

  // While a plan is up, an unbooked shipment's decision IS its plan record.
  const inPlan = plan !== null && shipment?.status === "planned" && shipment.id in plan.assignments;
  const activeSolve = useMemo<Solve | null>(() => {
    if (solve) return solve;
    if (inPlan && plan && selectedShipment) {
      const record = plan.records[selectedShipment];
      if (record) return { record, committed: false, fromPlan: true };
    }
    return null;
  }, [solve, plan, inPlan, selectedShipment]);

  const solved = solve && !solve.fromPlan ? solve.record : null;
  const rows = useMemo(
    () =>
      (world?.shipments ?? []).map((s) =>
        shipmentRow(s, plan, s.id === solved?.shipment_id ? solved : null),
      ),
    [world, plan, solved],
  );
  const row = rows.find((r) => r.shipment.id === selectedShipment) ?? null;
  const facility = world?.facilities.find((f) => f.id === selectedFacility) ?? null;
  const detailOpen =
    (view === "shipments" && row !== null) || (view === "network" && facility !== null);
  const geometry = useMemo(() => panelGeometry(viewport, detailOpen), [viewport, detailOpen]);
  useLayoutEffect(() => applyPanelGeometry(geometry), [geometry]);
  const insetLeft = geometry.mapHidden ? 0 : geometry.left;
  const insetRight = geometry.mapHidden || !detailOpen ? 0 : geometry.right;
  const insets = useMemo(() => ({ left: insetLeft, right: insetRight }), [insetLeft, insetRight]);

  if (!connected) {
    return <Login onConnected={handleConnected} />;
  }

  const live = replayAt === null;
  const interactive = !busy && live;
  const onMap = view === "shipments" || view === "network";
  const activeDisruptions = world?.disruptions.filter((d) => d.status === "active").length ?? 0;
  const counts: Partial<Record<View, [number, string]>> = {
    shipments: [rows.filter(needsAction).length, "n due"],
    network: [activeDisruptions, "n hot"],
  };
  const record = activeSolve?.record ?? null;
  const routed = record?.chosen ?? row?.shipment.destination ?? null;
  const mapTitle =
    view === "network"
      ? facility
        ? `${facilityLabel(facility.id, world!.facilities)} · lanes`
        : "Network · utilization today"
      : row
        ? routed
          ? `${row.shipment.id} · ${row.booked ? "booked" : "proposed"} route`
          : `${row.shipment.id} · not routed`
        : "Network · all routes";

  return (
    <div className="app">
      <header className="top">
        <div className="plate" aria-hidden="true" />
        <div className="word">NODAL</div>
        <nav className="nav" aria-label="Views">
          {VIEWS.map(([id, label]) => {
            const [count, tone] = counts[id] ?? [0, ""];
            return (
              <button key={id} className={view === id ? "tab on" : "tab"} onClick={() => go(id)}>
                {label}
                {count > 0 && <span className={tone}>{count}</span>}
              </button>
            );
          })}
        </nav>
        <div className="top-right">
          <button
            className="btn"
            disabled={!interactive || plan !== null || !world || world.empty}
            title={
              plan
                ? "Commit or discard the plan under review first"
                : "Register a new shipment"
            }
            onClick={() => setDialog("shipment")}
          >
            + New<span className="wide">&nbsp;shipment</span>
          </button>
          <span className="m clock">{liveNow ? fmtTime(liveNow) : "—"} UTC</span>
          {live ? <Mark tone="ok">Live</Mark> : <Mark tone="warn">History</Mark>}
        </div>
      </header>

      {replayAt ? (
        <div className="replaybar">
          <Mark tone="warn">Read-only</Mark>
          <span>
            Viewing the network as of <span className="m">{fmtTime(replayAt)} UTC</span>. Nothing can
            be solved, booked or changed here.
          </span>
          <span className="grow" />
          <Scrubber liveNow={liveNow} logStart={logStart} replayAt={replayAt} onScrub={scrub} />
          <button className="btn sm" onClick={() => scrub(null)}>
            Back to live
          </button>
        </div>
      ) : (
        <div />
      )}

      <div className="stage">
        <MapView
          world={world}
          plan={view === "network" ? null : plan}
          selectedShipment={view === "network" ? null : selectedShipment}
          record={view === "network" ? null : record}
          selectedFacility={view === "network" ? selectedFacility : null}
          showRoutes={view !== "network"}
          insets={insets}
          picking={pickingCoords}
          onSelectShipment={(id) => (id ? openShipment(id) : selectShipment(null))}
          onOpenFacility={openFacility}
          onPickCoords={(coords) => {
            setPickedCoords(coords);
            setPickingCoords(false);
          }}
        />

        {world && onMap && !world.empty && (
          <>
            <div className="float maptitle micro">{mapTitle}</div>
            <div className="float legend micro">
              {view === "network" ? (
                <>
                  <span>
                    <i className="sq" />
                    under 70%
                  </span>
                  <span>
                    <i className="sq warn" />
                    70–90%
                  </span>
                  <span>
                    <i className="sq bad" />
                    90%+
                  </span>
                  <span>
                    <i className="sq shut" />
                    closed
                  </span>
                </>
              ) : row ? (
                <>
                  <span>
                    <i className="ln sel" />
                    route
                  </span>
                  {record && record.scored.length > 1 && (
                    <span>
                      <i className="ln alt" />
                      next-best options
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span>
                    <i className="ln" />
                    booked
                  </span>
                  {plan && (
                    <span>
                      <i className="ln prop" />
                      proposed
                    </span>
                  )}
                  <span>
                    <i className="sq bad" />
                    90%+
                  </span>
                  <span>
                    <i className="sq shut" />
                    closed
                  </span>
                </>
              )}
            </div>
          </>
        )}
        {pickingCoords && (
          <div className="float pick-hint micro">
            Click the map where the facility sits · Esc cancels
          </div>
        )}

        {world && view === "shipments" && (
          <>
            <ShipmentsPanel
              rows={rows}
              facilities={world.facilities}
              selected={selectedShipment}
              plan={plan}
              live={live}
              busy={!interactive}
              liveNow={liveNow}
              onSelect={selectShipment}
              onPlanAll={() => void optimizeAll()}
              onCommitPlan={() => void commitPlan()}
              onDiscardPlan={() => void discardPlan()}
              onRebalance={() => void rebalance()}
            />
            {row ? (
              <ShipmentDetail
                key={row.shipment.id}
                row={row}
                facilities={world.facilities}
                lanes={world.lanes}
                solve={activeSolve}
                loadError={decisionError}
                busy={!interactive}
                live={live}
                liveNow={liveNow}
                onSolve={() => void runSolve()}
                onCommit={() => void commitSolve()}
                onCancelShipment={() => void cancelShipment(row.shipment.id)}
                onSetReady={(newReady) => void setShipmentReady(row.shipment.id, newReady)}
                onOpenFacility={openFacility}
                onClose={() => selectShipment(null)}
              />
            ) : (
              <AttentionCard
                wide={viewport >= 1500}
                rows={rows}
                facilities={world.facilities}
                disruptions={world.disruptions}
                liveNow={liveNow}
                onSelectShipment={openShipment}
                onOpenFacility={openFacility}
                onOpenNetwork={() => go("network")}
              />
            )}
          </>
        )}

        {world && view === "network" && (
          <>
            <NetworkPanel
              facilities={world.facilities}
              lanes={world.lanes}
              disruptions={world.disruptions}
              selected={selectedFacility}
              live={live}
              busy={!interactive}
              liveNow={liveNow}
              onSelect={setSelectedFacility}
              onEndDisruption={(id, until) => void endDisruption(id, until)}
              onNew={setDialog}
            />
            {facility && (
              <FacilityPanel
                key={facility.id}
                facilityId={facility.id}
                summary={facility}
                disruptions={world.disruptions.filter((d) => d.facility_id === facility.id)}
                at={replayAt}
                live={live}
                liveNow={liveNow}
                busy={busy}
                onClose={() => setSelectedFacility(null)}
                onDisrupt={disrupt}
                onEndDisruption={(id, until) => void endDisruption(id, until)}
                onAddZone={(body) => void addZone(facility.id, body)}
                onSetZoneCapacity={(zoneId, slots) => void setZoneCapacity(zoneId, slots)}
                onSelectShipment={openShipment}
              />
            )}
          </>
        )}

        {view === "schedule" && (
          <SchedulesPanel
            at={replayAt}
            version={world?.seq}
            facilities={world?.facilities ?? []}
            onSelectShipment={openShipment}
          />
        )}
        {view === "forecast" && (
          <ForecastPanel
            at={replayAt}
            version={world?.seq}
            facilities={world?.facilities ?? []}
            live={live}
            busy={!interactive}
            planPending={plan !== null}
            onOpenFacility={openFacility}
            onRebalance={() => void rebalance()}
          />
        )}
        {view === "whatif" && world && (
          <WhatIfPanel
            facilities={world.facilities}
            shipments={world.shipments}
            at={replayAt}
            onSelectShipment={openShipment}
          />
        )}
        {view === "history" && (
          <HistoryPanel
            version={world?.seq}
            liveNow={liveNow}
            logStart={logStart}
            replayAt={replayAt}
            onScrub={scrub}
            onView={(at) => {
              scrub(at);
              go("shipments");
            }}
          />
        )}
      </div>

      {dialog === "shipment" && world && (
        <NewShipmentPanel
          facilities={world.facilities}
          liveNow={liveNow}
          busy={busy}
          onCreate={(body) => void createShipment(body)}
          onClose={closeDialog}
        />
      )}
      {dialog === "facility" && (
        <FacilityDialog
          busy={busy}
          picking={pickingCoords}
          pickedCoords={pickedCoords}
          onPickCoords={setPickingCoords}
          onCreate={(body) => void createFacility(body)}
          onClose={closeDialog}
        />
      )}
      {dialog === "lane" && world && (
        <LaneDialog
          facilities={world.facilities}
          busy={busy}
          onCreate={(body) => void createLane(body)}
          onClose={closeDialog}
        />
      )}

      {(error || notice) && (
        <div className={error ? "toast error" : "toast"} role="status">
          <span>{error ?? notice}</span>
          <button
            aria-label="Dismiss"
            onClick={() => {
              setError(null);
              setNotice(null);
            }}
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}
