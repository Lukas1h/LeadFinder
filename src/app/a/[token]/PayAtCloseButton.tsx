"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";

/**
 * Titus's own pay button (white variant, so it reads as secondary to "Pay now
 * online"). The wrapper carries the border and stretches full width on phones;
 * the SVG's own 1px stroke is clipped so the edges don't double up.
 */
const FACE = "relative inline-flex h-9 w-full items-center justify-center overflow-hidden rounded-lg border border-[#111111]/10 bg-white outline-none transition-colors hover:bg-neutral-50 focus-visible:ring-3 focus-visible:ring-ring/50 sm:w-auto";

function Face() {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/agent-page/titus/pay-button-dark.svg"
      alt="Pay at close with TITUS"
      width={178}
      height={36}
      className="block h-[34px] w-auto [clip-path:inset(2px_round_4px)]"
    />
  );
}

/** Pay at close via the Financing link (opens Titus in a new tab). */
export function PayAtCloseLink({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noopener" className={FACE}>
      <Face />
    </a>
  );
}

/** Pay at close via a hosted checkout: the server creates (or reuses) it, then we go there. */
export function PayAtCloseButton({ token, bookingId }: { token: string; bookingId: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setPending(true);
    setError(null);
    try {
      const res = await fetch(`/api/a/${token}/titus`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bookingId }),
      });
      const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!res.ok || !data.url) throw new Error(data.error || "Couldn't start pay at close. Please try again.");
      window.location.assign(data.url);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't start pay at close. Please try again.");
      setPending(false);
    }
  }

  return (
    <div className="flex w-full flex-col gap-1 sm:w-auto">
      <button type="button" onClick={start} disabled={pending} aria-busy={pending} className={`${FACE} disabled:cursor-wait`}>
        <span className={pending ? "opacity-40" : undefined}>
          <Face />
        </span>
        {pending && <Loader2 className="absolute size-4 animate-spin text-[#111111]" aria-label="Opening Titus" />}
      </button>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
