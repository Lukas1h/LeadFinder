"use client";

import { useRef, useState } from "react";
import type { AgentPagePhoto } from "@/lib/agentPage";

/** Horizontal swipe carousel of photo slides, each a grid 3 rows tall. Native scroll-snap. */
function Carousel({ photos, cols, className }: { photos: AgentPagePhoto[]; cols: number; className: string }) {
  const per = cols * 3;
  const slides: AgentPagePhoto[][] = [];
  for (let i = 0; i < photos.length; i += per) slides.push(photos.slice(i, i + per));
  const ref = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(0);

  return (
    <div className={className}>
      <div
        ref={ref}
        data-track-scroll="gallery_scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          setPage(Math.round(el.scrollLeft / Math.max(1, el.clientWidth)));
        }}
        className="flex snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {slides.map((s, i) => (
          <div
            key={i}
            className="grid w-full shrink-0 snap-start snap-always content-start gap-2 sm:gap-3"
            style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
          >
            {s.map((p) => (
              // eslint-disable-next-line @next/next/no-img-element -- static sample photo
              <img key={p.key} src={p.src} alt={p.alt} loading="lazy" className="aspect-[3/2] w-full bg-[#F9F4F1] object-cover" />
            ))}
          </div>
        ))}
      </div>
      {slides.length > 1 && (
        <div className="mt-4 flex justify-center gap-1">
          {slides.map((_, i) => (
            <button
              key={i}
              type="button"
              aria-label={`Photos page ${i + 1}`}
              onClick={() => ref.current?.scrollTo({ left: i * ref.current.clientWidth, behavior: "smooth" })}
              className="flex size-6 items-center justify-center"
            >
              <span className={`size-1.5 rounded-full ${i === page ? "bg-[#181A1C]" : "bg-[#181A1C]/20"}`} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function KitGallery({ photos }: { photos: AgentPagePhoto[] }) {
  return (
    <div data-section="photos">
      <Carousel photos={photos} cols={2} className="lg:hidden" />
      <Carousel photos={photos} cols={3} className="hidden lg:block" />
    </div>
  );
}
