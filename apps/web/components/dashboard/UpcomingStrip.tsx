"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { UpcomingItemDTO } from "@wealthos/types";
import { api } from "@/lib/api-client";
import { useFinancialVersion } from "@/lib/financial-events";
import { formatINR } from "@/lib/format";
import { formatDay } from "@/lib/dates";
import { ScheduleModeBadge } from "@/components/schedules/ScheduleModeSwitch";

const KIND_LABEL: Record<UpcomingItemDTO["kind"], string> = {
  PREMIUM: "Premium",
  SIP: "SIP",
  INCOME: "Income",
  EXPENSE: "Bill",
  RECEIVABLE: "Money back",
  GOAL: "Goal",
};

/** Everything scheduled in the next 14 days, with how each one will be handled (Auto / Ask me). */
export function UpcomingStrip() {
  const [items, setItems] = useState<UpcomingItemDTO[] | null>(null);
  const version = useFinancialVersion();

  useEffect(() => {
    api.schedules
      .overview()
      .then((o) => setItems(o.upcoming))
      .catch(() => setItems([]));
  }, [version]);

  if (!items) return null;
  return (
    <section aria-label="Coming up" className="panel p-4 sm:p-5">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div>
          <p className="stat-label">Next 14 days</p>
          <h2 className="font-display text-lg text-ink">Coming up</h2>
        </div>
        <Link href="/settings#schedules" className="text-xs font-medium text-marigold-600 hover:underline">
          Auto or Ask me?
        </Link>
      </div>
      {items.length === 0 ? (
        <p className="text-sm text-ink-faint">Nothing scheduled in the next two weeks. Set up SIPs, premiums or recurring bills and they will show here.</p>
      ) : (
        <ul className="-mx-1 flex snap-x gap-3 overflow-x-auto px-1 pb-1">
          {items.map((i) => (
            <li key={`${i.kind}-${i.id}-${i.date}`} className="min-w-[13rem] snap-start">
              <Link href={i.link} className="panel-hover block h-full rounded-lg border border-line bg-surface-muted/60 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] uppercase tracking-wide text-ink-faint">{KIND_LABEL[i.kind] ?? i.kind}</span>
                  <ScheduleModeBadge mode={i.mode} />
                </div>
                <p className="mt-1 truncate text-sm font-medium text-ink">{i.name}</p>
                <div className="mt-1 flex items-baseline justify-between gap-2">
                  <span className="money text-sm text-ink">{i.amount ? formatINR(i.amount) : "—"}</span>
                  <span className="text-xs text-ink-faint">{formatDay(i.date)}</span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
