"use client";

import type { ScheduleMode } from "@wealthos/types";

const LABEL: Record<ScheduleMode, string> = { AUTO: "Auto", ASK: "Ask me", OFF: "Off" };
const HINT: Record<ScheduleMode, string> = {
  AUTO: "Recorded automatically on the due date — you can undo it.",
  ASK: "You get a notification on the due date and confirm it yourself.",
  OFF: "No reminders and nothing recorded automatically.",
};

/**
 * The one switch used everywhere a money event repeats (SIPs, premiums, recurring income and
 * expenses, goal plans): Auto = record it for me, Ask me = human in the loop, Off = nothing.
 */
export function ScheduleModeSwitch({
  value,
  onChange,
  modes = ["AUTO", "ASK", "OFF"],
  disabled,
  label = "When it's due",
  showHint = false,
}: {
  value: ScheduleMode;
  onChange: (mode: ScheduleMode) => void;
  modes?: ScheduleMode[];
  disabled?: boolean;
  label?: string;
  showHint?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        {label && <span className="text-xs text-ink-faint">{label}</span>}
        <div className="segmented" role="group" aria-label={label || "Schedule mode"}>
          {modes.map((m) => (
            <button key={m} type="button" aria-pressed={value === m} disabled={disabled} onClick={() => value !== m && onChange(m)}>
              {LABEL[m]}
            </button>
          ))}
        </div>
      </div>
      {showHint && <p className="text-xs text-ink-faint">{HINT[value]}</p>}
    </div>
  );
}

export function ScheduleModeBadge({ mode }: { mode: ScheduleMode | string }) {
  if (mode === "AUTO") return <span className="badge badge-success">Auto</span>;
  if (mode === "ASK") return <span className="badge badge-info">Ask me</span>;
  return <span className="badge badge-info opacity-70">Off</span>;
}
