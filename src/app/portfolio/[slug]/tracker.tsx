"use client";

import { useEffect } from "react";
import { PORTFOLIO_TRACK_EVENT } from "./trackerEvent";

/** How often running totals are re-sent while the page is open, so a killed tab still leaves most of its visit behind. */
const FLUSH_EVERY_MS = 15_000;

/**
 * Records one visit to the agent page for Lukas's activity view
 * (/portfolio-links/[id]): seconds the tab is visible, how far down they
 * scroll, seconds each section (any element with data-section) sits in the
 * middle of the screen, every tap on something marked data-track (with
 * data-track-detail saying which one), sideways row depth (data-track-scroll),
 * and interactions components measure themselves (the launch-kit's feed
 * carousels and reel), handed over as PORTFOLIO_TRACK_EVENT. Reports to
 * /api/portfolio/[slug]/track.
 */
export function PageTracker({ slug }: { slug: string }) {
  useEffect(() => {
    const url = `/api/portfolio/${slug}/track`;
    const session = crypto.randomUUID();
    const screenSize = `${window.screen.width}x${window.screen.height}`;
    const sections: Record<string, number> = {};
    const inView = new Set<string>();
    let activeSeconds = 0;
    let maxScroll = 0;
    let pending: { event: string; detail?: string }[] = [];
    let dirty = true;

    const payload = () => {
      const body = JSON.stringify({ session, screen: screenSize, activeSeconds, maxScroll, sections, events: pending });
      pending = [];
      dirty = false;
      return body;
    };
    // fetch with keepalive survives the page being left (the vCard download, the sms: link).
    const send = () => fetch(url, { method: "POST", body: payload(), keepalive: true, headers: { "Content-Type": "text/plain" } }).catch(() => {});
    const beacon = () => {
      if (!navigator.sendBeacon?.(url, new Blob([payload()], { type: "text/plain" }))) send();
    };

    const measureScroll = () => {
      const doc = document.documentElement;
      const pct = Math.round(((window.scrollY + window.innerHeight) / Math.max(1, doc.scrollHeight)) * 100);
      if (pct > maxScroll) {
        maxScroll = Math.min(100, pct);
        dirty = true;
      }
    };

    // "Seen" = crossing the middle tenth of the screen, which works the same for a short tile row and a tall photo grid.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const name = (e.target as HTMLElement).dataset.section;
          if (!name) continue;
          if (e.isIntersecting) inView.add(name);
          else inView.delete(name);
        }
      },
      { rootMargin: "-45% 0px -45% 0px" }
    );
    document.querySelectorAll<HTMLElement>("[data-section]").forEach((el) => observer.observe(el));

    const tick = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      activeSeconds++;
      for (const name of inView) sections[name] = (sections[name] ?? 0) + 1;
      dirty = true;
    }, 1000);
    const flush = window.setInterval(() => dirty && document.visibilityState === "visible" && send(), FLUSH_EVERY_MS);

    const onClick = (e: MouseEvent) => {
      const el = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-track]");
      if (!el?.dataset.track) return;
      pending.push({ event: el.dataset.track, detail: el.dataset.trackDetail });
      send();
    };
    // A sideways row marked data-track-scroll (reviews, gallery, launch-kit
    // posts/stories): one event the first time each further card comes into
    // view, detail "2 of 3". A child can name its own event with
    // data-track-scroll-event (the kit row mixes posts and stories), in which
    // case each name counts and reports only its own cards.
    const reached = new Map<HTMLElement, Map<string, number>>();
    const rowGroups = (row: HTMLElement, name: string) => {
      const groups = new Map<string, HTMLElement[]>();
      for (const card of Array.from(row.children)) {
        if (!(card instanceof HTMLElement)) continue;
        const event = card.dataset.trackScrollEvent || name;
        const group = groups.get(event);
        if (group) group.push(card);
        else groups.set(event, [card]);
      }
      return groups;
    };
    const seenIn = (row: HTMLElement, group: HTMLElement[]) => {
      const right = row.getBoundingClientRect().right;
      return group.filter((c) => c.getBoundingClientRect().left + c.offsetWidth / 2 <= right).length;
    };
    // Remember what each visible row already shows at load, so only cards swiped
    // further into view count (a hidden lg/mobile duplicate seeds nothing).
    document.querySelectorAll<HTMLElement>("[data-track-scroll]").forEach((row) => {
      const name = row.dataset.trackScroll;
      if (!name || row.clientWidth === 0) return;
      const counts = new Map<string, number>();
      for (const [event, group] of rowGroups(row, name)) counts.set(event, seenIn(row, group));
      reached.set(row, counts);
    });
    const onRowScroll = (e: Event) => {
      const row = e.target instanceof HTMLElement ? e.target : null;
      const name = row?.dataset.trackScroll;
      if (!row || !name) return;
      let rowReached = reached.get(row);
      if (!rowReached) {
        rowReached = new Map();
        reached.set(row, rowReached);
      }
      for (const [event, group] of rowGroups(row, name)) {
        const seen = seenIn(row, group);
        if (seen <= (rowReached.get(event) ?? 1)) continue;
        rowReached.set(event, seen);
        pending.push({ event, detail: `${seen} of ${group.length}` });
        dirty = true;
      }
    };
    // Components that measure an interaction themselves (the feed's carousels
    // and reel) hand it over as a PORTFOLIO_TRACK_EVENT window event.
    const onTrackEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ event?: unknown; detail?: unknown }>).detail;
      if (!detail || typeof detail.event !== "string" || !detail.event) return;
      pending.push({ event: detail.event, detail: typeof detail.detail === "string" ? detail.detail : undefined });
      send();
    };
    const onHide = () => document.visibilityState === "hidden" && beacon();

    measureScroll();
    send();
    window.addEventListener("scroll", measureScroll, { passive: true });
    document.addEventListener("click", onClick, true);
    document.addEventListener("scroll", onRowScroll, { capture: true, passive: true });
    window.addEventListener(PORTFOLIO_TRACK_EVENT, onTrackEvent);
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", beacon);
    return () => {
      observer.disconnect();
      window.clearInterval(tick);
      window.clearInterval(flush);
      window.removeEventListener("scroll", measureScroll);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("scroll", onRowScroll, true);
      window.removeEventListener(PORTFOLIO_TRACK_EVENT, onTrackEvent);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", beacon);
    };
  }, [slug]);

  return null;
}
