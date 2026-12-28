"use client";

import { useState } from "react";
import { Label } from "@/components/ui/label";
import type { KitPhotoPicks } from "@/db/schema";

const SLOTS: { key: keyof KitPhotoPicks; label: string }[] = [
  { key: "cover", label: "Cover" },
  { key: "page", label: "Just listed" },
  { key: "figure", label: "Collage" },
  { key: "inset", label: "Inset" },
  { key: "pending", label: "Pending" },
];

/** The launch kit's 5 photo slots, each tappable to swap in another listing photo. */
export function KitPhotoSlots({
  picks,
  photos,
  photos2,
  picking,
  failed,
  onChange,
  onRepick,
}: {
  picks: KitPhotoPicks | null;
  photos: string[];
  photos2: string[];
  picking: boolean;
  failed: boolean;
  onChange: (picks: KitPhotoPicks) => void;
  onRepick: () => void;
}) {
  const [open, setOpen] = useState<keyof KitPhotoPicks | null>(null);

  if (picking) return <p className="text-xs text-muted-foreground">Picking photos…</p>;
  if (!picks) {
    return (
      <div className="flex flex-col items-start gap-1">
        {failed && (
          <p className="text-xs text-muted-foreground">
            Couldn&apos;t pick photos — the page will use the listing&apos;s own order.
          </p>
        )}
        <button type="button" onClick={onRepick} className="text-xs underline underline-offset-2">
          Pick photos
        </button>
      </div>
    );
  }

  const choices = open === "pending" && photos2.length > 0 ? photos2 : photos;

  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex items-center gap-3">
        <Label>Kit photos</Label>
        <button type="button" onClick={onRepick} className="text-xs text-muted-foreground underline underline-offset-2">
          Re-pick with AI
        </button>
      </div>
      <div className="flex flex-wrap gap-2">
        {SLOTS.map((s) => (
          <button
            key={s.key}
            type="button"
            onClick={() => setOpen(open === s.key ? null : s.key)}
            className="flex w-16 flex-col items-center gap-1 text-[11px] text-muted-foreground"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={picks[s.key]}
              alt={s.label}
              className={`aspect-[4/5] w-16 rounded-md border object-cover ${open === s.key ? "ring-2 ring-foreground" : ""}`}
            />
            {s.label}
          </button>
        ))}
      </div>
      {open && (
        <div className="flex max-h-64 flex-wrap gap-1.5 overflow-y-auto rounded-md border p-2">
          {choices.length === 0 ? (
            <p className="text-xs text-muted-foreground">Re-pick with AI to load this listing&apos;s photos.</p>
          ) : (
            choices.map((url) => (
              <button
                key={url}
                type="button"
                onClick={() => {
                  onChange({ ...picks, [open]: url });
                  setOpen(null);
                }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={url}
                  alt=""
                  loading="lazy"
                  className={`aspect-[4/5] w-16 rounded border object-cover ${
                    picks[open] === url ? "ring-2 ring-foreground" : "opacity-80 hover:opacity-100"
                  }`}
                />
              </button>
            ))
          )}
        </div>
      )}
    </section>
  );
}
