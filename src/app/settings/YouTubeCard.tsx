"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Clapperboard } from "lucide-react";
import { setYouTubePrivacy, type getYouTubeOverview } from "@/app/booked/youtubeActions";
import type { YouTubePrivacy } from "@/db/schema";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export type YouTubeOverview = Awaited<ReturnType<typeof getYouTubeOverview>>;

const PRIVACY_OPTIONS: [YouTubePrivacy, string][] = [
  ["unlisted", "Unlisted (recommended)"],
  ["public", "Public"],
  ["private", "Private"],
];

/**
 * Listing videos auto-upload from each booking's gallery to YouTube so agents
 * get a "Link for MLS" (lib/youtube). Connection status, the one-time OAuth
 * hand-off that yields YOUTUBE_REFRESH_TOKEN, upload privacy, and what failed.
 */
export function YouTubeCard({ overview }: { overview: YouTubeOverview | null }) {
  const [privacy, setPrivacy] = useState<YouTubePrivacy>(overview?.privacy ?? "unlisted");
  const [isPending, startTransition] = useTransition();

  if (!overview) {
    return (
      <Card className="p-4 mb-8 gap-3">
        <Header />
        <p className="text-sm text-muted-foreground">Couldn&apos;t load YouTube status.</p>
      </Card>
    );
  }

  const handlePrivacy = (value: string) => {
    const next = value as YouTubePrivacy;
    const prev = privacy;
    setPrivacy(next);
    startTransition(async () => {
      try {
        await setYouTubePrivacy(next);
        toast.success("YouTube privacy updated");
      } catch {
        setPrivacy(prev);
        toast.error("Couldn't update privacy");
      }
    });
  };

  const { counts } = overview;

  return (
    <Card className="p-4 mb-8 gap-3">
      <Header />

      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="text-sm">
          {overview.configured ? (
            <span className="text-emerald-700 dark:text-emerald-300 font-medium">Connected</span>
          ) : (
            <>
              <span className="text-muted-foreground font-medium">Not connected</span>
              {overview.missing.length > 0 && (
                <p className="text-xs text-muted-foreground mt-1">
                  Missing:{" "}
                  {overview.missing.map((name, i) => (
                    <span key={name}>
                      {i > 0 && ", "}
                      <code className="font-mono">{name}</code>
                    </span>
                  ))}
                </p>
              )}
            </>
          )}
        </div>
        {overview.canStartOAuth ? (
          <Button variant="outline" size="sm" asChild>
            <a href="/api/youtube/oauth/start">{overview.configured ? "Reconnect YouTube" : "Connect YouTube"}</a>
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground max-w-60">
            Set <code className="font-mono">YOUTUBE_CLIENT_ID</code> and <code className="font-mono">YOUTUBE_CLIENT_SECRET</code> first to connect.
          </p>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="youtube-privacy">Upload as</Label>
        <Select value={privacy} onValueChange={handlePrivacy} disabled={isPending}>
          <SelectTrigger id="youtube-privacy" className="w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PRIVACY_OPTIONS.map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <p className="text-sm text-muted-foreground">
        {counts.uploaded} uploaded · {counts.pending + counts.uploading} pending · {counts.failed} failed
      </p>

      {overview.failed.length > 0 && (
        <div className="flex flex-col gap-1 border-t pt-3">
          <p className="text-xs text-muted-foreground">Failed</p>
          {overview.failed.map((f) => (
            <p key={f.id} className="text-sm">
              <span className="text-foreground/90">{f.address}</span>
              <span className="text-muted-foreground"> · {f.fileName}</span>
              {f.lastError && <span className="text-destructive"> · {f.lastError}</span>}
            </p>
          ))}
        </div>
      )}
    </Card>
  );
}

function Header() {
  return (
    <div className="flex items-center gap-2">
      <Clapperboard className="size-4 text-muted-foreground" />
      <h2 className="font-semibold text-foreground text-sm">YouTube</h2>
    </div>
  );
}
