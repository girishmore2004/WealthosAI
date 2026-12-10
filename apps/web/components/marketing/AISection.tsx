// ONE AI Agent. Search, coaching, what-if scenarios, statement import, insights and day-to-day
// records used to be separate AI pages; they are now all one conversation.
const capabilities: { title: string; description: string }[] = [
  { title: "Answers from your own data", description: "“Where did my money go this month?” — every number comes from the app's calculations, with the source shown." },
  { title: "Searches your documents", description: "Policies, statements and payslips in your vault, quoted with where each fact came from." },
  { title: "What-if, in plain words", description: "“What if I raise my SIP by ₹2,000?” — run through the same simulator the app uses." },
  { title: "Imports bank statements", description: "Paste or attach a statement; the agent suggests categories and nothing is saved until you approve." },
  { title: "Records things — with your approval", description: "“Add ₹450 Swiggy”, “mark my SIP paid”, “Rahul returned ₹5,000” — shown as a card you approve first." },
  { title: "Memory you control", description: "See what the agent remembers about you, correct it or make it forget — any time." },
];

export function AISection() {
  return (
    <section id="ai" className="bg-night py-16 text-night-fg sm:py-20">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div className="grid gap-10 lg:grid-cols-[0.85fr_1.15fr]">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-marigold-400">One AI Agent</p>
            <h2 className="mt-2 font-display text-3xl text-night-fg sm:text-4xl">Ask anything about your money — in one place</h2>
            <p className="mt-3 text-sm leading-relaxed text-night-fg/70 sm:text-base">
              Every AI feature lives in a single agent. It explains your numbers and never invents them: net worth, tax, returns,
              loan schedules and projections are calculated by plain, auditable logic, and the agent only reads and explains them.
              If an answer would contain a figure that cannot be traced back to your data, it is dropped.
            </p>
            <div className="mt-6 rounded-xl border border-night-fg/15 bg-night-fg/5 p-4 text-sm">
              <p className="text-night-fg/60">You</p>
              <p className="text-night-fg">Mark my Bluechip SIP paid for December</p>
              <p className="mt-3 text-night-fg/60">AI Agent</p>
              <p className="text-night-fg">Ready to record the December instalment of Bluechip Fund (₹5,000). Approve?</p>
              <div className="mt-2 flex gap-2">
                <span className="rounded-md bg-marigold-500 px-3 py-1 text-xs font-medium text-onaccent">Approve</span>
                <span className="rounded-md border border-night-fg/25 px-3 py-1 text-xs text-night-fg/80">Reject</span>
              </div>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {capabilities.map((c) => (
              <div key={c.title} className="rounded-xl border border-night-fg/15 bg-night-fg/5 p-5 transition-colors hover:bg-night-fg/10">
                <h3 className="font-display text-base text-night-fg">{c.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-night-fg/70">{c.description}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
