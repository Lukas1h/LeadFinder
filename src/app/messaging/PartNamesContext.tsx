"use client";

import { createContext, useContext } from "react";

const PartNamesContext = createContext<string[]>([]);

/** Live part names for VariantForm's "Insert part" menu, provided once by the Messaging page. */
export function PartNamesProvider({ names, children }: { names: string[]; children: React.ReactNode }) {
  return <PartNamesContext.Provider value={names}>{children}</PartNamesContext.Provider>;
}

export function usePartNames(): string[] {
  return useContext(PartNamesContext);
}
