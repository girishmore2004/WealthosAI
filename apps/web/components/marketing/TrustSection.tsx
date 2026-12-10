const points: { title: string; description: string }[] = [
  {
    title: "Passwordless by design",
    description: "There's no password to leak, because none is ever stored. Sessions use a secure, httpOnly cookie.",
  },
  {
    title: "Your data stays scoped to you",
    description: "Every record is read and written against your own account - a household owner sees per-member detail; members see rollups only.",
  },
  {
    title: "PII is redacted before any AI call",
    description: "Emails, phone numbers, PAN and Aadhaar-shaped text are stripped before anything reaches an AI model. Your personal categories and documents are visible only to you.",
  },
  {
    title: "Nothing changes without your rules",
    description: "The AI Agent records only after you approve its card, imported statements wait in a review queue, and schedules follow the Auto or Ask me choice you set.",
  },
];

export function TrustSection() {
  return (
    <section id="security" className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
      <div className="mb-8 max-w-2xl">
        <p className="text-xs uppercase tracking-wide text-marigold-600">Security & privacy</p>
        <h2 className="mt-2 font-display text-3xl text-ink">Built with your financial data in mind</h2>
      </div>
      <div className="grid gap-6 sm:grid-cols-2">
        {points.map((point) => (
          <div key={point.title} className="rounded-2xl border border-line bg-surface p-5 shadow-card">
            <h3 className="font-display text-base text-ink">{point.title}</h3>
            <p className="mt-1 text-sm leading-relaxed text-ink-soft">{point.description}</p>
          </div>
        ))}
      </div>
    </section>
  );
}
