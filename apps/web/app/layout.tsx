import type { Metadata } from "next";
import { AuthProvider } from "@/lib/auth-context";
import "./globals.css";
import { ServerWarmup } from "@/components/system/ServerWarmup";

export const metadata: Metadata = {
  title: "WealthOS AI — Understand, grow, and protect your money",
  description:
    "A personal wealth operating system for India: spending, income, investments and SIPs, insurance, loans, goals, emergency fund and money lent in one place — with Auto or Ask-me schedules and one AI Agent that explains your own numbers.",
};

// Runs before first paint so the saved (or system) theme and sidebar state apply without a flash.
// Storage access is wrapped in try/catch because it can throw in private windows.
const THEME_INIT_SCRIPT = `(function(){try{var d=document.documentElement;var t=localStorage.getItem('wealthos-theme');if(t!=='light'&&t!=='dark'){t=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';}d.setAttribute('data-theme',t);if(localStorage.getItem('wealthos-sidebar')==='collapsed'){d.setAttribute('data-sidebar','collapsed');}}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        {/* Open the connection to the API early (DNS + TLS) so the first data request starts faster. */}
        <link rel="preconnect" href={process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000"} crossOrigin="use-credentials" />
      </head>
      <body className="min-h-screen bg-paper font-sans text-ink antialiased">
        <ServerWarmup />
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
