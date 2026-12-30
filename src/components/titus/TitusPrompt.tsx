"use client";

import { useEffect, useState } from "react";

declare global {
  interface Window {
    titus?: { showEstimateModal: (opts: { businessShortCode: string; amount?: number }) => void };
  }
}

const SDK_SRC = "https://assets.gotitus.com/sdk/v1/titus.js";
let sdkPromise: Promise<void> | null = null;

/**
 * Loads the Titus browser SDK once per page. Calling `titus` before it loads
 * throws, so prompts only render after this resolves. A failed load clears the
 * shared promise so a later mount can retry.
 */
export function loadTitus(): Promise<void> {
  if (typeof window === "undefined") return Promise.reject(new Error("no window"));
  if (window.titus) return Promise.resolve();
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SDK_SRC;
    s.async = true;
    s.onload = () => (window.titus ? resolve() : reject(new Error("titus missing")));
    s.onerror = () => {
      s.remove();
      reject(new Error("titus sdk failed"));
    };
    document.head.appendChild(s);
  }).catch((e) => {
    sdkPromise = null;
    throw e;
  });
  return sdkPromise;
}

/** Titus's own assets (legally their copy): alt text mirrors the words in each SVG. */
const ASSETS = {
  prompt: { src: "/agent-page/titus/prompt-light.svg", width: 191, alt: "or $0 due til close. Get set up" },
  prequal: { src: "/agent-page/titus/prequal-light.svg", width: 318, alt: "Pay at close with $0 due today. Prequalify with TITUS" },
} as const;

/** A "$0 due" prompt that opens the Titus estimate modal. Renders nothing until the SDK is ready. */
export function TitusPrompt({
  shortCode,
  amount,
  asset,
  className,
}: {
  shortCode: string;
  amount: number;
  asset: keyof typeof ASSETS;
  className?: string;
}) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let alive = true;
    loadTitus().then(
      () => alive && setReady(true),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, []);

  if (!ready) return null;
  const a = ASSETS[asset];
  return (
    <button
      type="button"
      onClick={() => window.titus?.showEstimateModal({ businessShortCode: shortCode, amount })}
      className={`inline-flex min-w-0 max-w-full cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${className ?? ""}`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={a.src} alt={a.alt} width={a.width} height={24} className="block h-auto max-h-6 w-auto max-w-full" />
    </button>
  );
}
