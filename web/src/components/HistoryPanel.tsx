/* History: the event log, newest first, and the way into viewing the network
   as it stood at any point in it. */

import { useEffect, useMemo, useState } from "react";

import { api } from "../api";
import type { EventRow } from "../api";
import { fmtTime } from "../fmt";

const STEPS = 200;
const MIN_SPAN_MS = 60 * 60 * 1000; // a one-event log still gets a usable slider
const PAGE = 300;

/** Scrub across the log's real span, first event to live now, so every slider
    position lands on history that exists. The far right end is the live head. */
export function Scrubber({
  liveNow,
  logStart,
  replayAt,
  onScrub,
}: {
  liveNow: string | null;
  /** Timestamp of the log's first event; null until the head probe learns it. */
  logStart: string | null;
  replayAt: string | null;
  onScrub: (at: string | null) => void;
}) {
  const end = useMemo(() => (liveNow ? new Date(liveNow).getTime() : null), [liveNow]);
  if (end === null) return null;
  const start = Math.min(logStart ? new Date(logStart).getTime() : end, end - MIN_SPAN_MS);
  const current = replayAt ? new Date(replayAt).getTime() : end;
  const step = Math.round(((current - start) / (end - start)) * STEPS);
  return (
    <input
      className="scrub"
      type="range"
      min={0}
      max={STEPS}
      value={Math.max(0, Math.min(STEPS, step))}
      aria-label="View the network as of"
      onChange={(event) => {
        const value = Number(event.target.value);
        onScrub(
          value >= STEPS
            ? null
            : new Date(start + (value / STEPS) * (end - start)).toISOString(),
        );
      }}
    />
  );
}

/** "AllocationDecided" → "Allocation decided". */
const readable = (type: string) =>
  type.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^(\w)(.*)$/, (_, a: string, b: string) => a + b.toLowerCase());

interface Props {
  /** The live log head: a move refetches. */
  version: number | undefined;
  liveNow: string | null;
  logStart: string | null;
  replayAt: string | null;
  onScrub: (at: string | null) => void;
  /** Open the network as it stood at an event. */
  onView: (at: string) => void;
}

export function HistoryPanel({ version, liveNow, logStart, replayAt, onScrub, onView }: Props) {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [head, setHead] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [type, setType] = useState("all");

  useEffect(() => {
    let cancelled = false;
    // The feed reads oldest first from a sequence number, so the newest page
    // starts PAGE events below the head.
    api
      .events(0, 1)
      .then((probe) => api.events(Math.max(0, probe.head - PAGE), PAGE))
      .then((body) => {
        if (cancelled) return;
        setEvents([...body.events].reverse());
        setHead(body.head);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [version]);

  const types = [...new Set(events.map((event) => event.type))].sort();
  const rows = events.filter((event) => type === "all" || event.type === type);

  return (
    <section className="sheet">
      <div className="tools">
        <select
          className="field"
          value={type}
          aria-label="Event type"
          onChange={(event) => setType(event.target.value)}
        >
          <option value="all">All event types</option>
          {types.map((name) => (
            <option key={name} value={name}>
              {readable(name)}
            </option>
          ))}
        </select>
        <span className="micro">{rows.length} events · newest first</span>
        <span className="grow" />
        {replayAt === null && (
          <>
            <span className="micro">View the network as of</span>
            <Scrubber liveNow={liveNow} logStart={logStart} replayAt={null} onScrub={onScrub} />
            <span className="m nowrap">{liveNow ? `${fmtTime(liveNow)} · live` : "—"}</span>
          </>
        )}
      </div>
      <div className="scroll">
        <table className="t tight">
          <thead>
            <tr>
              <th className="num">#</th>
              <th>Time</th>
              <th>Event</th>
              <th>About</th>
              <th>By</th>
              <th>Because of</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((event) => (
              <tr key={event.seq}>
                <td className="num m muted">{event.seq}</td>
                <td className="m nowrap">{fmtTime(event.ts)}</td>
                <td>{readable(event.type)}</td>
                <td className="nowrap">
                  <span className="m id">{event.entity_id}</span>{" "}
                  <span className="sub">{event.entity_type}</span>
                </td>
                <td>{event.actor}</td>
                <td className="m muted">{event.cause ?? ""}</td>
                <td className="num">
                  <button className="link quiet" onClick={() => onView(event.ts)}>
                    View network at this point
                  </button>
                </td>
              </tr>
            ))}
            {error && (
              <tr>
                <td colSpan={7} className="empty problem">
                  {error}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="foot micro">
        {head > events.length ? `Newest ${events.length} of ${head} · ` : ""}
        Append-only: every booking, disruption and plan review is an event
      </div>
    </section>
  );
}
