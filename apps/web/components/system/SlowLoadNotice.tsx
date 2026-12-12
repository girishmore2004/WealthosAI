"use client";

import { useEffect, useState } from "react";

// Shown under a loading message. If loading takes longer than a few seconds it's almost always the
// server waking up after being idle, so say that plainly instead of leaving a silent spinner.
export function SlowLoadNotice({ label = "Loading…", afterMs = 4000 }: { label?: string; afterMs?: number }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), afterMs);
    return () => clearTimeout(t);
  }, [afterMs]);
  return (
    <div className="flex flex-col items-center gap-3 text-center" role="status" aria-live="polite">
      <span className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-marigold-500" aria-hidden="true" />
      <p className="text-sm text-ink-faint">{label}</p>
      {slow && (
        <p className="max-w-xs text-xs leading-relaxed text-ink-faint">
          Waking up the server. The first load after a break can take up to a minute; after that it&apos;s fast.
        </p>
      )}
    </div>
  );
}
