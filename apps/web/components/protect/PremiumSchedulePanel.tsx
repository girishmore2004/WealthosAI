"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import type { CategoryDTO, InsurancePolicyDTO, PremiumPeriodDTO, PremiumScheduleDTO, ScheduleMode } from "@wealthos/types";
import { api, ApiError } from "@/lib/api-client";
import { emitFinancialChange } from "@/lib/financial-events";
import { formatINR } from "@/lib/format";
import { formatDay } from "@/lib/dates";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { ScheduleModeBadge, ScheduleModeSwitch } from "@/components/schedules/ScheduleModeSwitch";

// INSURANCE PREMIUM SCHEDULE (Protect). Each policy gets its own schedule — start dates, due day,
// amount and Auto / Ask me — and its premiums land in Expenses as ordinary expenses on the due date.
// Old manual premium expenses are LINKED to the policy (labels only; amount, date and category stay
// exactly as they are), so no total changes and nothing is counted twice.

const FREQS = [
  { value: "MONTHLY", label: "Monthly" },
  { value: "QUARTERLY", label: "Quarterly" },
  { value: "YEARLY", label: "Yearly" },
  { value: "WEEKLY", label: "Weekly" },
  { value: "ONE_TIME", label: "One-time (single premium)" },
];
const METHODS = ["UPI", "CARD", "BANK_TRANSFER", "CASH", "WALLET", "OTHER"];

const STATE: Record<PremiumPeriodDTO["state"], { label: string; cls: string }> = {
  POSTED: { label: "Paid", cls: "badge-success" },
  LINKED: { label: "Linked", cls: "badge-success" },
  SKIPPED: { label: "Skipped", cls: "badge-info" },
  NOT_TRACKED: { label: "Not tracked", cls: "badge-info" },
  PENDING: { label: "Waiting for you", cls: "badge-warning" },
  DUE: { label: "Due", cls: "badge-warning" },
  UPCOMING: { label: "Upcoming", cls: "badge-info" },
  BEFORE_TRACKING: { label: "Before schedule", cls: "badge-info" },
};

const errText = (e: unknown, f: string) => (e instanceof ApiError ? e.message : f);
const isoDay = (s: string | null | undefined) => (s ? s.slice(0, 10) : "");

/** Compact row under each policy: mode, next premium, paid this year, and the Manage button. */
export function PremiumScheduleRow({ policy, onChanged, autoOpen }: { policy: InsurancePolicyDTO; onChanged: () => void; autoOpen?: boolean }) {
  const [schedule, setSchedule] = useState<PremiumScheduleDTO | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    api.insurance
      .premiumSchedule(policy.id)
      .then(setSchedule)
      .catch(() => setSchedule(null));
  }, [policy.id]);

  useEffect(() => {
    load();
  }, [load, policy.premiumAmount, policy.premiumFrequency]);

  useEffect(() => {
    if (autoOpen) setOpen(true);
  }, [autoOpen]);

  const configured = !!schedule && schedule.mode !== "OFF";
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-muted/70 px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-ink-soft">
        <span className="font-medium text-ink">Premium</span>
        <span className="money">{formatINR(policy.premiumAmount)}</span>
        <span>· {policy.premiumFrequency.toLowerCase()}</span>
        {configured && schedule ? (
          <>
            <ScheduleModeBadge mode={schedule.mode} />
            {schedule.nextDueDate && (
              <span>
                · next {formatDay(schedule.nextDueDate)}
                {schedule.nextAmount ? ` (${formatINR(schedule.nextAmount)})` : ""}
              </span>
            )}
            <span>· paid this year {formatINR(schedule.paidThisYear)}</span>
          </>
        ) : (
          <span className="text-ink-faint">· no schedule yet</span>
        )}
      </div>
      <button type="button" onClick={() => setOpen(true)} className="rounded-md border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-muted">
        {configured ? "Manage premiums" : "Set up premium schedule"}
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={`${policy.provider} — premium schedule`} size="lg">
        <PremiumScheduleEditor
          policy={policy}
          schedule={schedule}
          onSaved={() => {
            load();
            onChanged();
            emitFinancialChange("expense");
          }}
        />
      </Modal>
    </div>
  );
}

function PremiumScheduleEditor({ policy, schedule, onSaved }: { policy: InsurancePolicyDTO; schedule: PremiumScheduleDTO | null; onSaved: () => void }) {
  const [categories, setCategories] = useState<CategoryDTO[]>([]);
  const [mode, setMode] = useState<ScheduleMode>(schedule && schedule.mode !== "OFF" ? schedule.mode : "ASK");
  const [frequency, setFrequency] = useState<string>(schedule?.frequency ?? policy.premiumFrequency);
  const [amount, setAmount] = useState<string>(schedule?.amount ?? policy.premiumAmount);
  const [policyStart, setPolicyStart] = useState(isoDay(schedule?.policyStartDate));
  const [firstDue, setFirstDue] = useState(isoDay(schedule?.premiumStartDate) || isoDay(policy.renewalDate));
  const [dueDay, setDueDay] = useState(schedule?.premiumDueDay ? String(schedule.premiumDueDay) : "");
  const [lastDue, setLastDue] = useState(isoDay(schedule?.policyEndDate));
  const [categoryId, setCategoryId] = useState<string>(schedule?.categoryId ?? "");
  const [method, setMethod] = useState<string>(schedule?.paymentMethod ?? "");
  const [roll, setRoll] = useState(schedule?.autoRollRenewal ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<PremiumScheduleDTO["recurringConflicts"]>(schedule?.recurringConflicts ?? []);
  const [periods, setPeriods] = useState<PremiumPeriodDTO[] | null>(null);
  const configured = !!schedule && schedule.mode !== "OFF";

  useEffect(() => {
    api.expenses
      .categories()
      .then((c) => {
        const usable = c.filter((x) => x.type !== "SAVINGS");
        setCategories(usable);
        if (!schedule?.categoryId) setCategoryId(usable.find((x) => /insurance/i.test(x.name))?.id ?? "");
      })
      .catch(() => setCategories([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadPeriods = useCallback(() => {
    api.insurance
      .premiumPeriods(policy.id)
      .then(setPeriods)
      .catch(() => setPeriods([]));
  }, [policy.id]);

  useEffect(() => {
    if (configured) loadPeriods();
  }, [configured, loadPeriods]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await api.insurance.setPremiumSchedule(policy.id, {
        mode,
        frequency,
        amount: Number(amount),
        premiumStartDate: firstDue,
        premiumDueDay: dueDay ? Number(dueDay) : null,
        policyStartDate: policyStart || null,
        policyEndDate: lastDue || null,
        categoryId: categoryId || null,
        paymentMethod: method || null,
        autoRollRenewal: roll,
      });
      setNotice(
        mode === "AUTO"
          ? "Saved. Premiums from today on will be added to Expenses automatically on their due date."
          : mode === "ASK"
            ? "Saved. On each due date you'll get a notification to confirm the premium."
            : "Schedule turned off. Nothing will be added automatically.",
      );
      onSaved();
      loadPeriods();
    } catch (err) {
      setError(errText(err, "Could not save the schedule."));
      if (err instanceof ApiError && err.statusCode === 409) {
        const fresh = await api.insurance.premiumSchedule(policy.id).catch(() => null);
        if (fresh) setConflicts(fresh.recurringConflicts);
      }
    } finally {
      setSaving(false);
    }
  };

  const stopRepeat = async (expenseId: string) => {
    try {
      await api.expenses.deactivateRecurrence(expenseId);
      setConflicts((c) => c.filter((x) => x.expenseId !== expenseId));
      setNotice("That expense will no longer repeat in Expenses. The entries already there are kept.");
      emitFinancialChange("expense");
    } catch (err) {
      setError(errText(err, "Could not stop the repeat."));
    }
  };

  const decide = async (p: PremiumPeriodDTO, action: "PAID" | "ADD" | "LINK" | "UNLINK" | "SKIP" | "NOT_TRACKED" | "REOPEN", expenseId?: string) => {
    setError(null);
    try {
      await api.insurance.resolvePremiumPeriod(policy.id, p.periodKey, { action, ...(expenseId ? { expenseId } : {}) });
      loadPeriods();
      onSaved();
    } catch (err) {
      setError(errText(err, "Could not update that premium."));
    }
  };

  return (
    <div className="space-y-6">
      <form onSubmit={save} className="space-y-5">
        <section className="grid gap-3 sm:grid-cols-2">
          <Field label="Insurance start date" hint="When the cover began (optional)">
            <input type="date" className="input" value={policyStart} onChange={(e) => setPolicyStart(e.target.value)} />
          </Field>
          <Field label="First premium due date" hint="Sets the month and day of every premium">
            <input type="date" required className="input" value={firstDue} onChange={(e) => setFirstDue(e.target.value)} />
          </Field>
          <Field label="Premium amount (₹)" hint="A change applies from today; past premiums keep theirs">
            <input type="number" min="1" step="0.01" required className="input" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Field label="How often">
            <select className="input" value={frequency} onChange={(e) => setFrequency(e.target.value)}>
              {FREQS.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Due day of month" hint="Optional — 31 becomes the last day in short months">
            <input type="number" min="1" max="31" className="input" value={dueDay} onChange={(e) => setDueDay(e.target.value)} placeholder="Same as first due date" />
          </Field>
          <Field label="Last premium date" hint="End of the premium-paying term (optional)">
            <input type="date" className="input" value={lastDue} onChange={(e) => setLastDue(e.target.value)} />
          </Field>
          <Field label="Expense category" hint="Pre-filled with your insurance category">
            <select className="input" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">Insurance Premium (default)</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Paid by">
            <select className="input" value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="">UPI (default)</option>
              {METHODS.map((m) => (
                <option key={m} value={m}>
                  {m.replace("_", " ").toLowerCase()}
                </option>
              ))}
            </select>
          </Field>
        </section>

        <section className="space-y-3 rounded-lg border border-line p-3">
          <ScheduleModeSwitch value={mode} onChange={setMode} showHint />
          <label className="flex items-start gap-2 text-xs text-ink-soft">
            <input type="checkbox" checked={roll} onChange={(e) => setRoll(e.target.checked)} className="mt-0.5" />
            Move the renewal date forward one year once that year&apos;s premium is recorded
          </label>
          <p className="text-xs text-ink-faint">Only premiums due from today are handled automatically. Earlier ones are matched with what you already entered below — nothing is copied.</p>
        </section>

        {conflicts.length > 0 && (
          <div className="rounded-lg border border-warn/40 bg-warn/10 p-3 text-xs text-ink">
            <p className="font-medium">This premium also repeats inside Expenses</p>
            <p className="mt-0.5 text-ink-soft">Stop that repeat so the premium is not counted twice. Your existing expense entries stay.</p>
            <ul className="mt-2 space-y-1.5">
              {conflicts.map((c) => (
                <li key={c.expenseId} className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {c.merchant ?? c.categoryName ?? "Expense"} · {formatINR(c.amount)} · {(c.recurrence ?? "").toLowerCase()}
                  </span>
                  <button type="button" onClick={() => void stopRepeat(c.expenseId)} className="rounded-md border border-line bg-surface px-2.5 py-1 font-medium hover:bg-surface-muted">
                    Stop repeating
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-loss">
            {error}
          </p>
        )}
        {notice && <p className="text-sm text-gain">{notice}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={saving}>
            {saving ? "Saving…" : configured ? "Save changes" : "Start schedule"}
          </Button>
          {configured && (
            <Button type="button" variant="ghost" onClick={() => setMode("OFF")}>
              Turn off
            </Button>
          )}
        </div>
      </form>

      {configured && (
        <section>
          <div className="mb-2">
            <p className="stat-label">Premium history</p>
            <p className="text-xs text-ink-faint">Link earlier premiums you already added in Expenses. Linking only labels the expense — its amount and date stay the same.</p>
          </div>
          {!periods ? (
            <p className="text-sm text-ink-faint">Loading…</p>
          ) : periods.length === 0 ? (
            <p className="text-sm text-ink-faint">No premiums have fallen due yet.</p>
          ) : (
            <ul className="divide-y divide-line rounded-lg border border-line">
              {periods.map((p) => (
                <li key={p.periodKey} className="flex flex-col gap-2 px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-ink">{formatDay(p.dueDate)}</span>
                      <span className={`badge ${STATE[p.state].cls}`}>{STATE[p.state].label}</span>
                      <span className="money text-ink-soft">{formatINR(p.expense?.amount ?? p.amount)}</span>
                    </div>
                    {p.expense && (
                      <p className="text-xs text-ink-faint">
                        In Expenses on {formatDay(p.expense.spentAt)}
                        {p.expense.categoryName ? ` · ${p.expense.categoryName}` : ""}
                      </p>
                    )}
                    {!p.expense && p.candidates.length > 0 && <p className="text-xs text-ink-faint">Found {p.candidates.length} matching expense{p.candidates.length > 1 ? "s" : ""} you entered</p>}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {!p.expense &&
                      p.candidates.slice(0, 2).map((c) => (
                        <button key={c.id} type="button" onClick={() => void decide(p, "LINK", c.id)} className="rounded-md bg-marigold-500 px-2.5 py-1 text-xs font-medium text-onaccent hover:bg-marigold-600">
                          Link {formatINR(c.amount)} · {formatDay(c.spentAt)}
                        </button>
                      ))}
                    {(p.state === "DUE" || p.state === "PENDING" || p.state === "UPCOMING") && (
                      <button type="button" onClick={() => void decide(p, "PAID")} className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-surface-muted">
                        {p.state === "UPCOMING" ? "Pay early" : "Paid"}
                      </button>
                    )}
                    {p.state === "BEFORE_TRACKING" && (
                      <>
                        <button type="button" onClick={() => void decide(p, "ADD")} className="rounded-md border border-line px-2.5 py-1 text-xs hover:bg-surface-muted">
                          Add it now
                        </button>
                        <button type="button" onClick={() => void decide(p, "NOT_TRACKED")} className="rounded-md px-2.5 py-1 text-xs text-ink-faint hover:bg-surface-muted">
                          Not tracked
                        </button>
                      </>
                    )}
                    {(p.state === "DUE" || p.state === "PENDING") && (
                      <button type="button" onClick={() => void decide(p, "SKIP")} className="rounded-md px-2.5 py-1 text-xs text-ink-faint hover:bg-surface-muted">
                        Skip
                      </button>
                    )}
                    {p.state === "LINKED" && (
                      <button type="button" onClick={() => void decide(p, "UNLINK")} className="rounded-md px-2.5 py-1 text-xs text-ink-faint hover:bg-surface-muted">
                        Unlink
                      </button>
                    )}
                    {(p.state === "SKIPPED" || p.state === "NOT_TRACKED") && (
                      <button type="button" onClick={() => void decide(p, "REOPEN")} className="rounded-md px-2.5 py-1 text-xs text-ink-faint hover:bg-surface-muted">
                        Reopen
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-ink-soft">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-ink-faint">{hint}</span>}
    </label>
  );
}
