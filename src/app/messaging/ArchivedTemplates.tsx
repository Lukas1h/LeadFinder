"use client";

import { useTransition } from "react";
import { toast } from "sonner";
import { ArchiveRestore } from "lucide-react";
import { unarchivePreset, unarchiveVariant } from "./actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export interface ArchivedItem {
  kind: "preset" | "variant";
  id: string;
  name: string;
  detail: string;
  body: string | null;
}

/**
 * The Messaging page's one collapsed list of archived templates and variants
 * (messagePresets.archivedAt / messagePresetVariants.archivedAt). Read-only:
 * the only thing to do here is bring one back.
 */
export function ArchivedTemplates({ items }: { items: ArchivedItem[] }) {
  return (
    <details className="group/archived">
      <summary className="text-lg font-semibold text-foreground cursor-pointer select-none w-fit">
        Archived ({items.length})
      </summary>
      <p className="text-sm text-muted-foreground mt-1">
        Hidden from the lists above, but kept because their sends are the contact history for those agents.
      </p>
      <div className="flex flex-col gap-2 mt-4">
        {items.map((item) => (
          <ArchivedRow key={`${item.kind}-${item.id}`} item={item} />
        ))}
      </div>
    </details>
  );
}

function ArchivedRow({ item }: { item: ArchivedItem }) {
  const [isPending, startTransition] = useTransition();

  const handleUnarchive = () => {
    startTransition(async () => {
      if (item.kind === "preset") await unarchivePreset(item.id);
      else await unarchiveVariant(item.id);
      toast.success(`Unarchived ${item.kind === "preset" ? "template" : "variant"} "${item.name}"`);
    });
  };

  return (
    <div className="rounded-lg border border-border/70 p-3 flex items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-sm font-medium text-foreground">{item.name}</span>
          <Badge variant="secondary">{item.kind === "preset" ? "Template" : "Variant"}</Badge>
          <span className="text-xs text-muted-foreground">{item.detail}</span>
        </div>
        {item.body && (
          <p className="text-sm text-muted-foreground mt-1 whitespace-pre-wrap line-clamp-2">{item.body}</p>
        )}
        {item.kind === "variant" && (
          <p className="text-xs text-muted-foreground/80 mt-1">
            Comes back switched off — enable it when you want it sent again.
          </p>
        )}
      </div>
      <Button variant="ghost" size="sm" onClick={handleUnarchive} disabled={isPending} className="shrink-0">
        <ArchiveRestore />
        Unarchive
      </Button>
    </div>
  );
}
