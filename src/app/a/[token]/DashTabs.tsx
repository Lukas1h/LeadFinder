"use client";

import { createContext, useContext, useState } from "react";
import { ArrowRight } from "lucide-react";
import { Tabs } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";

const TabCtx = createContext<(tab: string) => void>(() => {});

/** Controlled Tabs so Overview's "View all" buttons can switch tabs. */
export function DashTabs({ defaultValue, className, children }: { defaultValue: string; className?: string; children: React.ReactNode }) {
  const [value, setValue] = useState(defaultValue);
  const go = (tab: string) => {
    setValue(tab);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  return (
    <TabCtx.Provider value={go}>
      <Tabs value={value} onValueChange={setValue} className={className}>
        {children}
      </Tabs>
    </TabCtx.Provider>
  );
}

export function ViewAll({ tab, label = "View all" }: { tab: string; label?: string }) {
  const go = useContext(TabCtx);
  return (
    <Button variant="ghost" size="sm" onClick={() => go(tab)}>
      {label} <ArrowRight />
    </Button>
  );
}
