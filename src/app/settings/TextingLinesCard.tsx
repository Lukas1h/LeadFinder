"use client";

import { MessageSquare } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { LineDialog } from "@/app/markets/[key]/sections";
import type { LineRow } from "@/app/markets/data";

/**
 * Every texting line (imessage_lines) in one place, including ones no market
 * owns, with the same Edit dialog the market pages use plus a market picker.
 */
export function TextingLinesCard({ lines, markets }: { lines: LineRow[]; markets: { key: string; label: string }[] }) {
  const marketLabel = (key: string | null) => (key ? (markets.find((m) => m.key === key)?.label ?? key) : null);

  return (
    <Card className="p-4 mb-8 gap-3">
      <div className="flex items-center gap-2">
        <MessageSquare className="size-4 text-muted-foreground" />
        <h2 className="font-semibold text-foreground text-sm">Texting lines</h2>
      </div>
      {lines.length === 0 && <p className="text-sm text-muted-foreground">No lines yet.</p>}
      <div className="flex flex-col">
        {lines.map((l) => (
          <div key={l.id} className="flex items-center gap-2 py-2 border-b last:border-0 text-sm">
            <div className="flex-1 min-w-0 flex items-center gap-2 flex-wrap">
              <span className="font-medium tabular-nums">{l.phone}</span>
              {l.label && <span className="text-muted-foreground">{l.label}</span>}
              <Badge variant="outline">{marketLabel(l.marketKey) ?? "No market"}</Badge>
              {l.autoSend && <Badge variant="secondary">Auto-send</Badge>}
              {l.pausedReason && (
                <Badge variant="secondary" className="bg-amber-500/10 text-amber-700 dark:text-amber-300">
                  Paused
                </Badge>
              )}
            </div>
            <LineDialog line={l} markets={markets} />
          </div>
        ))}
      </div>
    </Card>
  );
}
