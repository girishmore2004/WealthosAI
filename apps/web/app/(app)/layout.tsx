"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { AppNav } from "@/components/nav/AppNav";
import { BottomTabBar } from "@/components/nav/BottomTabBar";
import { ActionBanner, ActionCenterDrawer } from "@/components/nav/AlertsBell";
import { ActionCenterProvider } from "@/lib/action-center";
import { SlowLoadNotice } from "@/components/system/SlowLoadNotice";

export default function AppLayout({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!loading && !user) router.replace("/login");
  }, [loading, user, router]);

  if (loading || !user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-paper">
        <SlowLoadNotice />
      </div>
    );
  }

  return (
    <ActionCenterProvider>
      <div className="min-h-screen bg-paper transition-[padding] duration-200 lg:pl-[var(--sidebar-w)]">
        <AppNav />
        <main className="pb-safe-tabbar mx-auto max-w-7xl px-4 pt-6 sm:px-6 sm:pt-10">
          <ActionBanner />
          {children}
        </main>
        <BottomTabBar />
        <ActionCenterDrawer />
      </div>
    </ActionCenterProvider>
  );
}
