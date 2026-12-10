import Link from "next/link";
import type { DashboardSummaryDTO, FinancialHealthScoreDTO } from "@wealthos/types";
import { CHART } from "@/lib/chart-theme";
import { formatINR } from "@/lib/format";

// FINANCIAL HEALTH, explained for everyone. The score and its sub-scores come from the server
// unchanged (dashboard.service computeHealthScore); this card only translates them into plain
// words: what each check measures, your real value, the goal, a progress bar, and how many of the
// 100 points each check contributes. The weights below mirror the server's rubric for display.
const BASE_WEIGHTS = { savings: 0.35, debt: 0.25, emergency: 0.25, budget: 0.15 };

type Band = FinancialHealthScoreDTO["band"];
const BAND: Record<Band, { label: string; headline: string; color: string; ring: string }> = {
  AT_RISK: { label: "At risk", headline: "At risk — let's fix a few things", color: "text-loss", ring: CHART.loss },
  NEEDS_ATTENTION: { label: "Needs care", headline: "Needs care — a few things to improve", color: "text-warn", ring: CHART.warn },
  STABLE: { label: "Stable", headline: "Stable — you're doing well", color: "text-ink", ring: CHART.primary },
  STRONG: { label: "Strong", headline: "Strong — excellent shape", color: "text-gain", ring: CHART.gain },
};

type Status = "great" | "ok" | "work";
const STATUS: Record<Status, { label: string; chip: string; bar: string; border: string }> = {
  great: { label: "Great", chip: "bg-gain/10 text-gain", bar: "bg-gain", border: "border-line" },
  ok: { label: "Okay", chip: "bg-marigold-500/10 text-marigold-600", bar: "bg-marigold-500", border: "border-line" },
  work: { label: "Needs work", chip: "bg-warn/15 text-warn", bar: "bg-warn", border: "border-warn/60 border-2" },
};
const statusOf = (subScore: number): Status => (subScore >= 80 ? "great" : subScore >= 50 ? "ok" : "work");

const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp = (n: number, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, n));

function Check({
  icon,
  title,
  status,
  line,
  goal,
  children,
  note,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  status: Status;
  line: React.ReactNode;
  goal: string;
  children: React.ReactNode;
  note: string;
  action?: React.ReactNode;
}) {
  const s = STATUS[status];
  return (
    <div className={`flex h-full flex-col rounded-xl border ${s.border} bg-surface p-4`}>
      <div className="flex items-start justify-between gap-2">
        <p className="flex items-center gap-2 text-sm font-medium text-ink">
          <span className="text-ink-faint" aria-hidden="true">
            {icon}
          </span>
          {title}
        </p>
        <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium ${s.chip}`}>{s.label}</span>
      </div>
      <p className="mt-2 text-sm text-ink">
        {line} <span className="text-ink-faint">· goal: {goal}</span>
      </p>
      <div className="mt-2.5">{children}</div>
      <p className="mt-2 text-xs leading-relaxed text-ink-soft">{note}</p>
      {action && <div className="mt-auto pt-3">{action}</div>}
    </div>
  );
}

function Bar({ value, marker, color, label }: { value: number; marker?: number; color: string; label: string }) {
  return (
    <div className="relative h-2 rounded-full bg-surface-muted" role="progressbar" aria-label={label} aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={100}>
      <div className={`h-2 rounded-full ${color}`} style={{ width: `${clamp(value, value > 0 ? 2 : 0)}%` }} />
      {marker !== undefined && <div className="absolute -top-1 h-4 w-0.5 rounded bg-ink-soft" style={{ left: `${marker}%` }} aria-hidden="true" />}
    </div>
  );
}

const svg = (d: React.ReactNode) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {d}
  </svg>
);

export function HealthScoreCard({ score, summary }: { score: FinancialHealthScoreDTO; summary?: DashboardSummaryDTO }) {
  const band = BAND[score.band];
  const circumference = 2 * Math.PI * 42;
  const offset = circumference * (1 - score.score / 100);
  const b = score.breakdown;
  const budgetsOn = score.budgetAdherenceIsReal;

  // Real values behind each sub-score (inverse of the server's rubric).
  const savingsPct = summary ? summary.savingsRate : round1(b.savingsRate / 2.5);
  const savingsCapped = !summary && b.savingsRate >= 100;
  const emiPct = round1((100 - b.debtToIncome) / 2); // 0 → 100 points, 50 % → 0 points
  const emiCapped = b.debtToIncome <= 0;
  const months = round1((b.emergencyFundMonths / 100) * 6);
  const monthsCapped = b.emergencyFundMonths >= 100;
  const weeks = Math.round(months * 4.3);

  const w = budgetsOn
    ? BASE_WEIGHTS
    : {
        savings: BASE_WEIGHTS.savings / (1 - BASE_WEIGHTS.budget),
        debt: BASE_WEIGHTS.debt / (1 - BASE_WEIGHTS.budget),
        emergency: BASE_WEIGHTS.emergency / (1 - BASE_WEIGHTS.budget),
        budget: 0,
      };
  const parts = [
    { key: "savings", label: "Saving", got: (b.savingsRate * w.savings), max: 100 * w.savings, color: "bg-gain/40", text: "text-gain" },
    { key: "debt", label: "EMIs", got: (b.debtToIncome * w.debt), max: 100 * w.debt, color: "bg-marigold-500/40", text: "text-marigold-600" },
    { key: "emergency", label: "Emergency", got: (b.emergencyFundMonths * w.emergency), max: 100 * w.emergency, color: "bg-warn/50", text: "text-warn" },
    ...(budgetsOn ? [{ key: "budget", label: "Budgets", got: b.budgetAdherence * w.budget, max: 100 * w.budget, color: "bg-ink-faint/40", text: "text-ink-soft" }] : []),
  ];

  // Plain-language summary: what is good, what pulls the score down.
  const checks = [
    { name: "your savings", sub: b.savingsRate },
    { name: "your EMI load", sub: b.debtToIncome },
    { name: "your emergency cushion", sub: b.emergencyFundMonths },
    ...(budgetsOn ? [{ name: "staying within budgets", sub: b.budgetAdherence }] : []),
  ];
  const weak = checks.filter((c) => c.sub < 50).map((c) => c.name);
  const strong = checks.filter((c) => c.sub >= 80).map((c) => c.name);
  const sentence =
    weak.length === 0
      ? "Every check is in good shape. Keep it going."
      : `${strong.length ? `Good: ${strong.join(", ")}. ` : ""}What pulls your score down: ${weak.join(" and ")}.`;

  // What-if for the emergency cushion: points at 3 and 6 months, everything else unchanged.
  const withEmergency = (m: number) => Math.round(score.score - b.emergencyFundMonths * w.emergency + clamp((m / 6) * 100) * w.emergency);

  return (
    <section className="panel p-5 sm:p-6" aria-labelledby="health-heading">
      <div className="flex flex-col gap-5 md:flex-row md:items-center">
        <svg width="112" height="112" viewBox="0 0 96 96" className="mx-auto shrink-0 md:mx-0" role="img" aria-label={`Financial health score ${score.score} out of 100`}>
          <circle cx="48" cy="48" r="42" fill="none" stroke={CHART.grid} strokeWidth="8" />
          <circle
            cx="48"
            cy="48"
            r="42"
            fill="none"
            stroke={band.ring}
            strokeWidth="8"
            strokeDasharray={circumference}
            strokeDashoffset={offset}
            strokeLinecap="round"
            transform="rotate(-90 48 48)"
            style={{ transition: "stroke-dashoffset 400ms ease" }}
          />
          <text x="48" y="50" textAnchor="middle" className="money" fontSize="24" fill={CHART.ink}>
            {score.score}
          </text>
          <text x="48" y="64" textAnchor="middle" fontSize="8" fill={CHART.axis}>
            out of 100
          </text>
        </svg>
        <div className="min-w-0 flex-1">
          <p className="stat-label">Today&apos;s financial health</p>
          <h2 id="health-heading" className={`mt-0.5 font-display text-xl ${band.color}`}>
            {band.headline}
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-ink-soft">{sentence}</p>
          <div className="mt-3" aria-label={`Score bands: you are ${band.label}`}>
            <div className="flex h-2 overflow-hidden rounded-full">
              <div className="w-[40%] bg-loss/50" />
              <div className="w-[20%] bg-warn/50" />
              <div className="w-[20%] bg-marigold-500/50" />
              <div className="w-[20%] bg-gain/50" />
            </div>
            <div className="relative h-3">
              <div className="absolute -top-0.5 h-3 w-0.5 rounded bg-ink" style={{ left: `${clamp(score.score, 0, 99.5)}%` }} aria-hidden="true" />
            </div>
            <div className="grid grid-cols-[40%_20%_20%_20%] text-[11px] text-ink-faint">
              <span className={score.band === "AT_RISK" ? "font-medium text-ink" : ""}>At risk</span>
              <span className={score.band === "NEEDS_ATTENTION" ? "font-medium text-ink" : ""}>Needs care</span>
              <span className={score.band === "STABLE" ? "font-medium text-ink" : ""}>Stable</span>
              <span className={score.band === "STRONG" ? "font-medium text-ink" : ""}>Strong 80+</span>
            </div>
          </div>
        </div>
      </div>

      <p className="mt-6 text-xs font-medium uppercase tracking-wide text-ink-faint">The checks behind your score</p>
      <div className={`mt-2 grid gap-3 sm:grid-cols-2 ${budgetsOn ? "xl:grid-cols-4" : "lg:grid-cols-3"}`}>
        <Check
          icon={svg(<path d="M19 9a7 7 0 10-13.6 2.3L4 15h3l1 3h3l1-2h2l1 2h3l1-3a7 7 0 00-.9-6z" />)}
          title="How much of your income you save"
          status={statusOf(b.savingsRate)}
          line={
            <>
              You save <span className="money font-medium">{savingsCapped ? "40% or more" : `${savingsPct}%`}</span>
            </>
          }
          goal="40% or more"
          note={summary ? `This month: income ${formatINR(summary.monthlyIncome)} · spent ${formatINR(summary.monthlyExpenses)}.` : "Saving 40% of what you earn gives full marks."}
        >
          <Bar value={clamp(savingsPct)} marker={40} color={STATUS[statusOf(b.savingsRate)].bar} label="Savings rate" />
        </Check>

        <Check
          icon={svg(<path d="M3 21h18M5 21V10l7-5 7 5v11M9 21v-6h6v6" />)}
          title="How much goes to loan EMIs"
          status={statusOf(b.debtToIncome)}
          line={
            <>
              <span className="money font-medium">{emiCapped ? "50% or more" : `${emiPct}%`}</span> of your income goes to EMIs
            </>
          }
          goal="below 20%"
          note={emiPct === 0 ? "No loan payments are eating into your monthly income." : "The lower this is, the more of your income stays free each month."}
        >
          <Bar value={clamp(emiPct * 2)} marker={40} color={STATUS[statusOf(b.debtToIncome)].bar} label="EMIs as a share of income (bar full at 50%)" />
        </Check>

        <Check
          icon={svg(<path d="M12 3a9 9 0 019 9H3a9 9 0 019-9zM12 12v7a2 2 0 01-4 0" />)}
          title="Emergency cushion"
          status={statusOf(b.emergencyFundMonths)}
          line={
            <>
              Covers <span className="money font-medium">{monthsCapped ? "6 months or more" : `${months} month${months === 1 ? "" : "s"}`}</span> of expenses
            </>
          }
          goal="6 months"
          note={
            monthsCapped
              ? "If your income stopped, you could cover at least half a year of essentials."
              : `If your income stopped today, your savings would last about ${weeks <= 1 ? "a week" : weeks < 9 ? `${weeks} weeks` : `${months} months`}.`
          }
          action={
            !monthsCapped && (
              <Link href="/money/emergency-fund" className="inline-flex rounded-md border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-muted">
                Set a monthly emergency plan
              </Link>
            )
          }
        >
          <div className="grid grid-cols-6 gap-1" role="img" aria-label={`${months} of 6 months covered`}>
            {Array.from({ length: 6 }, (_, i) => {
              const fill = clamp((months - i) * 100, 0, 100);
              return (
                <div key={i} className="h-2.5 overflow-hidden rounded bg-surface-muted">
                  <div className={`h-full ${STATUS[statusOf(b.emergencyFundMonths)].bar}`} style={{ width: `${fill}%` }} />
                </div>
              );
            })}
          </div>
        </Check>

        {budgetsOn && (
          <Check
            icon={svg(<path d="M4 7h16M4 12h16M4 17h10" />)}
            title="Staying within your budgets"
            status={statusOf(b.budgetAdherence)}
            line={
              <>
                <span className="money font-medium">{b.budgetAdherence}%</span> on track
              </>
            }
            goal="100%"
            note="How closely this month's spending stays inside the budgets you set."
          >
            <Bar value={b.budgetAdherence} color={STATUS[statusOf(b.budgetAdherence)].bar} label="Budget adherence" />
          </Check>
        )}
      </div>

      <p className="mt-6 text-xs font-medium uppercase tracking-wide text-ink-faint">How your {score.score} is built (out of 100)</p>
      <div className="mt-2 flex h-7 overflow-hidden rounded-lg bg-surface-muted text-[11px]">
        {parts.map((p) => (
          <div key={p.key} className="flex" style={{ width: `${p.max}%` }} title={`${p.label}: ${Math.round(p.got)} of ${Math.round(p.max)} points`}>
            <div className={`flex items-center overflow-hidden whitespace-nowrap px-1.5 ${p.color} ${p.text}`} style={{ width: `${(p.got / p.max) * 100}%` }}>
              {p.got / p.max >= 0.5 && `${p.label} ${Math.round(p.got)}/${Math.round(p.max)}`}
            </div>
            {p.got / p.max < 0.5 && <div className="flex flex-1 items-center overflow-hidden whitespace-nowrap px-1.5 text-ink-faint">{`${p.label} ${Math.round(p.got)}/${Math.round(p.max)}`}</div>}
          </div>
        ))}
      </div>
      <p className="mt-2 text-xs text-ink-soft">
        {monthsCapped
          ? budgetsOn
            ? "Grey parts show points you can still earn."
            : "Set budgets in Expenses to add a fourth check to your score."
          : `Fill the grey part by building your emergency cushion: 3 months gets you to about ${withEmergency(3)}, 6 months to ${withEmergency(6)}.`}
      </p>
    </section>
  );
}
