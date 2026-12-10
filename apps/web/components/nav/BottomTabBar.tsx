"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useActionCenter } from "@/lib/action-center";

// Phone / tablet navigation: the five things people reach for most, always under the thumb.
// Hidden from `lg` up, where the sidebar takes over.
const TABS = [
  { href: "/dashboard", label: "Home", match: (p: string) => p === "/dashboard", icon: <path d="M3 11l9-8 9 8M5 10v10h14V10" /> },
  {
    href: "/money/expenses",
    label: "Money",
    match: (p: string) => p.startsWith("/money"),
    icon: (
      <>
        <rect x="2" y="6" width="20" height="12" rx="2" />
        <circle cx="12" cy="12" r="2.5" />
      </>
    ),
  },
  {
    href: "/money/goals",
    label: "Goals",
    match: (p: string) => p.startsWith("/goals"),
    icon: (
      <>
        <circle cx="12" cy="12" r="9" />
        <circle cx="12" cy="12" r="4" />
      </>
    ),
  },
  { href: "/protect", label: "Protect", match: (p: string) => p.startsWith("/protect"), icon: <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z" /> },
  { href: "/ai-agent", label: "AI", match: (p: string) => p.startsWith("/ai-agent"), icon: <path d="M12 3l2.5 5.5L20 11l-5.5 2.5L12 19l-2.5-5.5L4 11l5.5-2.5z" /> },
];

export function BottomTabBar() {
  const pathname = usePathname() ?? "";
  const { toConfirm, setOpen } = useActionCenter();
  return (
    <nav
      aria-label="Quick navigation"
      className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface/95 backdrop-blur lg:hidden"
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
    >
      <ul className="mx-auto grid max-w-lg grid-cols-6">
        {TABS.slice(0, 3).map((t) => (
          <TabLink key={t.href} {...t} active={t.match(pathname)} />
        ))}
        <li>
          <button type="button" onClick={() => setOpen(true)} className="relative flex h-16 w-full flex-col items-center justify-center gap-0.5 text-[11px] text-ink-faint">
            <span className="relative">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                <path d="M9 11l3 3 8-8" />
                <path d="M20 12v7a2 2 0 01-2 2H6a2 2 0 01-2-2V5a2 2 0 012-2h9" />
              </svg>
              {toConfirm.length > 0 && (
                <span className="absolute -right-2 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-loss px-1 text-[10px] font-semibold text-white">{toConfirm.length}</span>
              )}
            </span>
            To do
          </button>
        </li>
        {TABS.slice(3).map((t) => (
          <TabLink key={t.href} {...t} active={t.match(pathname)} />
        ))}
      </ul>
    </nav>
  );
}

function TabLink({ href, label, icon, active }: { href: string; label: string; icon: React.ReactNode; active: boolean }) {
  return (
    <li>
      <Link
        href={href}
        aria-current={active ? "page" : undefined}
        className={`flex h-16 flex-col items-center justify-center gap-0.5 text-[11px] ${active ? "font-medium text-marigold-600" : "text-ink-faint"}`}
      >
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {icon}
        </svg>
        {label}
      </Link>
    </li>
  );
}
