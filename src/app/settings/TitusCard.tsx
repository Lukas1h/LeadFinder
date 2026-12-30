"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { HandCoins } from "lucide-react";
import { saveTitusPayLink, type TitusOverview } from "./titusActions";
import { CopyableEmail } from "./CopyableEmail";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const MODE_LABEL = { api: "Hosted checkout (API)", link: "Financing link", off: "Off" } as const;

/**
 * Titus pay at close on the agent dashboard (lib/titus): which path is live,
 * which env vars are set (names only), the webhook to register in Titus, the
 * Financing link fallback, and the latest webhook events.
 */
export function TitusCard({ overview }: { overview: TitusOverview | null }) {
  const [link, setLink] = useState(overview?.status.payLink ?? "");
  const [isPending, startTransition] = useTransition();

  if (!overview) {
    return (
      <Card className="p-4 mb-8 gap-3">
        <Header />
        <p className="text-sm text-muted-foreground">Couldn&apos;t load Titus status.</p>
      </Card>
    );
  }

  const { status, webhookUrl, events, openCheckouts } = overview;
  const fromEnv = status.payLinkSource === "env";

  const handleSave = () => {
    startTransition(async () => {
      try {
        await saveTitusPayLink(link);
        toast.success(link.trim() ? "Financing link saved" : "Financing link cleared");
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Couldn't save the link");
      }
    });
  };

  return (
    <Card className="p-4 mb-8 gap-3">
      <Header />

      <div className="text-sm">
        <span className={status.mode === "off" ? "text-muted-foreground font-medium" : "text-emerald-700 dark:text-emerald-300 font-medium"}>
          {MODE_LABEL[status.mode]}
        </span>
        {status.mode === "api" && openCheckouts > 0 && (
          <span className="text-muted-foreground"> · {openCheckouts} open checkout{openCheckouts === 1 ? "" : "s"}</span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <Chip name="TITUS_API_KEY" set={status.apiKeySet} />
        <Chip name="TITUS_WEBHOOK_SECRET" set={status.webhookSecretSet} />
        <Chip name="TITUS_API_BASE_URL" set={!!status.baseUrl} />
        {status.environment && <span className="text-muted-foreground">· {status.environment}</span>}
      </div>

      <div className="flex flex-col gap-1.5">
        <Label>Webhook URL</Label>
        <CopyableEmail email={webhookUrl} />
        <p className="text-xs text-muted-foreground">
          Event: <code className="font-mono">checkout.updated</code> (+ loan application under review / approved / declined)
        </p>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="titus-pay-link">Financing link</Label>
        <div className="flex gap-2">
          <Input
            id="titus-pay-link"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://www.gotitus.com/pay/…"
            disabled={fromEnv || isPending}
            className="min-w-0 flex-1"
          />
          {!fromEnv && (
            <Button variant="outline" onClick={handleSave} disabled={isPending}>
              Save
            </Button>
          )}
        </div>
        {fromEnv && (
          <p className="text-xs text-muted-foreground">
            Set by <code className="font-mono">TITUS_PAY_LINK</code>; change it in Vercel.
          </p>
        )}
        {status.shortCode && (
          <p className="text-xs text-muted-foreground">
            Short code: <code className="font-mono text-foreground/90">{status.shortCode}</code>
          </p>
        )}
      </div>

      {events.length > 0 && (
        <div className="flex flex-col gap-1 border-t pt-3">
          <p className="text-xs text-muted-foreground">Last events</p>
          {events.map((e) => (
            <p key={e.id} className="text-sm">
              <span className="text-foreground/90">{e.type}</span>
              {e.status && <span className="text-muted-foreground"> ({e.status})</span>}
              {e.address && <span className="text-muted-foreground"> · {e.address}</span>}
              <span className="text-muted-foreground"> · {formatTime(e.receivedAt)}</span>
            </p>
          ))}
        </div>
      )}
    </Card>
  );
}

function Chip({ name, set }: { name: string; set: boolean }) {
  return (
    <span
      className={`rounded-md border px-1.5 py-0.5 font-mono ${
        set ? "border-emerald-600/30 text-emerald-700 dark:text-emerald-300" : "border-dashed text-muted-foreground"
      }`}
    >
      {name} {set ? "set" : "missing"}
    </span>
  );
}

function formatTime(d: string | Date) {
  return new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function Header() {
  return (
    <div className="flex items-center gap-2">
      <HandCoins className="size-4 text-muted-foreground" />
      <h2 className="font-semibold text-foreground text-sm">Titus pay at close</h2>
    </div>
  );
}
