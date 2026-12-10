import Link from "next/link";

// A static, illustrative preview of the app (no real data): the dashboard numbers, one Action
// Center confirmation and the "coming up" strip — the three things people use every day.
function ProductPreview() {
  return (
    <div aria-hidden="true" className="relative mx-auto w-full max-w-md lg:max-w-none">
      <div className="absolute -inset-4 -z-10 rounded-[2rem] bg-marigold-500/10 blur-2xl" />
      <div className="rounded-2xl border border-line bg-surface p-4 shadow-popover sm:p-5">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-[11px] uppercase tracking-wide text-ink-faint">Net worth</p>
            <p className="money font-display text-2xl text-ink">₹48,62,300</p>
          </div>
          <span className="rounded-full bg-gain/10 px-2.5 py-1 text-xs font-medium text-gain">+2.4% this month</span>
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2 text-center">
          {[
            ["Income", "₹1,45,000"],
            ["Spent", "₹62,480"],
            ["Saved", "57%"],
          ].map(([k, v]) => (
            <div key={k} className="rounded-lg bg-surface-muted px-2 py-2">
              <p className="text-[10px] uppercase tracking-wide text-ink-faint">{k}</p>
              <p className="money text-sm font-medium text-ink">{v}</p>
            </div>
          ))}
        </div>
        <div className="mt-4 rounded-xl border border-marigold-500/30 bg-marigold-50 p-3">
          <p className="text-[11px] font-medium uppercase tracking-wide text-marigold-600">Action Center · needs your OK</p>
          <p className="mt-1 text-sm font-medium text-ink">Bluechip Fund SIP ₹5,000 — paid?</p>
          <p className="text-xs text-ink-faint">Due today · recorded only when you confirm</p>
          <div className="mt-2 flex gap-1.5">
            <span className="rounded-md bg-marigold-500 px-3 py-1 text-xs font-medium text-onaccent">Paid</span>
            <span className="rounded-md border border-line bg-surface px-2.5 py-1 text-xs text-ink-soft">Other amount</span>
            <span className="rounded-md border border-line bg-surface px-2.5 py-1 text-xs text-ink-soft">Skip</span>
          </div>
        </div>
        <div className="mt-4">
          <p className="text-[11px] uppercase tracking-wide text-ink-faint">Coming up</p>
          <ul className="mt-2 space-y-1.5 text-sm">
            {[
              ["Term insurance premium", "₹18,500", "15 Dec", "Auto"],
              ["Home rent", "₹28,000", "1 Jan", "Ask me"],
              ["Emergency fund plan", "₹10,000", "5 Jan", "Auto"],
            ].map(([name, amt, date, mode]) => (
              <li key={name} className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-surface-muted">
                <span className="truncate text-ink">{name}</span>
                <span className="flex shrink-0 items-center gap-2 text-xs text-ink-faint">
                  <span className="money text-ink">{amt}</span>
                  {date}
                  <span className={`rounded-full px-2 py-0.5 ${mode === "Auto" ? "bg-gain/10 text-gain" : "bg-marigold-500/10 text-marigold-600"}`}>{mode}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

export function Hero() {
  return (
    <section className="relative overflow-hidden">
      <div className="mx-auto grid max-w-6xl items-center gap-12 px-4 pb-16 pt-12 sm:px-6 sm:pt-20 lg:grid-cols-[1.05fr_1fr] lg:pb-24">
        <div className="text-center lg:text-left">
          <p className="mb-5 inline-flex items-center gap-2 rounded-full border border-line bg-surface px-3 py-1 text-xs text-ink-soft">
            <span className="h-1.5 w-1.5 rounded-full bg-gain" />
            India&apos;s personal wealth operating system
          </p>
          <h1 className="font-display text-4xl leading-[1.1] text-ink sm:text-5xl lg:text-[3.4rem]">
            All your money in one place — <span className="text-marigold-600">on autopilot, or with your OK.</span>
          </h1>
          <p className="mx-auto mt-5 max-w-xl text-base leading-relaxed text-ink-soft sm:text-lg lg:mx-0">
            Track spending, income, investments and SIPs, insurance, loans, goals, an emergency fund and money you have lent.
            Every repeating payment can be recorded for you automatically or wait for one tap — and one AI Agent explains it all
            from your own numbers.
          </p>
          <div className="mt-8 flex flex-col items-center gap-3 sm:flex-row sm:justify-center lg:justify-start">
            <Link
              href="/login"
              className="w-full rounded-lg bg-marigold-500 px-6 py-3 text-sm font-semibold text-onaccent shadow-card transition-all duration-150 hover:bg-marigold-600 hover:shadow-card-hover active:scale-[0.98] sm:w-auto"
            >
              Get started — it&apos;s free
            </Link>
            <a
              href="#how-it-works"
              className="w-full rounded-lg border border-line bg-surface px-6 py-3 text-sm font-medium text-ink transition-colors hover:border-ink-faint hover:bg-surface-muted sm:w-auto"
            >
              See how it works
            </a>
          </div>
          <ul className="mt-6 flex flex-wrap justify-center gap-x-5 gap-y-2 text-xs text-ink-faint lg:justify-start">
            <li>✓ No password — one-time code by email</li>
            <li>✓ Nothing recorded without your rules</li>
            <li>✓ Built for Indian tax & money</li>
          </ul>
        </div>
        <ProductPreview />
      </div>
    </section>
  );
}
