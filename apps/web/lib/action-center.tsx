"use client";

import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { AlertActionVerb, AlertDTO } from "@wealthos/types";
import { api, ApiError } from "@/lib/api-client";
import { emitFinancialChange, FinancialChange, useFinancialChange } from "@/lib/financial-events";

// One shared store for the Action Center: the bell, the top banner, the mobile tab bar and the
// dashboard all read the same notifications, so pressing "Paid" in one place updates them all.
//
// "To confirm" = notifications that wait for the user (human in the loop): SIP instalments,
// premiums, recurring income/expenses in Ask-me mode, money expected back, goal plans.
// "Updates"   = reminders, "added automatically — looks right?" notices and ordinary alerts.

const CONFIRM_KINDS = new Set(["SIP_INSTALMENT", "PREMIUM", "RECURRING", "RECEIVABLE", "GOAL_PLAN", "EMI"]);
export const needsConfirmation = (a: AlertDTO) => !!a.actionKind && CONFIRM_KINDS.has(a.actionKind);

const KIND_TO_CHANGE: Record<string, FinancialChange> = {
  SIP_INSTALMENT: "investment",
  UNDO_SIP: "investment",
  PREMIUM: "expense",
  UNDO_PREMIUM: "expense",
  RECURRING: "expense",
  RECEIVABLE: "receivable",
  GOAL_PLAN: "goal",
  UNDO_GOAL: "goal",
};

interface ActionCenterValue {
  alerts: AlertDTO[];
  toConfirm: AlertDTO[];
  updates: AlertDTO[];
  unread: number;
  loading: boolean;
  error: string | null;
  open: boolean;
  setOpen: (open: boolean) => void;
  refresh: (force?: boolean) => Promise<void>;
  act: (alert: AlertDTO, action: AlertActionVerb, extra?: { amount?: number; expenseId?: string; date?: string }) => Promise<string | null>;
  dismiss: (id: string) => Promise<void>;
  snooze: (id: string, days: number) => Promise<void>;
  markRead: (id: string) => Promise<void>;
  markAllRead: () => Promise<void>;
}

const Ctx = createContext<ActionCenterValue | null>(null);

export function ActionCenterProvider({ children }: { children: ReactNode }) {
  const [alerts, setAlerts] = useState<AlertDTO[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const busy = useRef(false);

  const refresh = useCallback(async (force = false) => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    setError(null);
    try {
      setAlerts(force ? await api.alerts.list() : await api.alerts.refresh());
    } catch {
      try {
        setAlerts(await api.alerts.list());
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Could not load notifications.");
      }
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    // Re-check every 10 minutes while the app is open, and when the tab becomes visible again.
    const timer = window.setInterval(() => void refresh(), 10 * 60 * 1000);
    const onVisible = () => document.visibilityState === "visible" && void refresh();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  // Something changed elsewhere in the app (an expense saved, a SIP recorded): re-read the list.
  useFinancialChange(() => {
    void refresh(true);
  });

  const act = useCallback<ActionCenterValue["act"]>(async (alert, action, extra = {}) => {
    try {
      await api.alerts.act(alert.id, action, extra);
      setAlerts((prev) => prev.filter((a) => a.id !== alert.id));
      const change = alert.actionKind ? KIND_TO_CHANGE[alert.actionKind] : undefined;
      if (change) emitFinancialChange(change);
      return null;
    } catch (err) {
      return err instanceof ApiError ? err.message : "That did not work. Please try again.";
    }
  }, []);

  const dismiss = useCallback(async (id: string) => {
    setAlerts((prev) => prev.filter((a) => a.id !== id));
    await api.alerts.dismiss(id).catch(() => undefined);
  }, []);

  const snooze = useCallback(async (id: string, days: number) => {
    setAlerts((prev) => prev.filter((a) => a.id !== id));
    await api.alerts.snooze(id, days).catch(() => undefined);
  }, []);

  const markRead = useCallback(async (id: string) => {
    setAlerts((prev) => prev.map((a) => (a.id === id ? { ...a, isRead: true } : a)));
    await api.alerts.markRead(id).catch(() => undefined);
  }, []);

  const markAllRead = useCallback(async () => {
    setAlerts((prev) => prev.map((a) => ({ ...a, isRead: true })));
    await api.alerts.readAll().catch(() => undefined);
  }, []);

  const value = useMemo<ActionCenterValue>(() => {
    const toConfirm = alerts.filter(needsConfirmation);
    const updates = alerts.filter((a) => !needsConfirmation(a));
    return {
      alerts,
      toConfirm,
      updates,
      unread: toConfirm.length + updates.filter((a) => !a.isRead).length,
      loading,
      error,
      open,
      setOpen,
      refresh,
      act,
      dismiss,
      snooze,
      markRead,
      markAllRead,
    };
  }, [alerts, loading, error, open, refresh, act, dismiss, snooze, markRead, markAllRead]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useActionCenter(): ActionCenterValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useActionCenter must be used inside <ActionCenterProvider>");
  return v;
}

/** Same as useActionCenter, but returns null outside the provider (for components also rendered in tests). */
export function useOptionalActionCenter(): ActionCenterValue | null {
  return useContext(Ctx);
}
