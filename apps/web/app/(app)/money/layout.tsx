"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

// Money sections in four groups instead of one 14-tab strip that scrolled sideways on phones.
// Every URL is unchanged; only the navigation around them is new.
const GROUPS = [
  {
    label: "Cash flow",
    tabs: [
      { label: "Income", href: "/money/income" },
      { label: "Expenses", href: "/money/expenses" },
      { label: "Subscriptions", href: "/money/subscriptions" },
      { label: "Receivables", href: "/money/receivables" },
    ],
  },
  {
    label: "Wealth",
    tabs: [
      { label: "Investments", href: "/money/investments" },
      { label: "Goals", href: "/money/goals" },
      { label: "Emergency fund", href: "/money/emergency-fund" },
      { label: "Property", href: "/money/property" },
      { label: "Business", href: "/money/business" },
    ],
  },
  {
    label: "Debt & tax",
    tabs: [
      { label: "Loans", href: "/money/loans" },
      { label: "Tax", href: "/money/tax" },
    ],
  },
  {
    label: "Plan",
    tabs: [
      { label: "Retirement", href: "/money/retirement" },
      { label: "What-If", href: "/money/simulator" },
      { label: "Documents", href: "/money/documents" },
      { label: "Household", href: "/money/household" },
    ],
  },
];

export default function MoneyLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const activeGroup = GROUPS.find((g) => g.tabs.some((t) => pathname?.startsWith(t.href))) ?? GROUPS[0];

  return (
    <div>
      <nav aria-label="Money sections" className="mb-8 space-y-3">
        <div className="segmented w-full overflow-x-auto sm:w-auto" role="group" aria-label="Money groups">
          {GROUPS.map((g) => {
            const active = g === activeGroup;
            return (
              <Link
                key={g.label}
                href={g.tabs[0].href}
                aria-current={active ? "true" : undefined}
                className={`flex-1 whitespace-nowrap rounded-full px-3.5 py-1.5 text-center text-sm transition-colors sm:flex-none ${
                  active ? "bg-surface font-semibold text-ink shadow-card" : "text-ink-faint hover:text-ink"
                }`}
              >
                {g.label}
              </Link>
            );
          })}
        </div>
        <div className="flex gap-1 overflow-x-auto border-b border-line pb-px" role="navigation" aria-label={`${activeGroup.label} sections`}>
          {activeGroup.tabs.map((tab) => {
            const active = pathname === tab.href;
            return (
              <Link
                key={tab.href}
                href={tab.href}
                aria-current={active ? "page" : undefined}
                className={`shrink-0 whitespace-nowrap rounded-t-md px-3 py-2.5 text-sm transition-colors ${
                  active ? "border-b-2 border-marigold-500 font-medium text-ink" : "border-b-2 border-transparent text-ink-faint hover:bg-surface-muted hover:text-ink"
                }`}
              >
                {tab.label}
              </Link>
            );
          })}
        </div>
      </nav>
      {children}
    </div>
  );
}
