"use client";

import { useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import type { VideoLink } from "@/lib/youtube/links";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * "Link for MLS" under a listing video: the video's YouTube URL (uploaded
 * automatically from the gallery, lib/youtube) with Copy and Open, or a muted
 * "preparing" line while the upload runs. `variant="gallery"` matches the
 * client gallery's own palette instead of the dashboard's theme.
 */
export function MlsLink({ link, variant = "dashboard" }: { link: VideoLink; variant?: "dashboard" | "gallery" }) {
  const [copied, setCopied] = useState(false);
  const gallery = variant === "gallery";
  const label = <span className={cn("shrink-0 text-xs font-medium", gallery ? "text-[#181A1C]/60" : "text-muted-foreground")}>Link for MLS</span>;

  if (link.state === "pending") {
    return (
      <div className={cn("flex items-center gap-2 text-xs", gallery ? "text-[#181A1C]/50" : "text-muted-foreground")}>
        {label}
        <span className="min-w-0 truncate">Preparing your YouTube link…</span>
      </div>
    );
  }

  const copy = async () => {
    await navigator.clipboard.writeText(link.url).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  if (gallery) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-[#181A1C]/10 px-3 py-1.5 text-sm">
        {label}
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-[#181A1C]/70">{link.url.replace(/^https?:\/\//, "")}</span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold hover:bg-[#F9F4F1] transition-colors"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          {copied ? "Copied" : "Copy"}
        </button>
        <a
          href={link.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold hover:bg-[#F9F4F1] transition-colors"
        >
          <ExternalLink className="size-3.5" />
          Open
        </a>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 rounded-md border px-2.5 py-1">
      {label}
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{link.url.replace(/^https?:\/\//, "")}</span>
      <Button variant="ghost" size="xs" onClick={copy}>
        {copied ? <Check /> : <Copy />} {copied ? "Copied" : "Copy"}
      </Button>
      <Button variant="ghost" size="xs" asChild>
        <a href={link.url} target="_blank" rel="noopener noreferrer">
          <ExternalLink /> Open
        </a>
      </Button>
    </div>
  );
}
