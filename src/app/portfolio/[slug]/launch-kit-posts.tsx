"use client";

import { Bodoni_Moda, Instrument_Sans } from "next/font/google";
import { useLayoutEffect, useRef, useState } from "react";
import type { KitPhoneAgent } from "./launch-kit-phone";

/**
 * Web ports of Lukas's social templates (~/Developer/ReVideo/src/social).
 * Each post is drawn on the original fixed canvas (1080×1350) and scaled to
 * the post's width, so the type is laid out exactly as in the renders.
 */

const bodoni = Bodoni_Moda({ subsets: ["latin"], weight: ["400", "500"], display: "swap" });
const instrument = Instrument_Sans({ subsets: ["latin"], weight: ["500", "600"], display: "swap" });

/** McMillan's theme (bodoni). */
export const KIT_THEME = {
  accent: "#8F332C",
  tone: "#16241A",
  paper: "#FAFAF7",
  ink: "#1A1C18",
  serif: bodoni.style.fontFamily,
  sans: instrument.style.fontFamily,
  weight: 400,
  wordWeight: 500,
  cap: 0.7,
  tracking: -0.025,
  wordTracking: -0.045,
  leading: 1.02,
};
const T = KIT_THEME;
const M = 72; // page margin
const W = 1080;
const H = 1350;

/* ---------- Canvas ---------- */

/** A fixed W×H canvas scaled to fill its (aspect-matched) parent. */
export function KitCanvas({ w = W, h = H, children }: { w?: number; h?: number; children: React.ReactNode }) {
  const outer = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0);
  useLayoutEffect(() => {
    const el = outer.current;
    if (!el) return;
    const fit = () => setScale(el.clientWidth / w);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [w]);
  return (
    <div ref={outer} className="absolute inset-0 overflow-hidden">
      <div
        style={{ position: "absolute", left: 0, top: 0, width: w, height: h, transform: `scale(${scale})`, transformOrigin: "0 0", visibility: scale ? "visible" : "hidden" }}
      >
        {children}
      </div>
    </div>
  );
}

/* ---------- Parts (parts.tsx / fit.tsx) ---------- */

const fill: React.CSSProperties = { position: "absolute", inset: 0 };

function Img({ src, at = "50% 50%", style }: { src: string; at?: string; style: React.CSSProperties }) {
  // eslint-disable-next-line @next/next/no-img-element -- listing photos are external CDN URLs
  return <img src={src} alt="" style={{ position: "absolute", objectFit: "cover", objectPosition: at, maxWidth: "none", ...style }} />;
}

function Row({ children, style }: { children: React.ReactNode; style?: React.CSSProperties }) {
  return (
    <div
      style={{
        position: "absolute",
        left: M,
        right: M,
        display: "flex",
        justifyContent: "space-between",
        alignItems: "baseline",
        fontFamily: T.sans,
        fontWeight: 500,
        fontSize: 27,
        ...style,
      }}
    >
      {children}
    </div>
  );
}

function Headline({ children, size = 104, style }: { children: React.ReactNode; size?: number; style?: React.CSSProperties }) {
  return (
    <div
      style={{
        fontFamily: T.serif,
        fontWeight: T.weight,
        fontSize: size,
        lineHeight: T.leading,
        letterSpacing: `${T.tracking}em`,
        textWrap: "balance",
        ...style,
      }}
    >
      {children}
    </div>
  );
}

function Body({ children, style }: { children: React.ReactNode; style?: React.CSSProperties }) {
  return <div style={{ fontFamily: T.sans, fontWeight: 500, fontSize: 33, lineHeight: 1.35, textWrap: "pretty", ...style }}>{children}</div>;
}

/** One line of display type, as large as its width and `max` allow (measured once fonts are in). */
function Line({
  text,
  width,
  max,
  x,
  y,
  anchor = "start",
  weight,
  color,
}: {
  text: string;
  width: number;
  max: number;
  x: number;
  y: number;
  anchor?: "start" | "middle";
  weight?: number;
  color: string;
}) {
  const ref = useRef<SVGTextElement>(null);
  const [size, setSize] = useState(max);
  useLayoutEffect(() => {
    let live = true;
    const run = () => {
      const el = ref.current;
      if (!el || !live) return;
      el.style.fontSize = "100px";
      const len = el.getComputedTextLength();
      const next = len > 0 ? Math.min(max, (width / len) * 100) : max;
      el.style.fontSize = `${next}px`;
      setSize(next);
    };
    run();
    void document.fonts?.ready.then(run);
    return () => {
      live = false;
    };
  }, [text, width, max]);
  return (
    <svg style={{ position: "absolute", inset: 0, overflow: "visible" }} width="100%" height="100%">
      <text
        ref={ref}
        x={x}
        y={y}
        textAnchor={anchor}
        fill={color}
        style={{ fontFamily: T.serif, fontWeight: weight ?? T.wordWeight, fontSize: size, letterSpacing: `${T.wordTracking}em` }}
      >
        {text}
      </text>
    </svg>
  );
}

const hex = (share: number) =>
  Math.round(255 * share)
    .toString(16)
    .padStart(2, "0");

/* ---------- Templates ---------- */

/**
 * Cover ("Listed"). The original stands the word BEHIND the house using a
 * per-photo mask; live listings have no mask, so the word sits on top.
 */
export function KitPostListedCover({
  a,
  word = "Listed",
  line = "Now on the market.",
  sub,
  photo,
  address,
  cityLine,
}: {
  a: KitPhoneAgent;
  word?: string;
  line?: string;
  /** Bottom-left of the sub row; defaults to the price. */
  sub?: string;
  photo?: string;
  address?: string;
  cityLine?: string;
}) {
  const shade = 0.7;
  const stand = 430; // the line the word stands on
  const headAt = 60;
  const tone = (s: number) => T.tone + hex(shade * s);
  return (
    <KitCanvas>
      <div style={{ ...fill, backgroundColor: T.tone, overflow: "hidden" }}>
        <Img src={photo ?? a.photos[0]} style={{ inset: 0, width: "100%", height: "100%" }} />
        <div
          style={{
            ...fill,
            background: `linear-gradient(to bottom, ${tone(1)} 0, ${tone(0.8)} ${stand * 0.6}px, ${tone(0.55)} ${stand}px, ${tone(0)} ${stand * 1.35}px)`,
          }}
        />
        <Line text={word} x={W / 2} y={stand} anchor="middle" width={W - 2 * 62} max={(stand - headAt - 95) / T.cap} color="#fff" />
        <div style={{ ...fill, background: "linear-gradient(to top, #0A0D10D9 0%, #0A0D10CC 13%, #0A0D1000 42%)" }} />
        <Row style={{ top: headAt, color: "#fff", fontSize: 30 }}>
          <span>{address ?? a.address}</span>
          <span>{cityLine ?? a.cityLine}</span>
        </Row>
        <div style={{ position: "absolute", left: M, right: M, bottom: 62, color: "#fff" }}>
          <Headline size={88}>{line}</Headline>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 40, marginTop: 28, fontFamily: T.sans, fontWeight: 500, fontSize: 30 }}>
            <span style={{ whiteSpace: "nowrap" }}>{sub ?? a.price}</span>
            <span style={{ textAlign: "right" }}>
              {a.name}, {a.brokerage}
            </span>
          </div>
        </div>
      </div>
    </KitCanvas>
  );
}



function RunningHead({ a }: { a: KitPhoneAgent }) {
  return (
    <Row style={{ top: 56, color: T.ink, fontSize: 25 }}>
      <span>{a.address}</span>
      <span>{a.brokerage}</span>
    </Row>
  );
}

/** "page": photo above, words below. */
export function KitPostPage({ a, photo, title, text }: { a: KitPhoneAgent; photo: string; title: string; text: string }) {
  return (
    <KitCanvas>
      <div style={{ ...fill, backgroundColor: T.paper, color: T.ink }}>
        <RunningHead a={a} />
        <Img src={photo} style={{ left: 0, top: 122, width: 1080, height: 800 }} />
        <div style={{ position: "absolute", left: M, right: M, top: 962 }}>
          <Headline size={100}>{title}</Headline>
          <Body style={{ marginTop: 24, maxWidth: 800 }}>{text}</Body>
        </div>
      </div>
    </KitCanvas>
  );
}

/** "page" with an inset (McMillan's kitchen slide): two photos, words to the right of the inset. */
export function KitPostFigure({ a, photo, inset, title, text }: { a: KitPhoneAgent; photo: string; inset: string; title: string; text: string }) {
  return (
    <KitCanvas>
      <div style={{ ...fill, backgroundColor: T.paper, color: T.ink }}>
        <RunningHead a={a} />
        <Img src={photo} style={{ left: 300, top: 122, width: 780, height: 800 }} />
        <Img src={inset} style={{ left: M, top: 560, width: 360, height: 450, outline: `14px solid ${T.paper}` }} />
        <div style={{ position: "absolute", left: 480, right: M, top: 962 }}>
          <Headline size={78}>{title}</Headline>
          <Body style={{ marginTop: 24, maxWidth: 800 }}>{text}</Body>
        </div>
      </div>
    </KitCanvas>
  );
}
