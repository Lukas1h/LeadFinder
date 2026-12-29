"use client";

import { useState } from "react";
import type { DashboardKitPost } from "@/lib/agentDashboardTypes";
import { Badge } from "@/components/ui/badge";
import { PostEditor } from "./PostEditor";

/** Posts (4:5) and stories (9:16) in their own grids; tap to edit. */
export function KitGrid({ token, mediaId, posts: initial, address }: { token: string; mediaId: string; posts: DashboardKitPost[]; address: string }) {
  const [posts, setPosts] = useState(initial);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const open = posts.find((p) => p.key === openKey) ?? null;

  return (
    <>
      <p className="mb-5 text-sm text-muted-foreground">Tap a post to change the words, copy the caption, or download it.</p>
      <div className="space-y-6">
        {(["post", "story"] as const).map((format) => {
          const group = posts.filter((p) => (p.format === "story" ? "story" : "post") === format);
          if (!group.length) return null;
          return (
            <div key={format}>
              <div className="mb-2.5 flex items-center gap-2">
                <h3 className="text-sm font-medium">{format === "story" ? "Stories" : "Posts"}</h3>
                <span className="text-xs text-muted-foreground">{group.length}</span>
              </div>
              <div
                className={`grid gap-2 sm:gap-3 ${format === "story" ? "grid-cols-3 sm:grid-cols-4 lg:grid-cols-6" : "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4"}`}
              >
                {group.map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => setOpenKey(p.key)}
                    className={`group relative w-full overflow-hidden rounded-md bg-muted ring-1 ring-foreground/5 transition hover:ring-foreground/20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${format === "story" ? "aspect-[9/16]" : "aspect-[4/5]"}`}
                    aria-label={`Edit ${p.key}`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- Blob image */}
                    <img src={p.imageUrl} alt="" loading="lazy" className="size-full object-cover transition-opacity group-hover:opacity-90" />
                    {p.edited && (
                      <Badge variant="outline" className="absolute top-1.5 left-1.5 rounded-md border-transparent bg-background/90 px-1.5 text-[10px] shadow-sm backdrop-blur">
                        Edited
                      </Badge>
                    )}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {open && (
        <PostEditor
          key={open.key}
          token={token}
          mediaId={mediaId}
          post={open}
          address={address}
          onClose={() => setOpenKey(null)}
          onSaved={(next) => setPosts((ps) => ps.map((p) => (p.key === next.key ? next : p)))}
        />
      )}
    </>
  );
}
