import type { ReactNode } from "react";

type Item = { title: string; description: string; icon: ReactNode };

const Icon = ({ children }: { children: ReactNode }) => (
  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-marigold-500/10 text-marigold-600">
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  </span>
);

const moneyModules: Item[] = [
  { title: "Expenses & income", description: "Quick add, recurring bills and salary, your own categories, budgets and subscription detection.", icon: <path d="M3 7h18M3 12h18M3 17h10" /> },
  { title: "Investments & SIPs", description: "Every holding with its full ledger, SIP instalments, real returns (XIRR), allocation and a rebalancer.", icon: <path d="M4 19l5-6 4 3 7-9" /> },
  { title: "Insurance (Protect)", description: "Policies, nominees and cover gaps — plus a premium schedule that adds each premium to Expenses on its date.", icon: <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z" /> },
  { title: "Goals & emergency fund", description: "Add, use or move money between goals, monthly plans, and how many months of essentials you have covered.", icon: <><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3" /></> },
  { title: "Money you lent", description: "Who owes you what, partial returns and reminders on the day the money is due back.", icon: <path d="M7 10h10M7 14h6M5 4h14v16H5z" /> },
  { title: "Loans & EMIs", description: "Amortization, “mark EMI paid”, prepayment impact and snowball / avalanche payoff order.", icon: <path d="M3 21h18M5 21V10l7-5 7 5v11" /> },
  { title: "Tax & retirement", description: "Old vs new regime for the current financial year, deductions, and a retirement corpus plan.", icon: <path d="M9 14l6-6M9 8h.01M15 14h.01M5 3h14v18H5z" /> },
  { title: "Property, business & documents", description: "Property and business kept separate from personal money, and a secure document vault.", icon: <path d="M4 7h16v13H4zM9 7V4h6v3" /> },
];

const everyday: Item[] = [
  { title: "Dashboard", description: "Net worth, cash flow, a health score and everything due in the next 14 days.", icon: <path d="M4 13h6V4H4zM14 20h6v-9h-6zM4 20h6v-3H4zM14 7h6V4h-6z" /> },
  { title: "Action Center", description: "One place for everything that needs you: confirm, skip, snooze or undo in a tap.", icon: <path d="M9 11l3 3 8-8M20 12v7a2 2 0 01-2 2H6a2 2 0 01-2-2V5a2 2 0 012-2h9" /> },
  { title: "Smart alerts", description: "Renewals, EMIs, budgets and unusual spending — rules you can read, never a black box.", icon: <path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9" /> },
  { title: "Reports & what-if", description: "Monthly and yearly reports with CSV export, and a simulator for SIP, prepayment and retirement changes.", icon: <path d="M3 3v18h18M7 15l4-4 3 3 5-6" /> },
];

function Grid({ items, cols = "lg:grid-cols-4" }: { items: Item[]; cols?: string }) {
  return (
    <div className={`grid gap-4 sm:grid-cols-2 ${cols}`}>
      {items.map((item) => (
        <div key={item.title} className="group h-full rounded-2xl border border-line bg-surface p-5 shadow-card transition-all duration-200 hover:-translate-y-0.5 hover:shadow-card-hover">
          <Icon>{item.icon}</Icon>
          <h3 className="mt-4 font-display text-base text-ink">{item.title}</h3>
          <p className="mt-1.5 text-sm leading-relaxed text-ink-soft">{item.description}</p>
        </div>
      ))}
    </div>
  );
}

export function ModulesSection() {
  return (
    <section id="modules" className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-20">
      <div className="mb-10 max-w-2xl">
        <p className="text-xs font-medium uppercase tracking-wide text-marigold-600">Everything in one place</p>
        <h2 className="mt-2 font-display text-3xl text-ink sm:text-4xl">Every part of your money, connected</h2>
        <p className="mt-3 text-sm leading-relaxed text-ink-soft sm:text-base">
          No more spreadsheets across five apps. Each section feeds the same dashboard, reports, alerts and Action Center.
        </p>
      </div>
      <Grid items={moneyModules} />
      <div className="mb-6 mt-14">
        <p className="text-xs font-medium uppercase tracking-wide text-marigold-600">Every day</p>
        <h3 className="mt-2 font-display text-2xl text-ink">See where you stand — and what needs you today</h3>
      </div>
      <Grid items={everyday} />
    </section>
  );
}

// The "human in the loop or automatic" idea, which runs across SIPs, premiums, bills, income and goals.
export function AutoOrAskSection() {
  const rows = [
    ["SIP instalments", "Recorded as invested on the due date", "“Bluechip SIP ₹5,000 — paid?”"],
    ["Insurance premiums", "Added to Expenses on the due date", "“Premium ₹18,500 due — paid?”"],
    ["Salary & recurring income", "Added to Income on its day", "“Salary ₹85,000 — received?”"],
    ["Rent, bills & subscriptions", "Added to Expenses on its day", "“Rent ₹28,000 — paid?”"],
    ["Goal & emergency-fund plans", "Planned amount set aside monthly", "“Add ₹10,000 to Emergency fund?”"],
    ["EMIs & money lent", "—", "“EMI paid?” · “Rahul returned ₹5,000?”"],
  ];
  return (
    <section id="auto-or-ask" className="border-y border-line bg-surface py-16 sm:py-20">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div className="grid gap-10 lg:grid-cols-[0.9fr_1.1fr] lg:items-center">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-marigold-600">Auto or Ask me</p>
            <h2 className="mt-2 font-display text-3xl text-ink sm:text-4xl">You decide what happens on every due date</h2>
            <p className="mt-3 text-sm leading-relaxed text-ink-soft sm:text-base">
              Choose per payment. <strong className="text-ink">Auto</strong> records it for you and tells you after — with Undo.{" "}
              <strong className="text-ink">Ask me</strong> puts it in the Action Center with Paid, Other amount, Skip and Later buttons, so you never dig
              through a section to mark something done.
            </p>
            <ul className="mt-5 space-y-2 text-sm text-ink-soft">
              <li>✓ Auto never fills in the past — it starts from the day you switch it on</li>
              <li>✓ Old entries you typed by hand are linked, never copied</li>
              <li>✓ One-tap Undo on anything recorded automatically</li>
            </ul>
          </div>
          <div className="overflow-hidden rounded-2xl border border-line bg-paper shadow-card">
            <div className="grid grid-cols-[1.1fr_1fr_1.2fr] gap-px bg-line text-xs sm:text-sm">
              <div className="bg-surface-muted px-3 py-2.5 font-medium text-ink">What repeats</div>
              <div className="bg-surface-muted px-3 py-2.5 font-medium text-gain">Auto</div>
              <div className="bg-surface-muted px-3 py-2.5 font-medium text-marigold-600">Ask me</div>
              {rows.map(([what, auto, ask]) => (
                <div key={what} className="contents">
                  <div className="bg-surface px-3 py-2.5 text-ink">{what}</div>
                  <div className="bg-surface px-3 py-2.5 text-ink-soft">{auto}</div>
                  <div className="bg-surface px-3 py-2.5 text-ink-soft">{ask}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
