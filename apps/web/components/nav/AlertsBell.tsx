"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { AlertActionVerb, AlertDTO } from "@wealthos/types";
import { api } from "@/lib/api-client";
import { needsConfirmation, useActionCenter } from "@/lib/action-center";
import { formatINR } from "@/lib/format";
import { formatDay } from "@/lib/dates";

// ACTION CENTER. The bell opens a drawer with two tabs:
//   To confirm — things waiting for you (human in the loop): tap Paid / Received / Skip right here,
//                no need to open the section and dig for the record.
//   Updates    — reminders, "added automatically — looks right?" notices (with Undo) and alerts.
// Every button calls the server, which runs the same method the section's own page uses.

const SEVERITY_DOT: Record<AlertDTO["severity"], string> = {
  INFO: "bg-ink-faint",
  WARNING: "bg-warn",
  CRITICAL: "bg-loss",
};

type ButtonSpec = { label: string; verb: AlertActionVerb; primary?: boolean; needsAmount?: boolean };

function buttonsFor(alert: AlertDTO): ButtonSpec[] {
  const p = (alert.actionPayload ?? {}) as Record<string, unknown>;
  switch (alert.actionKind) {
    case "SIP_INSTALMENT":
      return [
        { label: "Paid", verb: "PAID", primary: true },
        { label: "Other amount", verb: "PAID_AMOUNT", needsAmount: true },
        { label: "Skipped", verb: "SKIP" },
        { label: "Failed", verb: "FAILED" },
      ];
    case "PREMIUM":
      return p.possibleDuplicateOf
        ? [
            { label: "Link existing expense", verb: "LINK", primary: true },
            { label: "It's a different payment", verb: "PAID" },
            { label: "Skip", verb: "SKIP" },
          ]
        : [
            { label: "Paid", verb: "PAID", primary: true },
            { label: "Other amount", verb: "PAID_AMOUNT", needsAmount: true },
            { label: "Skip", verb: "SKIP" },
          ];
    case "RECURRING":
      return [
        { label: p.sourceType === "INCOME" ? "Received" : "Paid", verb: "CONFIRM", primary: true },
        { label: "Other amount", verb: "PAID_AMOUNT", needsAmount: true },
        { label: "Skip", verb: "SKIP" },
      ];
    case "RECEIVABLE":
      return [
        { label: "Received in full", verb: "RECEIVED", primary: true },
        { label: "Received part", verb: "PAID_AMOUNT", needsAmount: true },
      ];
    case "GOAL_PLAN":
      return [
        { label: `Add ${p.amount ? formatINR(Number(p.amount)) : "it"}`, verb: "CONFIRM", primary: true },
        { label: "Other amount", verb: "PAID_AMOUNT", needsAmount: true },
        { label: "Skip this month", verb: "SKIP" },
      ];
    case "EMI":
      return [
        { label: "Paid", verb: "PAID", primary: true },
        { label: "Other amount", verb: "PAID_AMOUNT", needsAmount: true },
      ];
    case "COACH_NUDGE":
      return [{ label: "Got it", verb: "OK", primary: true }];
    case "UNDO_PREMIUM":
    case "UNDO_SIP":
    case "UNDO_GOAL":
      return [
        { label: "Looks right", verb: "OK", primary: true },
        { label: "Undo", verb: "UNDO" },
      ];
    default:
      return [];
  }
}

function ActionCard({ alert }: { alert: AlertDTO }) {
  const { act, dismiss, snooze, markRead, setOpen } = useActionCenter();
  const [busy, setBusy] = useState(false);
  const [amountFor, setAmountFor] = useState<ButtonSpec | null>(null);
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [laterOpen, setLaterOpen] = useState(false);
  const buttons = buttonsFor(alert);

  const press = async (b: ButtonSpec) => {
    if (b.needsAmount && !amountFor) {
      setAmountFor(b);
      return;
    }
    const value = b.needsAmount ? Number(amount) : undefined;
    if (b.needsAmount && (!value || value <= 0)) {
      setError("Enter the amount.");
      return;
    }
    setBusy(true);
    setError(null);
    const err = await act(alert, b.verb, value ? { amount: value } : {});
    setBusy(false);
    if (err) setError(err);
  };

  return (
    <li className={`rounded-lg border p-3 transition-colors ${alert.isRead && !needsConfirmation(alert) ? "border-line bg-surface" : "border-line bg-surface shadow-card"}`}>
      <div className="flex gap-2.5">
        <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${SEVERITY_DOT[alert.severity]}`} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <p className={`text-sm font-medium ${alert.isRead && !needsConfirmation(alert) ? "text-ink-soft" : "text-ink"}`}>{alert.title}</p>
            <button
              type="button"
              onClick={() => void dismiss(alert.id)}
              className="-mr-1 -mt-1 rounded p-1 text-ink-faint hover:bg-surface-muted hover:text-ink"
              aria-label={`Dismiss: ${alert.title}`}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M18 6L6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-ink-faint">{alert.message}</p>
          {alert.dueDate && <p className="mt-1 text-[11px] uppercase tracking-wide text-ink-faint">Due {formatDay(alert.dueDate)}</p>}

          {amountFor && (
            <div className="mt-2 flex items-center gap-2">
              <label className="sr-only" htmlFor={`amt-${alert.id}`}>
                Amount
              </label>
              <span className="text-sm text-ink-faint">₹</span>
              <input
                id={`amt-${alert.id}`}
                type="number"
                inputMode="decimal"
                min="0"
                step="0.01"
                autoFocus
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className="input h-9 w-32 py-1 text-sm"
                placeholder="Amount"
              />
              <button type="button" disabled={busy} onClick={() => void press(amountFor)} className="rounded-md bg-marigold-500 px-3 py-1.5 text-xs font-medium text-onaccent hover:bg-marigold-600 disabled:opacity-50">
                Save
              </button>
              <button type="button" onClick={() => setAmountFor(null)} className="text-xs text-ink-faint hover:text-ink">
                Cancel
              </button>
            </div>
          )}

          {error && (
            <p role="alert" className="mt-2 text-xs text-loss">
              {error}
            </p>
          )}

          {!amountFor && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              {buttons.map((b) => (
                <button
                  key={b.label}
                  type="button"
                  disabled={busy}
                  onClick={() => void press(b)}
                  className={
                    b.primary
                      ? "rounded-md bg-marigold-500 px-3 py-1.5 text-xs font-medium text-onaccent hover:bg-marigold-600 disabled:opacity-50"
                      : "rounded-md border border-line px-2.5 py-1.5 text-xs text-ink-soft hover:bg-surface-muted hover:text-ink disabled:opacity-50"
                  }
                >
                  {b.label}
                </button>
              ))}
              {needsConfirmation(alert) && (
                <span className="relative">
                  <button type="button" onClick={() => setLaterOpen((o) => !o)} aria-expanded={laterOpen} className="rounded-md px-2 py-1.5 text-xs text-ink-faint hover:bg-surface-muted hover:text-ink">
                    Later ▾
                  </button>
                  {laterOpen && (
                    <span className="absolute left-0 top-full z-10 mt-1 flex flex-col rounded-md border border-line bg-surface p-1 shadow-popover">
                      {[1, 3, 7].map((d) => (
                        <button key={d} type="button" onClick={() => void snooze(alert.id, d)} className="whitespace-nowrap rounded px-3 py-1.5 text-left text-xs text-ink hover:bg-surface-muted">
                          {d === 1 ? "Tomorrow" : `In ${d} days`}
                        </button>
                      ))}
                    </span>
                  )}
                </span>
              )}
              {alert.link && (
                <Link href={alert.link} onClick={() => setOpen(false)} className="ml-auto text-xs font-medium text-marigold-600 hover:underline">
                  Open
                </Link>
              )}
              {!needsConfirmation(alert) && !alert.isRead && buttons.length === 0 && (
                <button type="button" onClick={() => void markRead(alert.id)} className="text-xs text-ink-faint hover:text-ink">
                  Mark read
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

export function ActionCenterDrawer() {
  const { open, setOpen, toConfirm, updates, loading, error, refresh, markAllRead } = useActionCenter();
  const [tab, setTab] = useState<"confirm" | "updates">("confirm");
  const [approvals, setApprovals] = useState<{ approvalId: string; summary: string }[]>([]);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setTab(toConfirm.length > 0 ? "confirm" : "updates");
    api.agent
      .approvals("PENDING")
      .then((rows) => setApprovals(rows.map((r) => ({ approvalId: r.approvalId, summary: r.summary }))))
      .catch(() => setApprovals([]));
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    panel.current?.focus();
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;
  const list = tab === "confirm" ? toConfirm : updates;

  return (
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="true" aria-label="Action Center">
      <div className="absolute inset-0 bg-black/40" onClick={() => setOpen(false)} aria-hidden="true" />
      <div ref={panel} tabIndex={-1} className="absolute inset-y-0 right-0 flex w-full max-w-md flex-col bg-paper shadow-popover outline-none sm:rounded-l-xl">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div>
            <p className="font-display text-lg text-ink">Action Center</p>
            <p className="text-xs text-ink-faint">Confirm payments and see what changed — without leaving this page.</p>
          </div>
          <button type="button" onClick={() => setOpen(false)} className="rounded-md p-2 text-ink-faint hover:bg-surface-muted hover:text-ink" aria-label="Close Action Center">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div role="tablist" aria-label="Notifications" className="flex gap-1 border-b border-line px-3">
          {(
            [
              ["confirm", `To confirm${toConfirm.length ? ` (${toConfirm.length})` : ""}`],
              ["updates", `Updates${updates.length ? ` (${updates.length})` : ""}`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              className={`border-b-2 px-3 py-2.5 text-sm ${tab === key ? "border-marigold-500 font-medium text-ink" : "border-transparent text-ink-faint hover:text-ink"}`}
            >
              {label}
            </button>
          ))}
          <div className="ml-auto flex items-center gap-2">
            {tab === "updates" && updates.some((u) => !u.isRead) && (
              <button type="button" onClick={() => void markAllRead()} className="text-xs text-ink-faint hover:text-ink">
                Mark all read
              </button>
            )}
            <button type="button" onClick={() => void refresh()} disabled={loading} className="text-xs text-ink-faint hover:text-ink disabled:opacity-50">
              {loading ? "Checking…" : "Refresh"}
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-3 py-3">
          {tab === "confirm" && approvals.length > 0 && (
            <div className="mb-3 rounded-lg border border-marigold-500/30 bg-marigold-50 p-3">
              <p className="text-sm font-medium text-ink">AI Agent is waiting for your approval</p>
              <ul className="mt-1 space-y-0.5 text-xs text-ink-soft">
                {approvals.slice(0, 3).map((a) => (
                  <li key={a.approvalId}>• {a.summary}</li>
                ))}
              </ul>
              <Link href="/ai-agent" onClick={() => setOpen(false)} className="mt-2 inline-block text-xs font-medium text-marigold-600 hover:underline">
                Review in AI Agent
              </Link>
            </div>
          )}
          {error ? (
            <p className="px-2 py-8 text-center text-sm text-loss">{error}</p>
          ) : list.length === 0 ? (
            <div className="px-4 py-12 text-center">
              <p className="text-sm font-medium text-ink">{tab === "confirm" ? "You're all caught up" : "No updates right now"}</p>
              <p className="mt-1 text-xs text-ink-faint">
                {tab === "confirm" ? "SIPs, premiums and other payments set to “Ask me” will appear here on their due date." : "Reminders and automatic records will show up here."}
              </p>
            </div>
          ) : (
            <ul className="space-y-2.5">
              {list.map((a) => (
                <ActionCard key={a.id} alert={a} />
              ))}
            </ul>
          )}
        </div>

        <div className="border-t border-line px-4 py-3 text-xs text-ink-faint">
          Choose Auto or Ask me for each schedule in{" "}
          <Link href="/settings#schedules" onClick={() => setOpen(false)} className="font-medium text-marigold-600 hover:underline">
            Settings → Schedules
          </Link>
          .
        </div>
      </div>
    </div>
  );
}

/** The bell in the top bar: a count of what needs you, opening the Action Center. */
export function AlertsBell() {
  const { unread, toConfirm, setOpen } = useActionCenter();
  return (
    <button
      type="button"
      onClick={() => setOpen(true)}
      className="relative flex h-10 w-10 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-surface-muted hover:text-ink"
      aria-label={`Action Center${unread ? `, ${unread} new` : ""}`}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
        <path d="M13.73 21a2 2 0 01-3.46 0" />
      </svg>
      {unread > 0 && (
        <span className={`absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-white ${toConfirm.length ? "bg-loss" : "bg-marigold-500"}`}>
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </button>
  );
}

/** A slim banner at the top of every page while something waits for the user's confirmation. */
export function ActionBanner() {
  const { toConfirm, setOpen } = useActionCenter();
  if (toConfirm.length === 0) return null;
  const first = toConfirm[0];
  return (
    <div className="mb-6 flex flex-col gap-3 rounded-xl border border-marigold-500/30 bg-marigold-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-start gap-3">
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-marigold-500 text-xs font-semibold text-onaccent">{toConfirm.length}</span>
        <div className="min-w-0">
          <p className="text-sm font-medium text-ink">
            {toConfirm.length === 1 ? "1 payment needs your OK" : `${toConfirm.length} payments need your OK`}
          </p>
          <p className="truncate text-xs text-ink-soft">{first.title}</p>
        </div>
      </div>
      <button type="button" onClick={() => setOpen(true)} className="shrink-0 rounded-md bg-marigold-500 px-4 py-2 text-sm font-medium text-onaccent hover:bg-marigold-600">
        Review now
      </button>
    </div>
  );
}
