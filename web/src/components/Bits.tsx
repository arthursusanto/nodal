/* Small parts every view shares. */

import { useState } from "react";
import type { ReactNode } from "react";

import type { ShipmentSummary } from "../api";
import { fmtTemp } from "../fmt";
import type { Tone } from "../view";

/** A status: a small square and a caps label. */
export function Mark({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`st ${tone}`}>
      <i />
      {children}
    </span>
  );
}

/** What the cargo needs beyond space; null when it needs nothing special. */
export function Tags({ shipment }: { shipment: ShipmentSummary }) {
  const { temp_c, compat_class } = shipment.requirements;
  if (!temp_c && !compat_class) return null;
  return (
    <div className="tags">
      {temp_c && <span className="tag cold">{fmtTemp(temp_c)}</span>}
      {compat_class && <span className="tag">{compat_class}</span>}
    </div>
  );
}

const utilTone = (utilization: number) =>
  utilization >= 0.9 ? "bad" : utilization >= 0.7 ? "warn" : "";

export function Util({ value }: { value: number }) {
  const percent = Math.round(value * 100);
  const tone = utilTone(value);
  return (
    <div className="util">
      <div className="bar">
        <i className={tone || "n"} style={{ width: `${Math.min(100, percent)}%` }} />
      </div>
      <span className={`m num ${tone}`}>{percent}%</span>
    </div>
  );
}

/** A command that is hard to take back asks twice: the first click arms it,
    the second runs it, and looking away disarms it. */
export function ConfirmButton({
  label,
  confirm,
  className = "btn",
  disabled,
  title,
  onConfirm,
}: {
  label: string;
  confirm: string;
  className?: string;
  disabled: boolean;
  title?: string;
  onConfirm: () => void;
}) {
  const [armed, setArmed] = useState(false);
  return (
    <button
      className={armed ? `${className} danger armed` : className}
      disabled={disabled}
      title={title}
      onClick={() => {
        if (armed) onConfirm();
        setArmed(!armed);
      }}
      onBlur={() => setArmed(false)}
    >
      {armed ? confirm : label}
    </button>
  );
}
