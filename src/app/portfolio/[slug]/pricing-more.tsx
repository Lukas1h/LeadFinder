"use client";

import { useId, useState, type ReactNode } from "react";
import { trackPortfolioEvent } from "./trackerEvent";

/**
 * The pricing section's quiet "All prices & add-ons" toggle (2026-12-30).
 * The hidden part is server-rendered and passed in as children; every open
 * (not close) is tracked as "pricing_more" with the page variant as detail.
 */
export function PricingMore({
  variant,
  buttonClassName,
  children,
}: {
  variant: "kit" | "classic";
  buttonClassName: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <div className="flex justify-center">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => {
            if (!open) trackPortfolioEvent("pricing_more", variant);
            setOpen(!open);
          }}
          className={`inline-flex min-h-11 items-center gap-1.5 px-2 ${buttonClassName}`}
        >
          All prices &amp; add-ons
          <svg
            viewBox="0 0 16 16"
            width={12}
            height={12}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden
            className={`transition-transform duration-200 ${open ? "rotate-180" : ""}`}
          >
            <path d="M4 6l4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      <div id={id} hidden={!open}>
        {children}
      </div>
    </>
  );
}
