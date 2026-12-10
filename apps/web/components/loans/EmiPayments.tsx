"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "@/lib/api-client";
import { formatINR } from "@/lib/format";
import { formatMonth } from "@/lib/dates";

type Payment = Awaited<ReturnType<typeof api.loans.payments>>[number];
const thisMonth = () => new Date().toISOString().slice(0, 7);

/** "Mark this month's EMI paid" + the recent EMI history, with undo for the latest one. */
export function EmiPayments({ loanId, emiAmount, onChanged }: { loanId: string; emiAmount: string; onChanged: () => void }) {
  const [rows, setRows] = useState<Payment[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api.loans
      .payments(loanId)
      .then(setRows)
      .catch(() => setRows([]));
  }, [loanId]);
  useEffect(() => load(), [load]);

  const paidThisMonth = rows?.some((r) => r.period === thisMonth());

  const pay = async () => {
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      const r = await api.loans.recordPayment(loanId, { period: thisMonth() });
      setMsg(r.created ? `EMI recorded. Outstanding now ${formatINR(r.outstandingAfter)}.` : "This month's EMI was already recorded.");
      load();
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not record the EMI.");
    } finally {
      setBusy(false);
    }
  };

  const undo = async (p: Payment) => {
    setError(null);
    try {
      await api.loans.undoPayment(loanId, p.id);
      setMsg("Undone — the outstanding balance is back to what it was.");
      load();
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not undo.");
    }
  };

  return (
    <div className="mt-2 rounded-lg bg-surface-muted/70 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ink-soft">
          {paidThisMonth ? "This month's EMI is recorded." : `This month's EMI ${formatINR(emiAmount)} is not recorded yet.`}
        </span>
        {!paidThisMonth && (
          <button type="button" disabled={busy} onClick={() => void pay()} className="rounded-md bg-marigold-500 px-3 py-1.5 font-medium text-onaccent hover:bg-marigold-600 disabled:opacity-50">
            Mark EMI paid
          </button>
        )}
      </div>
      {msg && <p className="mt-1 text-gain">{msg}</p>}
      {error && <p className="mt-1 text-loss">{error}</p>}
      {rows && rows.length > 0 && (
        <ul className="mt-2 space-y-1 text-ink-faint">
          {rows.slice(0, 3).map((r, i) => (
            <li key={r.id} className="flex flex-wrap items-center gap-2">
              <span>{formatMonth(r.period)}</span>
              <span className="money">{formatINR(r.amount)}</span>
              <span>
                (interest {formatINR(r.interestPortion)}, principal {formatINR(r.principalPortion)})
              </span>
              {i === 0 && (
                <button type="button" onClick={() => void undo(r)} className="text-ink-faint underline hover:text-ink">
                  Undo
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-1 text-[11px] text-ink-faint">Recording an EMI lowers the loan balance. It does not add an expense, so an EMI you already log in Expenses is not counted twice.</p>
    </div>
  );
}
