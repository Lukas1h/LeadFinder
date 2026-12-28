"use client";

import { useEffect, useRef, useState } from "react";
import { KitPostFigure, KitPostListedCover, KitPostPage } from "./launch-kit-posts";
import { trackPortfolioEvent } from "./trackerEvent";

/**
 * The launch kit hero's phone: a near-copy of the Instagram iOS feed for the
 * agent, auto-scrolling like a person flicking through it. The generated post
 * designs (KitPost*) are PLACEHOLDERS — swap each for the real template.
 */

export interface KitPhoneAgent {
  name: string;
  brokerage: string;
  /** The agent's headshot; null → Instagram's grey default avatar. */
  headshot: string | null;
  /** Formatted, e.g. (541) 221-0867. */
  phone: string | null;
  photos: string[];
  address: string;
  /** "Eugene, OR 97405" */
  cityLine: string;
  price: string;
  /** [value, label] rows for the facts card, e.g. ["3", "bedrooms"]. */
  facts: [string, string][];
  /** "Just listed in Eugene." */
  city: string;
  /** "3 bed · 2 bath · 1,850 sq ft. Offered at $635,000." */
  summary: string;
  /** Listing B for the Pending post (listing2, else another photo of listing A). */
  pending: { photo: string; address: string; cityLine: string };
}

const igFont = { fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Helvetica, Arial, sans-serif' };

function handleOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "") || "yourname";
}

/* ---------- Icons (Instagram-style outline) ---------- */

const ic = { fill: "none", stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round" } as const;

const Heart = ({ s = 22 }: { s?: number }) => (
  <svg viewBox="0 0 24 24" width={s} height={s} {...ic} aria-hidden>
    <path d="M16.8 3.5c-2 0-3.6 1.1-4.8 2.9-1.2-1.8-2.8-2.9-4.8-2.9C4.4 3.5 2.3 5.8 2.3 8.8c0 5.5 7.7 10.6 9.7 11.8 2-1.2 9.7-6.3 9.7-11.8 0-3-2.1-5.3-4.9-5.3Z" />
  </svg>
);
const Comment = ({ s = 22 }: { s?: number }) => (
  <svg viewBox="0 0 24 24" width={s} height={s} {...ic} aria-hidden>
    <path d="M20.7 16.7A9.5 9.5 0 1 0 17 20.3L21.5 21.5Z" />
  </svg>
);
const Share = ({ s = 22 }: { s?: number }) => (
  <svg viewBox="0 0 24 24" width={s} height={s} {...ic} aria-hidden>
    <path d="M22 3 9.2 10.1M22 3l-6.8 18-6-10.9L2 6.6Z" />
  </svg>
);
const Bookmark = ({ s = 22 }: { s?: number }) => (
  <svg viewBox="0 0 24 24" width={s} height={s} {...ic} aria-hidden>
    <path d="M19.5 21 12 14.3 4.5 21V3.5h15Z" />
  </svg>
);
const Home = ({ s = 22 }: { s?: number }) => (
  <svg viewBox="0 0 24 24" width={s} height={s} fill="currentColor" aria-hidden>
    <path d="M22 23h-6.5a1 1 0 0 1-1-1v-5.5a2.5 2.5 0 0 0-5 0V22a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V11.2a1 1 0 0 1 .3-.7L11.3.8a1 1 0 0 1 1.4 0l10 9.7a1 1 0 0 1 .3.7V22a1 1 0 0 1-1 1Z" />
  </svg>
);
const Search = ({ s = 22 }: { s?: number }) => (
  <svg viewBox="0 0 24 24" width={s} height={s} {...ic} aria-hidden>
    <circle cx="10.5" cy="10.5" r="7.5" />
    <path d="m16.5 16.5 5 5" />
  </svg>
);
const Plus = ({ s = 22 }: { s?: number }) => (
  <svg viewBox="0 0 24 24" width={s} height={s} {...ic} aria-hidden>
    <rect x="2.5" y="2.5" width="19" height="19" rx="5.5" />
    <path d="M12 7.5v9M7.5 12h9" />
  </svg>
);
export const KitReelIcon = ({ s = 22 }: { s?: number }) => (
  <svg viewBox="0 0 24 24" width={s} height={s} {...ic} aria-hidden>
    <rect x="2.5" y="2.5" width="19" height="19" rx="5" />
    <path d="M2.5 8h19M8.5 2.5l3 5.5M14.5 2.5l3 5.5" />
    <path d="m10 11.5 4.5 2.6-4.5 2.6Z" fill="currentColor" stroke="none" />
  </svg>
);
const Mute = () => (
  <svg viewBox="0 0 24 24" width={10} height={10} fill="white" aria-hidden>
    <path d="M3 9h4l5-4v14l-5-4H3Z" />
    <path d="m16 9 5 6M21 9l-5 6" stroke="white" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/* ---------- Avatar ---------- */

function Avatar({ a, size }: { a: KitPhoneAgent; size: number }) {
  return a.headshot ? (
    // eslint-disable-next-line @next/next/no-img-element -- agent headshot
    <img src={a.headshot} alt="" style={{ width: size, height: size }} className="shrink-0 rounded-full object-cover" />
  ) : (
    <span style={{ width: size, height: size }} className="block shrink-0 overflow-hidden rounded-full bg-[#C7C7CC]">
      <svg viewBox="0 0 24 24" className="size-full" fill="white" aria-hidden>
        <circle cx="12" cy="9.3" r="4.3" />
        <path d="M3.5 22.5c0-4.6 3.8-7.6 8.5-7.6s8.5 3 8.5 7.6Z" />
      </svg>
    </span>
  );
}

function StoryAvatar({ a }: { a: KitPhoneAgent }) {
  return (
    <span className="shrink-0 rounded-full bg-[conic-gradient(from_200deg,#FEDA75,#FA7E1E,#D62976,#962FBF,#4F5BD5,#FEDA75)] p-[1.5px]">
      <span className="block rounded-full bg-white p-[1.5px]">
        <Avatar a={a} size={26} />
      </span>
    </span>
  );
}

/* ---------- Posts (templates live in launch-kit-posts.tsx) ---------- */

export function KitPostVideo({ video }: { video: { mp4: string; poster: string } }) {
  return (
    <div className="relative size-full overflow-hidden bg-black">
      {/* Blurred, darkened poster fills the sides; the 9:16 video sits uncropped on top. */}
      {/* eslint-disable-next-line @next/next/no-img-element -- static poster */}
      <img src={video.poster} alt="" aria-hidden className="absolute inset-0 size-full scale-[1.15] object-cover [filter:blur(24px)_brightness(0.55)]" />
      <video data-reel src={video.mp4} poster={video.poster} muted playsInline preload="metadata" className="absolute inset-0 size-full object-contain" />
      <span className="absolute top-2 right-2 text-white drop-shadow">
        <KitReelIcon s={16} />
      </span>
      <span className="absolute right-2 bottom-2 flex size-[18px] items-center justify-center rounded-full bg-black/60">
        <Mute />
      </span>
    </div>
  );
}

/* ---------- Feed post chrome ---------- */

interface FeedPost {
  key: string;
  /** Short name in feed interaction events, e.g. "Just listed". */
  label: string;
  /** A single media node, or the slides of a carousel. */
  media: React.ReactNode | React.ReactNode[];
  aspect: string;
  /** Posted by us (hahn__media) rather than the agent. */
  ours?: boolean;
  subtitle: string;
  /** Omitted → "N likes". */
  likedBy?: string;
  likes: number;
  caption: string;
  comments: number;
  time: string;
}

const OUR_HANDLE = "hahn__media";

function OurAvatar({ size }: { size: number }) {
  return (
    <span
      style={{ width: size, height: size, fontSize: size * 0.4 }}
      className="flex shrink-0 items-center justify-center rounded-full bg-[#181A1C] font-[family-name:var(--font-portfolio-serif)] font-bold tracking-[-0.02em] text-white"
    >
      HM
    </span>
  );
}

/** Swipeable carousel: native x scroll-snap; auto-advances while centred in the phone screen. */
function Carousel({ slides, label, onIndex }: { slides: React.ReactNode[]; label: string; onIndex: (i: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [i, setI] = useState(0);
  const lastUser = useRef(0);
  /** Furthest slide reached by a person, 1-based, so depth fires once per new position. */
  const maxSeen = useRef(1);

  useEffect(() => {
    const el = ref.current;
    if (!el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const root = el.closest<HTMLElement>("[data-feed]");
    let centred = false;
    const io = new IntersectionObserver(([e]) => (centred = e.intersectionRatio >= 0.6), { root, threshold: [0, 0.6, 1] });
    io.observe(el);
    const t = setInterval(() => {
      if (!centred || Date.now() - lastUser.current < 4000) return;
      const w = el.clientWidth;
      const cur = Math.round(el.scrollLeft / Math.max(1, w));
      if (cur < slides.length - 1) el.scrollTo({ left: (cur + 1) * w, behavior: "smooth" });
    }, 2200);
    return () => {
      io.disconnect();
      clearInterval(t);
    };
  }, [slides.length]);

  const user = () => (lastUser.current = Date.now());
  return (
    <>
      <div
        ref={ref}
        onTouchStart={user}
        onPointerDown={user}
        onWheel={user}
        onKeyDown={user}
        onScroll={(e) => {
          const el = e.currentTarget;
          const n = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
          if (n !== i) {
            setI(n);
            onIndex(n);
            // Auto-advance scrolls this row too; only a recent touch/pointer/wheel/key is a person swiping.
            if (Date.now() - lastUser.current < 3000 && n + 1 > maxSeen.current) {
              maxSeen.current = n + 1;
              trackPortfolioEvent("feed_carousel", `${label} · ${n + 1} of ${slides.length}`);
            }
          }
        }}
        className="absolute inset-0 flex snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {slides.map((s, n) => (
          <div key={n} className="relative h-full w-full shrink-0 snap-start snap-always">
            {s}
          </div>
        ))}
      </div>
      <span className="pointer-events-none absolute top-2 right-2 rounded-full bg-[#121212]/70 px-[7px] py-[2px] text-[9.5px] font-medium text-white">
        {i + 1}/{slides.length}
      </span>
    </>
  );
}

function Img({ src }: { src: string }) {
  // eslint-disable-next-line @next/next/no-img-element -- static sample renders
  return <img src={src} alt="" loading="lazy" className="absolute inset-0 size-full object-cover" />;
}

function Post({ a, p }: { a: KitPhoneAgent; p: FeedPost }) {
  const handle = p.ours ? OUR_HANDLE : handleOf(a.name);
  const slides = Array.isArray(p.media) ? p.media : null;
  const [idx, setIdx] = useState(0);
  return (
    <article data-post className="pb-3">
      <header className="flex items-center gap-2 px-2.5 py-[7px]">
        {p.ours ? (
          <span className="shrink-0 rounded-full bg-[conic-gradient(from_200deg,#FEDA75,#FA7E1E,#D62976,#962FBF,#4F5BD5,#FEDA75)] p-[1.5px]">
            <span className="block rounded-full bg-white p-[1.5px]">
              <OurAvatar size={26} />
            </span>
          </span>
        ) : (
          <StoryAvatar a={a} />
        )}
        <div className="min-w-0 flex-1 leading-[1.2]">
          <p className="truncate text-[11px] font-semibold">{handle}</p>
          <p className="truncate text-[9.5px]">{p.subtitle}</p>
        </div>
        <span className="pr-0.5 text-[13px] font-bold leading-none tracking-[1px]">•••</span>
      </header>
      <div className="relative w-full overflow-hidden" style={{ aspectRatio: p.aspect }}>
        {slides ? <Carousel slides={slides} label={p.label} onIndex={setIdx} /> : (p.media as React.ReactNode)}
      </div>
      <div className="relative flex items-center px-2.5 pt-2 pb-1.5">
        <div className="flex items-center gap-3">
          <Heart />
          <Comment />
          <Share />
        </div>
        {slides && (
          <div className="absolute left-1/2 flex -translate-x-1/2 gap-[3px]">
            {slides.map((_, n) => (
              <span key={n} className={`size-[5px] rounded-full ${n === idx ? "bg-[#0095F6]" : "bg-[#A8A8A8]"}`} />
            ))}
          </div>
        )}
        <span className="ml-auto">
          <Bookmark />
        </span>
      </div>
      <div className="space-y-[3px] px-2.5 text-[11px] leading-[1.35]">
        <p>
          {p.likedBy ? (
            <>
              Liked by <span className="font-semibold">{p.likedBy}</span> and <span className="font-semibold">{p.likes} others</span>
            </>
          ) : (
            <span className="font-semibold">{p.likes.toLocaleString("en-US")} likes</span>
          )}
        </p>
        <p>
          <span className="font-semibold">{handle}</span> {p.caption}
          <span className="text-[#737373]">... more</span>
        </p>
        <p className="text-[#737373]">View all {p.comments} comments</p>
        <p className="text-[9px] text-[#737373]">{p.time}</p>
      </div>
    </article>
  );
}

const SOCIAL = "https://tlsowjhy8o8pcgzv.public.blob.vercel-storage.com/agent-page/social/";
const MCMILLAN = `${SOCIAL}mcmillan/`;
const LISTED_SLIDES = ["1-listed-1-cover", "1-listed-2", "1-listed-3", "1-listed-4", "1-listed-5-back"];

/** A post of real rendered images (one image = single post, several = carousel), posted by us. */
function imagePost(o: { key: string; label: string; images: string[]; subtitle: string; caption: string; likes: number; comments: number; time: string; likedBy?: string }): FeedPost {
  const media = o.images.map((src) => <Img key={src} src={src} />);
  return {
    key: o.key,
    label: o.label,
    media: media.length === 1 ? media[0] : media,
    aspect: "4 / 5",
    ours: true,
    subtitle: o.subtitle,
    likedBy: o.likedBy,
    likes: o.likes,
    caption: o.caption,
    comments: o.comments,
    time: o.time,
  };
}

function reelPost(video: { mp4: string; poster: string }, likedBy?: string): FeedPost {
  return {
    key: "reel",
    label: "Reel",
    media: <KitPostVideo video={video} />,
    aspect: "3 / 4",
    ours: true,
    subtitle: "Sacramento, CA",
    likedBy,
    likes: 112,
    caption: "Take the tour. Every room, start to finish. ",
    comments: 14,
    time: "1 day ago",
  };
}

/** No listing (or no agent): the feed is only our own real work. */
function ourFeed(video: { mp4: string; poster: string }): FeedPost[] {
  return [
    imagePost({
      key: "mcmillan",
      label: "McMillan",
      images: LISTED_SLIDES.map((f) => `${MCMILLAN}${f}.jpg`),
      subtitle: "Eugene, OR",
      caption: "Launch kit for 3460 McMillan St 🌲 Photos, reel and every post, free with the shoot. ",
      likes: 214,
      comments: 11,
      time: "2 hours ago",
    }),
    reelPost(video),
    imagePost({
      key: "alameda",
      label: "Alameda",
      images: LISTED_SLIDES.map((f) => `${SOCIAL}alameda/${f}.jpg`),
      subtitle: "Roseburg, OR",
      caption: "Every post for 1690 NE Alameda Ave, captions written. Free with the shoot. ",
      likes: 167,
      comments: 9,
      time: "3 days ago",
    }),
    imagePost({
      key: "pending",
      label: "Pending",
      images: [`${MCMILLAN}6-pending.jpg`],
      subtitle: "Eugene, OR",
      caption: "Went pending in under a week. We sent this one the day it changed. ",
      likes: 189,
      comments: 13,
      time: "5 days ago",
    }),
  ];
}

export function KitPhone({ a, video, ours = false }: { a: KitPhoneAgent; video: { mp4: string; poster: string }; ours?: boolean }) {
  const ph = (n: number) => a.photos[n % a.photos.length];
  const posts: FeedPost[] = ours ? ourFeed(video) : [
    {
      key: "listed",
      label: "Just listed",
      media: [
        <KitPostListedCover key="c" a={a} />,
        <KitPostPage key="p" a={a} photo={ph(2)} title={`Just listed in ${a.city}.`} text={a.summary} />,
        <KitPostFigure key="f" a={a} photo={ph(3)} inset={ph(4)} title="Come see it." text="Message me for a private showing." />,
      ],
      aspect: "4 / 5",
      subtitle: a.cityLine,
      likedBy: OUR_HANDLE,
      likes: 48,
      caption: `Just listed in ${a.city}. ${a.summary} Message me for a private showing. `,
      comments: 6,
      time: "2 hours ago",
    },
    {
      key: "reel",
      label: "Reel",
      media: <KitPostVideo video={video} />,
      aspect: "3 / 4",
      ours: true,
      subtitle: "Sacramento, CA",
      likedBy: handleOf(a.name),
      likes: 112,
      caption: "Take the tour. Every room, start to finish. ",
      comments: 14,
      time: "1 day ago",
    },
    {
      key: "mcmillan",
      label: "McMillan",
      media: ["1-listed-1-cover", "1-listed-2", "1-listed-3", "1-listed-4", "1-listed-5-back"].map((f) => <Img key={f} src={`${MCMILLAN}${f}.jpg`} />),
      aspect: "4 / 5",
      ours: true,
      subtitle: "Eugene, Oregon",
      likedBy: handleOf(a.name),
      likes: 86,
      caption: "The launch kit we made for 3460 McMillan St 🌲 Photos, reel and every post, free with the shoot. ",
      comments: 11,
      time: "2 days ago",
    },
    {
      key: "pending",
      label: "Pending",
      media: (
        <KitPostListedCover
          a={a}
          word="Pending"
          line="Under contract."
          sub="Thinking of selling?"
          photo={a.pending.photo}
          address={a.pending.address}
          cityLine={a.pending.cityLine}
        />
      ),
      aspect: "4 / 5",
      subtitle: a.pending.cityLine,
      likedBy: OUR_HANDLE,
      likes: 71,
      caption: "Under contract. Thinking of selling? Send me a message. ",
      comments: 8,
      time: "4 days ago",
    },
  ];

  const wrap = useRef<HTMLDivElement>(null);
  const stick = useRef<HTMLDivElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);

  // Geometry: measured once, and again only when the width changes (never on
  // height-only resizes, so Safari's collapsing toolbar can't move anything).
  useEffect(() => {
    const w = wrap.current;
    const st = stick.current;
    const f = feed.current;
    const t = track.current;
    if (!w || !st || !f || !t) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const cssTimeline = typeof CSS !== "undefined" && CSS.supports("animation-timeline: view()");
    let geo = { top: 0, stretch: 1 };
    let lastW = -1;
    const measure = () => {
      if (window.innerWidth === lastW) return;
      lastW = window.innerWidth;
      // Lock the viewport height (iOS 26 Safari changes even svh as its toolbar
      // collapses): every size below comes from this one number, set at load and
      // on width changes only. At load the toolbar is showing, so this is the
      // smaller height and the phone always fits.
      w.style.setProperty("--vhl", `${window.innerHeight}px`);
      // Set on the wrapper (the track inherits it): the pinned stretch equals the feed's
      // travel, so the feed moves 1:1 with the finger.
      w.style.setProperty("--feed-max", `${Math.max(0, t.scrollHeight - f.clientHeight)}px`);
      geo = { top: parseFloat(getComputedStyle(st).top) || 0, stretch: Math.max(1, w.offsetHeight - st.offsetHeight) };
      apply();
    };
    // Fallback when there's no scroll-driven animation: passive listener + rAF, transform written directly.
    let raf = 0;
    const apply = () => {
      raf = 0;
      if (reduced || cssTimeline) return;
      const prog = Math.min(1, Math.max(0, (geo.top - w.getBoundingClientRect().top) / geo.stretch));
      const max = Math.max(0, t.scrollHeight - f.clientHeight);
      t.style.transform = `translate3d(0, ${-Math.round(prog * max)}px, 0)`;
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(apply);
    };
    measure();
    window.addEventListener("resize", measure, { passive: true });
    if (!cssTimeline && !reduced) window.addEventListener("scroll", onScroll, { passive: true });

    // The reel plays while mostly inside the phone screen and the phone is on screen.
    const v = t.querySelector<HTMLVideoElement>("video[data-reel]");
    let inScreen = false;
    let onPage = false;
    const sync = () => {
      if (!v) return;
      if (inScreen && onPage && !reduced) void v.play().catch(() => {});
      else v.pause();
    };
    const ioReel = v ? new IntersectionObserver(([e]) => ((inScreen = e.intersectionRatio >= 0.6), sync()), { root: f, threshold: [0, 0.6, 1] }) : null;
    const ioPage = new IntersectionObserver(([e]) => ((onPage = e.isIntersecting), sync()));
    if (v && ioReel) ioReel.observe(v);
    ioPage.observe(f);

    // Feed reel analytics: feed_reel_play the first time playback actually
    // starts, and feed_reel_watch with the media seconds actually played while
    // the reel is ≥60% inside the phone feed, the phone is on screen and the
    // tab is visible. Watch is a cumulative checkpoint (not re-sent without new
    // seconds) when playback pauses/hides, and "completed" when it reaches the end.
    let playSent = false;
    let completeSent = false;
    let watched = 0;
    let reported = 0;
    let lastTime = v?.currentTime ?? 0;
    const fmtSecs = (s: number) => `${Math.round(s * 10) / 10}s`;
    const reportWatch = (complete: boolean) => {
      if (!v) return;
      if (complete) {
        if (completeSent) return;
        completeSent = true;
        reported = watched;
        const secs = Math.max(1, Math.round(watched));
        trackPortfolioEvent("feed_reel_watch", `completed, ${secs}s (100%)`);
        return;
      }
      if (watched < 0.5 || watched - reported < 0.5) return;
      const total = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      const pct = total > 0 ? Math.min(100, Math.round((watched / total) * 100)) : 0;
      reported = watched;
      trackPortfolioEvent("feed_reel_watch", total > 0 ? `${fmtSecs(watched)} (${pct}%)` : fmtSecs(watched));
    };
    const onPlaying = () => {
      if (playSent) return;
      playSent = true;
      trackPortfolioEvent("feed_reel_play", "muted autoplay");
    };
    const onPause = () => {
      if (v && !v.ended) reportWatch(false);
    };
    const onEnded = () => reportWatch(true);
    const onHidden = () => {
      if (document.visibilityState === "hidden") reportWatch(false);
    };
    const onPageHide = () => reportWatch(false);
    const sample = window.setInterval(() => {
      if (!v) return;
      const now = v.currentTime;
      const dt = now - lastTime;
      lastTime = now;
      if (v.paused || v.ended || !inScreen || !onPage || document.visibilityState !== "visible") return;
      if (dt > 0 && dt < 2) watched += dt;
    }, 250);
    v?.addEventListener("playing", onPlaying);
    v?.addEventListener("pause", onPause);
    v?.addEventListener("ended", onEnded);
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);

    return () => {
      cancelAnimationFrame(raf);
      window.clearInterval(sample);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", onScroll);
      v?.removeEventListener("playing", onPlaying);
      v?.removeEventListener("pause", onPause);
      v?.removeEventListener("ended", onEnded);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
      ioReel?.disconnect();
      ioPage.disconnect();
    };
  }, []);

  return (
    <div ref={wrap} className="kit-wrap relative w-full">
      <style>{KIT_PHONE_CSS}</style>
      <div ref={stick} className="kit-stick flex flex-col items-center">
        <div className="kit-phone rounded-[42px] border border-[#181A1C]/15 bg-[#181A1C] p-[7px] shadow-[0_20px_50px_rgba(0,0,0,0.18)]">
          <div style={igFont} className="flex size-full flex-col overflow-hidden rounded-[36px] bg-white text-black antialiased">
          {/* Status bar */}
          <div className="flex shrink-0 items-center justify-between px-6 pt-3 pb-1 text-[11px] font-semibold">
            <span>9:41</span>
            <span className="h-[20px] w-[74px] rounded-full bg-black" />
            <span className="flex items-center gap-1">
              <svg viewBox="0 0 18 12" width="15" height="10" fill="currentColor" aria-hidden>
                <rect x="0" y="8" width="3" height="4" rx="0.7" />
                <rect x="5" y="5.5" width="3" height="6.5" rx="0.7" />
                <rect x="10" y="3" width="3" height="9" rx="0.7" />
                <rect x="15" y="0" width="3" height="12" rx="0.7" />
              </svg>
              <span className="relative h-[10px] w-[20px] rounded-[3px] border border-black/40 p-[1px]">
                <span className="block size-full rounded-[1.5px] bg-black" />
              </span>
            </span>
          </div>
          {/* Feed: driven by page scroll (transform on the track), not scrollable itself */}
          <div ref={feed} data-feed className="relative min-h-0 flex-1 overflow-hidden">
            <div ref={track} className="kit-track will-change-transform">
              {posts.map((p) => (
                <Post key={p.key} a={a} p={p} />
              ))}
            </div>
          </div>
          {/* Tab bar */}
          <div className="flex shrink-0 items-center justify-around border-t border-black/10 px-2 pt-2 pb-5">
            <Home />
            <Search />
            <Plus />
            <KitReelIcon />
            <span className="rounded-full ring-1 ring-black ring-offset-1">
              <Avatar a={a} size={20} />
            </span>
          </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Sizes come from --vhl, the viewport height locked in JS at load (svh as the
 * pre-hydration fallback) — iOS 26 Safari changes even svh with its toolbar. The pinned
 * stretch is --stretch of page scroll; the feed track moves with a
 * scroll-driven animation over exactly that stretch (JS fallback otherwise).
 * Range maths are anchored at "cover 100%" (wrapper bottom at viewport top),
 * so they don't depend on the live viewport height.
 */
const KIT_PHONE_CSS = `
.kit-wrap {
  --kh: var(--kit-header, 52px);
  --ph: min(760px, calc(var(--vhl, 100svh) - var(--kh) - 24px));
  --pw: min(88vw, calc(var(--ph) / 1.8));
  --phh: calc(var(--pw) * 1.8);
  --pin-top: calc(var(--kh) + (var(--vhl, 100svh) - var(--kh) - var(--phh)) / 2);
  --stretch: var(--feed-max, calc(var(--vhl, 100svh) * 1.6));
  height: calc(var(--phh) + var(--stretch));
  view-timeline: --kitfeed block;
}
.kit-stick { position: sticky; top: var(--pin-top); }
.kit-phone { width: var(--pw); height: var(--phh); }
@keyframes kitfeed {
  from { transform: translate3d(0, 0, 0); }
  to { transform: translate3d(0, calc(-1 * var(--feed-max, 0px)), 0); }
}
@supports (animation-timeline: view()) {
  .kit-track {
    animation: kitfeed linear both;
    animation-timeline: --kitfeed;
    animation-range: cover calc(100% - (var(--phh) + var(--stretch) + var(--pin-top))) cover calc(100% - (var(--pin-top) + var(--phh)));
  }
}
@media (prefers-reduced-motion: reduce) {
  .kit-wrap { height: auto; }
  .kit-stick { position: static; }
  .kit-track { animation: none !important; transform: none !important; }
}
`;
