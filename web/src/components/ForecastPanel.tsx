/* Forecast: projected stock against its cover target per facility and group,
   with whatever runs out first on top. */

import { useEffect, useState } from "react";

import { api } from "../api";
import type { FacilitySummary, ForecastData } from "../api";
import { fmtDay } from "../fmt";
import { facilityName } from "../view";
import { ConfirmButton, Mark } from "./Bits";

type Group = ForecastData["facilities"][number]["groups"][number];

function Spark({ group, low }: { group: Group; low: boolean }) {
  const width = 200;
  const height = 22;
  const { series, target } = group;
  const peak = Math.max(target * 1.2, ...series.map((point) => point.projected), 1);
  const y = (value: number) => (height - 1 - (value / peak) * (height - 2)).toFixed(1);
  const points = series
    .map((point, index) => `${((index / Math.max(series.length - 1, 1)) * width).toFixed(1)},${y(point.projected)}`)
    .join(" ");
  return (
    <svg
      className={low ? "spark low" : "spark"}
      width={width}
      height={height}
      role="img"
      aria-label="14-day projection"
    >
      <line x1={0} x2={width} y1={y(target)} y2={y(target)} />
      <polyline points={points} />
    </svg>
  );
}

interface Props {
  at: string | null;
  /** The log head the view was opened at: a move refetches. */
  version: number | undefined;
  facilities: FacilitySummary[];
  live: boolean;
  busy: boolean;
  /** A plan is under review: the server refuses to rebalance until it is settled. */
  planPending: boolean;
  onOpenFacility: (facilityId: string) => void;
  onRebalance: () => void;
}

export function ForecastPanel({
  at,
  version,
  facilities,
  live,
  busy,
  planPending,
  onOpenFacility,
  onRebalance,
}: Props) {
  const [data, setData] = useState<ForecastData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .forecast(14, at)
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

  const rows = (data?.facilities ?? [])
    .flatMap((facility) =>
      facility.groups.map((group) => {
        const below = group.series.find((point) => point.projected < group.target);
        const out = group.series.find((point) => point.projected <= 0);
        const day = (point: { day: string }) => new Date(point.day).getTime();
        return {
          facilityId: facility.facility_id,
          group,
          below,
          out,
          rank: out ? day(out) : below ? day(below) + 1e13 : 1e15,
        };
      }),
    )
    .sort((a, b) => a.rank - b.rank || a.facilityId.localeCompare(b.facilityId));
  const runOut = rows.filter((row) => row.out).length;
  const dip = rows.filter((row) => row.below && !row.out).length;

  return (
    <section className="sheet">
      <div className="tools">
        <h2>Stock against target</h2>
        <span className="micro">next 14 days · target = cover days × daily demand</span>
        <span className="grow" />
        {live && (
          <ConfirmButton
            label="Rebalance stock"
            confirm="Confirm?"
            disabled={busy || planPending}
            title={
              planPending
                ? "Commit or discard the plan under review first"
                : "Order transfers that bring stock back to target, and book them"
            }
            onConfirm={onRebalance}
          />
        )}
      </div>
      <div className="scroll">
        <table className="t tight">
          <thead>
            <tr>
              <th>Facility</th>
              <th>Group</th>
              <th className="num">In stock</th>
              <th className="num">Target</th>
              <th className="num">Demand / day</th>
              <th className="num">Days of cover</th>
              <th>Projection · dashed = target</th>
              <th>Outlook</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ facilityId, group, below, out }) => (
              <tr
                key={`${facilityId}/${group.group}`}
                tabIndex={0}
                className="row"
                onClick={() => onOpenFacility(facilityId)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") onOpenFacility(facilityId);
                }}
              >
                <td className="nowrap">
                  <span className="m id">{facilityId}</span>&ensp;
                  {facilityName(facilityId, facilities)}
                </td>
                <td>{group.group}</td>
                <td className="num m">{group.current}</td>
                <td className="num m">{group.target}</td>
                <td className="num m">{group.rate}</td>
                <td className="num m">{group.rate ? (group.current / group.rate).toFixed(1) : "—"}</td>
                <td>
                  <Spark group={group} low={below !== undefined} />
                </td>
                <td className="nowrap">
                  {out ? (
                    <Mark tone="bad">
                      {group.current <= 0 ? "Out of stock now" : `Runs out ${fmtDay(out.day)}`}
                    </Mark>
                  ) : below ? (
                    <Mark tone="warn">Below target from {fmtDay(below.day)}</Mark>
                  ) : (
                    <Mark tone="ok">Above target</Mark>
                  )}
                </td>
              </tr>
            ))}
            {error && (
              <tr>
                <td colSpan={8} className="empty problem">
                  {error}
                </td>
              </tr>
            )}
            {data && rows.length === 0 && (
              <tr>
                <td colSpan={8} className="empty">
                  No demand rates are registered in this world.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="foot micro">
        What runs out first is on top · {runOut} run out, {dip} dip below target,{" "}
        {rows.length - runOut - dip} stay above
      </div>
    </section>
  );
}
