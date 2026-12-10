"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { ScheduleItemDTO, ScheduleMode, SchedulesOverviewDTO, UserSettingsDTO } from "@wealthos/types";
import { api, ApiError } from "@/lib/api-client";
import { emitFinancialChange } from "@/lib/financial-events";
import { formatINR } from "@/lib/format";
import { ScheduleModeSwitch } from "./ScheduleModeSwitch";

// SETTINGS → SCHEDULES: every repeating money event in one list, each with its own switch.
//   Auto   — recorded for you on the due date (from the day you choose Auto; never back-filled)
//   Ask me — a notification on the due date; nothing is recorded until you confirm it
// Premiums are set up per policy in Protect (they need dates); everything else switches here.

type Group = { key: keyof SchedulesOverviewDTO["schedules"]; title: string; hint: string; modes: ScheduleMode[]; link: string };
const GROUPS: Group[] = [
  { key: "sips", title: "SIPs", hint: "Auto records the instalment as invested on its date.", modes: ["AUTO", "ASK", "OFF"], link: "/money/investments?tab=sips" },
  { key: "premiums", title: "Insurance premiums", hint: "Premiums are added to Expenses. Set dates and amounts in Protect.", modes: ["AUTO", "ASK", "OFF"], link: "/protect" },
  { key: "recurringIncome", title: "Recurring income", hint: "Salary, rent received… Auto adds it to Income on its date.", modes: ["AUTO", "ASK"], link: "/money/income" },
  { key: "recurringExpenses", title: "Recurring bills & expenses", hint: "Rent, subscriptions… Auto adds it to Expenses on its date.", modes: ["AUTO", "ASK"], link: "/money/expenses" },
  { key: "goals", title: "Goal & emergency-fund plans", hint: "Your monthly plan amount is set aside from cash (nothing is spent).", modes: ["AUTO", "ASK", "OFF"], link: "/money/goals" },
];

export function SchedulesPanel({ settings, onSettings }: { settings: UserSettingsDTO; onSettings: (patch: Partial<UserSettingsDTO>) => void }) {
  const [data, setData] = useState<SchedulesOverviewDTO | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    api.schedules
      .overview()
      .then(setData)
      .catch((e) => setError(e instanceof ApiError ? e.message : "Could not load your schedules."));
  }, []);
  useEffect(() => load(), [load]);

  const change = async (group: Group["key"], item: ScheduleItemDTO, mode: ScheduleMode) => {
    setBusy(item.id);
    setError(null);
    setNotice(null);
    try {
      if (group === "sips") await api.investments.setSipMode(item.id, mode);
      else if (group === "recurringIncome") await api.schedules.setRecurringMode("income", item.id, mode === "ASK" ? "ASK" : "AUTO");
      else if (group === "recurringExpenses") await api.schedules.setRecurringMode("expense", item.id, mode === "ASK" ? "ASK" : "AUTO");
      else if (group === "goals") await api.schedules.setGoalMode(item.id, mode);
      else if (group === "premiums") {
        await api.insurance.setPremiumSchedule(item.id, { mode });
      }
      setNotice(mode === "AUTO" ? `${item.name}: automatic from today.` : mode === "ASK" ? `${item.name}: you'll be asked on each due date.` : `${item.name}: off.`);
      emitFinancialChange(group === "sips" ? "investment" : group === "goals" ? "goal" : "expense");
      load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not change that schedule.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <section id="schedules" className="panel scroll-mt-24 p-4 sm:p-5">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="font-display text-lg text-ink">Schedules — Auto or Ask me</h2>
          <p className="mt-0.5 max-w-xl text-sm text-ink-soft">
            Choose, for each repeating payment, whether WealthOS records it for you on the due date or asks you first in the Action Center.
          </p>
        </div>
        <div className="flex flex-col gap-2 text-xs text-ink-soft sm:items-end">
          <ScheduleModeSwitch label="Default for new schedules" modes={["ASK", "AUTO"]} value={(settings.defaultScheduleMode ?? "ASK") as ScheduleMode} onChange={(m) => onSettings({ defaultScheduleMode: m })} />
          <label className="flex items-center gap-2">
            Remind me
            <select value={settings.reminderDaysBefore ?? 3} onChange={(e) => onSettings({ reminderDaysBefore: Number(e.target.value) })} className="input w-auto py-1 text-xs">
              {[0, 1, 2, 3, 5, 7].map((d) => (
                <option key={d} value={d}>
                  {d === 0 ? "on the day" : `${d} day${d > 1 ? "s" : ""} before`}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      {error && (
        <p role="alert" className="mb-3 text-sm text-loss">
          {error}
        </p>
      )}
      {notice && <p className="mb-3 text-sm text-gain">{notice}</p>}
      {!data ? (
        <p className="text-sm text-ink-faint">Loading…</p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {GROUPS.map((g) => {
            const items = data.schedules[g.key];
            return (
              <div key={g.key} className="rounded-lg border border-line p-3">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium text-ink">{g.title}</p>
                    <p className="text-xs text-ink-faint">{g.hint}</p>
                  </div>
                  <Link href={g.link} className="shrink-0 text-xs font-medium text-marigold-600 hover:underline">
                    Open
                  </Link>
                </div>
                {items.length === 0 ? (
                  <p className="py-2 text-xs text-ink-faint">Nothing here yet.</p>
                ) : (
                  <ul className="divide-y divide-line">
                    {items.map((i) => (
                      <li key={i.id} className="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0">
                          <p className="truncate text-sm text-ink">{i.name}</p>
                          <p className="text-xs text-ink-faint">
                            {i.amount && Number(i.amount) > 0 ? formatINR(i.amount) : "—"}
                            {i.frequency ? ` · ${String(i.frequency).toLowerCase()}` : ""}
                            {g.key === "premiums" && !i.configured ? " · set dates in Protect first" : ""}
                          </p>
                        </div>
                        {g.key === "premiums" && !i.configured ? (
                          <Link href={`/protect?policy=${i.id}`} className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-surface-muted">
                            Set up
                          </Link>
                        ) : (
                          <ScheduleModeSwitch label="" modes={g.modes} value={i.mode} disabled={busy === i.id} onChange={(m) => void change(g.key, i, m)} />
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
