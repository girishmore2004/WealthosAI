const steps: { number: string; title: string; description: string }[] = [
  {
    number: "01",
    title: "Sign in with your email",
    description:
      "No passwords to create or remember. Enter your email, we send a 6-digit one-time code, and you're in.",
  },
  {
    number: "02",
    title: "Add what you already have",
    description:
      "Add income, expenses, SIPs, policies, goals and money you have lent — or import a bank statement. Add as much or as little as you like.",
  },
  {
    number: "03",
    title: "Choose Auto or Ask me — then relax",
    description:
      "Repeating payments are recorded for you or wait for one tap in the Action Center. Your dashboard stays current, and the AI Agent answers any question.",
  },
];

export function HowItWorks() {
  return (
    <section id="how-it-works" className="py-16 sm:py-20">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div className="mb-10 max-w-2xl">
          <p className="text-xs uppercase tracking-wide text-marigold-600">How it works</p>
          <h2 className="mt-2 font-display text-3xl text-ink">Up and running in a few minutes</h2>
        </div>
        <div className="grid gap-6 sm:grid-cols-3">
          {steps.map((step) => (
            <div key={step.number} className="rounded-2xl border border-line bg-paper p-6">
              <p className="font-display text-3xl text-marigold-500">{step.number}</p>
              <h3 className="mt-2 font-display text-lg text-ink">{step.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-ink-soft">{step.description}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
