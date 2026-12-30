"use client";

import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";
import { Check, Clapperboard, Copy, ExternalLink, Link2, RotateCcw, Search, X } from "lucide-react";
import {
  attachYouTubeLink,
  findBookingVideos,
  getBookingYouTube,
  ignoreYouTubeUpload,
  retryYouTubeUpload,
  type AdminYouTubeRow,
  type AdminYouTubeState,
} from "./youtubeActions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { BookingWithDetails } from "./BookedList";

function statusChip(row: AdminYouTubeRow): { label: string; className: string } {
  switch (row.status) {
    case "uploading": {
      const pct = row.sizeBytes > 0 ? Math.floor((row.uploadedBytes / row.sizeBytes) * 100) : 0;
      return { label: `Uploading ${pct}%`, className: "bg-blue-500/10 text-blue-700 dark:text-blue-300" };
    }
    case "uploaded":
      return { label: "On YouTube", className: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" };
    case "failed":
      return { label: "Failed", className: "bg-destructive/10 text-destructive" };
    case "ignored":
      return { label: "Skipped", className: "bg-muted text-muted-foreground" };
    default:
      return { label: "Pending", className: "bg-muted text-muted-foreground" };
  }
}

/**
 * The booking detail's YouTube rows (lib/youtube): each gallery video's
 * auto-upload — status, the link agents paste into the MLS, and the manual
 * levers (retry, skip, paste a link uploaded by hand, look for new videos).
 * Loads when the dialog opens; detection works even before YouTube is connected.
 */
export function YouTubeSection({ booking }: { booking: BookingWithDetails }) {
  const [state, setState] = useState<AdminYouTubeState | null>(null);
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    let live = true;
    getBookingYouTube(booking.id).then(
      (s) => live && setState(s),
      () => live && toast.error("Couldn't load YouTube uploads"),
    );
    return () => {
      live = false;
    };
  }, [booking.id]);

  const run = (action: () => Promise<AdminYouTubeState>, done?: string) => {
    startTransition(async () => {
      try {
        setState(await action());
        if (done) toast.success(done);
      } catch {
        toast.error("YouTube action failed");
      }
    });
  };

  return (
    <div className="border-t pt-3">
      <p className="text-xs text-muted-foreground mb-1.5 flex items-center gap-1.5">
        <Clapperboard className="size-3.5" />
        YouTube
      </p>
      {state && !state.configured && <p className="text-xs text-muted-foreground mb-1.5">Not connected — see Settings → YouTube</p>}
      {state && state.rows.length > 0 && (
        <div className="flex flex-col gap-2 mb-1.5">
          {state.rows.map((row) => (
            <YouTubeRow key={row.id} row={row} busy={isPending} run={run} onState={setState} />
          ))}
        </div>
      )}
      {state && state.rows.length === 0 && <p className="text-xs text-muted-foreground mb-1.5">No videos found in the gallery yet.</p>}
      <Button
        variant="ghost"
        size="xs"
        className="text-muted-foreground"
        disabled={isPending || !state}
        onClick={() => run(() => findBookingVideos(booking.id))}
      >
        <Search />
        {isPending ? "Working…" : "Find videos"}
      </Button>
    </div>
  );
}

function YouTubeRow({
  row,
  busy,
  run,
  onState,
}: {
  row: AdminYouTubeRow;
  busy: boolean;
  run: (action: () => Promise<AdminYouTubeState>, done?: string) => void;
  onState: (s: AdminYouTubeState) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSaving, startSaving] = useTransition();
  const chip = statusChip(row);

  const canRetry =
    row.status === "failed" ||
    ((row.status === "pending" || row.status === "uploading") && !!row.lastError) ||
    // Uploaded but locked private / thumbnail failed: Retry re-checks, never re-uploads.
    (row.status === "uploaded" && (row.thumbnailStatus === "failed" || !!row.lastError));
  const canSkip = (row.status === "pending" || row.status === "failed") && !row.youtubeUrl;
  const canPaste = !row.youtubeUrl && row.status !== "uploading";

  const copy = async () => {
    if (!row.youtubeUrl) return;
    await navigator.clipboard.writeText(row.youtubeUrl).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const attach = () => {
    setError(null);
    startSaving(async () => {
      const result = await attachYouTubeLink(row.id, url.trim());
      if ("error" in result) {
        setError(result.error);
        return;
      }
      onState(result);
      setPasting(false);
      setUrl("");
      toast.success("Link attached");
    });
  };

  return (
    <div className={cn("flex flex-col gap-1 text-sm", row.status === "ignored" && "opacity-60")}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-foreground/90">{row.fileName}</span>
        <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-xs font-medium", chip.className)}>{chip.label}</span>
      </div>

      {row.youtubeUrl && (
        <div className="flex items-center gap-1">
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{row.youtubeUrl.replace(/^https?:\/\//, "")}</span>
          <Button variant="ghost" size="xs" onClick={copy}>
            {copied ? <Check className="text-green-600" /> : <Copy />}
            {copied ? "Copied!" : "Copy"}
          </Button>
          <Button variant="ghost" size="xs" asChild>
            <a href={row.youtubeUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLink />
              Open
            </a>
          </Button>
        </div>
      )}

      {row.status === "uploaded" && !row.visibleToAgent && (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          Agents don&apos;t see it yet: YouTube reports it as {row.youtubePrivacy ?? "unknown"}
        </p>
      )}

      {row.lastError && row.status !== "ignored" && (
        <p className={cn("text-xs", row.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
          {row.errorKind === "quota" && row.status !== "failed" ? "Waiting for tomorrow's quota" : row.lastError}
        </p>
      )}

      {pasting && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-1.5">
            <Input
              autoFocus
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && url.trim() && attach()}
              placeholder="https://youtu.be/…"
              className="h-7 text-xs"
            />
            <Button size="xs" onClick={attach} disabled={isSaving || !url.trim()}>
              Save
            </Button>
            <Button variant="ghost" size="xs" onClick={() => setPasting(false)} disabled={isSaving}>
              Cancel
            </Button>
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
      )}

      {(canRetry || canSkip || (canPaste && !pasting)) && (
        <div className="flex items-center gap-1 -ml-2">
          {canRetry && (
            <Button variant="ghost" size="xs" className="text-muted-foreground" disabled={busy} onClick={() => run(() => retryYouTubeUpload(row.id), "Retrying")}>
              <RotateCcw />
              Retry
            </Button>
          )}
          {canSkip && (
            <Button variant="ghost" size="xs" className="text-muted-foreground" disabled={busy} onClick={() => run(() => ignoreYouTubeUpload(row.id), "Skipped")}>
              <X />
              Skip
            </Button>
          )}
          {canPaste && !pasting && (
            <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => setPasting(true)}>
              <Link2 />
              Paste link
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
