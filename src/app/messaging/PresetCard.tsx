"use client";

import { useTransition } from "react";
import { toast } from "sonner";
import { Pencil, Trash2, Plus, Archive, ArchiveRestore, Sparkles } from "lucide-react";
import type { MessagePreset, MessagePresetVariant, MessageChannel } from "@/db/schema";
import type { VariantStats } from "@/lib/messageStats";
import { archiveVariant, deletePreset, togglePreset, deleteVariant, toggleVariant } from "./actions";
import { PresetForm } from "./PresetForm";
import { VariantForm } from "./VariantForm";
import { AttachmentManager } from "./AttachmentManager";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { presetSections } from "@/lib/presetSections";
import { variantMessages } from "@/lib/template/messages";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

const SECTION_NAMES: Record<string, string> = {
  photo: "photo opportunities",
  video: "video opportunities",
  backup: "backup opportunities",
  texted: "texted before",
  unlikely: "unlikely matches",
  near: "near your shoots",
  new_agent: "newly licensed agents",
};

function formatCriteria(preset: MessagePreset): string | null {
  const parts: string[] = [];
  const sections = presetSections(preset.leadSection);
  if (sections.length > 0) parts.push(sections.map((s) => SECTION_NAMES[s] ?? s).join(" or "));
  if (preset.comingSoon != null) parts.push(preset.comingSoon ? "coming soon only" : "not coming soon");
  if (preset.sitting != null) parts.push(preset.sitting ? "price cut or 30+ days" : "fresh listings");
  if (preset.minScore != null || preset.maxScore != null) {
    parts.push(`score ${preset.minScore ?? 1}–${preset.maxScore ?? 10}`);
  }
  if (preset.minPrice != null || preset.maxPrice != null) {
    const min = preset.minPrice != null ? `$${preset.minPrice.toLocaleString()}` : "$0";
    const max = preset.maxPrice != null ? `$${preset.maxPrice.toLocaleString()}` : "+";
    parts.push(`price ${min}–${max}`);
  }
  if (preset.maxListingAgeDays != null) {
    parts.push(`≤${preset.maxListingAgeDays}d old`);
  }
  if (preset.minPhotoCount != null || preset.maxPhotoCount != null) {
    parts.push(`${preset.minPhotoCount ?? 0}–${preset.maxPhotoCount ?? "∞"} photos`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function rate(n: number, total: number): string {
  if (total === 0) return "—";
  return `${Math.round((n / total) * 100)}%`;
}

function AgentBucketLine({
  label,
  bucket,
}: {
  label: string;
  bucket: { sent: number; booked: number };
}) {
  if (bucket.sent === 0) return null;
  return (
    <p>
      {label}: {bucket.sent} sent, {rate(bucket.booked, bucket.sent)} booked
    </p>
  );
}

function sumStats(list: VariantStats[]): VariantStats {
  const total: VariantStats = {
    sent: 0,
    responded: 0,
    quoted: 0,
    booked: 0,
    declined: 0,
    revenue: 0,
    newAgent: { sent: 0, booked: 0 },
    repeatAgent: { sent: 0, booked: 0 },
  };
  for (const s of list) {
    total.sent += s.sent;
    total.responded += s.responded;
    total.quoted += s.quoted;
    total.booked += s.booked;
    total.declined += s.declined;
    total.revenue += s.revenue;
    total.newAgent.sent += s.newAgent.sent;
    total.newAgent.booked += s.newAgent.booked;
    total.repeatAgent.sent += s.repeatAgent.sent;
    total.repeatAgent.booked += s.repeatAgent.booked;
  }
  return total;
}

function StatsSummary({ stats }: { stats: VariantStats }) {
  return (
    <>
      <div className="flex flex-wrap gap-2 mt-2">
        <Badge variant="secondary">{stats.sent} sent</Badge>
        <Badge variant="secondary">{rate(stats.responded, stats.sent)} responded</Badge>
        <Badge variant="secondary">{rate(stats.booked, stats.sent)} booked</Badge>
      </div>

      {stats.sent > 0 && (
        <details className="mt-2 group/stats">
          <summary className="text-xs text-muted-foreground cursor-pointer select-none w-fit">
            More stats
          </summary>
          <div className="text-xs text-muted-foreground mt-1.5 flex flex-col gap-0.5">
            <p>
              {stats.responded} responded · {stats.quoted} quoted · {stats.declined} declined (
              {rate(stats.declined, stats.sent)})
            </p>
            {stats.revenue > 0 && <p>${stats.revenue.toLocaleString()} total booked</p>}
            <AgentBucketLine label="New agents" bucket={stats.newAgent} />
            <AgentBucketLine label="Repeat agents" bucket={stats.repeatAgent} />
          </div>
        </details>
      )}
    </>
  );
}

function VariantRow({
  variant,
  channel,
  markets,
  stats,
}: {
  variant: MessagePresetVariant;
  channel: MessageChannel;
  markets: { key: string; label: string }[];
  stats: VariantStats;
}) {
  const [isPending, startTransition] = useTransition();

  const handleArchive = () => {
    startTransition(async () => {
      await archiveVariant(variant.id);
      toast.success(`Archived "${variant.label}"`);
    });
  };

  const handleRestore = () => {
    startTransition(() => toggleVariant(variant.id, true));
  };

  const handleDelete = () => {
    startTransition(async () => {
      const result = await deleteVariant(variant.id);
      if (result.error) {
        toast.error(result.error);
        return;
      }
      // A variant with sends is archived instead of deleted, so its stats stay.
      toast.success(result.archived ? `Archived "${variant.label}"` : `Deleted "${variant.label}"`);
    });
  };

  return (
    <div className="border-t border-border/70 py-3 first:border-t-0 first:pt-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-foreground">{variant.label}</span>
            {variant.market && (
              <Badge variant="outline" title="Only sent to listings in this market">
                {markets.find((m) => m.key === variant.market)?.label ?? variant.market} only
              </Badge>
            )}
            {variant.weight !== 1 && (
              <Badge variant="outline" title="Share of the rotation next to the other variants">
                Weight {variant.weight}
              </Badge>
            )}
            {!variant.enabled && (
              <span className="text-xs text-muted-foreground">(disabled)</span>
            )}
          </div>
          <div className="flex flex-col gap-1.5 mt-1">
            {variantMessages(variant).map((message, index) => (
              <p key={index} className="text-sm text-muted-foreground whitespace-pre-wrap line-clamp-3">
                {message}
              </p>
            ))}
          </div>

          <StatsSummary stats={stats} />
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <VariantForm
            presetId={variant.presetId}
            variant={variant}
            channel={channel}
            markets={markets}
            trigger={
              <Button variant="ghost" size="icon">
                <Pencil />
                <span className="sr-only">Edit variant</span>
              </Button>
            }
          />

          {!variant.enabled ? (
            <Button variant="ghost" size="icon" onClick={handleRestore} disabled={isPending}>
              <ArchiveRestore />
              <span className="sr-only">Enable variant</span>
            </Button>
          ) : stats.sent > 0 ? (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="ghost" size="icon" className="text-muted-foreground">
                  <Archive />
                  <span className="sr-only">Archive variant</span>
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Archive &ldquo;{variant.label}&rdquo;?</AlertDialogTitle>
                  <AlertDialogDescription>
                    It has send history, so it can&rsquo;t be deleted. Archiving stops it from being
                    picked for future sends but keeps its stats.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={handleArchive}>Archive</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="ghost" size="icon" className="text-muted-foreground">
                  <Trash2 />
                  <span className="sr-only">Delete variant</span>
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete &ldquo;{variant.label}&rdquo;?</AlertDialogTitle>
                  <AlertDialogDescription>
                    It hasn&rsquo;t been sent yet — deleting it is safe.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={handleDelete}>Delete</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
      </div>
    </div>
  );
}

export function PresetCard({
  preset,
  variants,
  markets,
  statsByVariant,
  quickActionChoices = [],
}: {
  preset: MessagePreset;
  variants: MessagePresetVariant[];
  /** Every market (any status), for the variant "Market" dropdown and badges. */
  markets: { key: string; label: string }[];
  statsByVariant: Record<string, VariantStats>;
  quickActionChoices?: { id: string; name: string; channel: MessagePreset["channel"] }[];
}) {
  const [isPending, startTransition] = useTransition();

  const emptyStats: VariantStats = {
    sent: 0,
    responded: 0,
    quoted: 0,
    booked: 0,
    declined: 0,
    revenue: 0,
    newAgent: { sent: 0, booked: 0 },
    repeatAgent: { sent: 0, booked: 0 },
  };
  const totalSent = variants.reduce((sum, v) => sum + (statsByVariant[v.id]?.sent ?? 0), 0);

  const handleToggle = (checked: boolean) => {
    startTransition(() => togglePreset(preset.id, checked));
  };

  const handleDelete = () => {
    startTransition(async () => {
      const result = await deletePreset(preset.id);
      if (result.error) {
        toast.error(result.error);
        return;
      }
      toast.success(result.archived ? `Removed ${preset.name} (send history kept)` : `Deleted ${preset.name}`);
    });
  };

  return (
    <Card className="p-4 gap-3">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="font-semibold text-foreground">{preset.name}</h3>
            {preset.aiGenerated && (
              <Badge variant="secondary" className="gap-1">
                <Sparkles className="size-3" />
                AI
              </Badge>
            )}
            {preset.protected && <Badge variant="secondary">Built-in</Badge>}
            {!preset.enabled && <span className="text-xs text-muted-foreground">(disabled)</span>}
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            {preset.aiGenerated
              ? `${totalSent} sent total`
              : `${variants.length} variant${variants.length === 1 ? "" : "s"} · ${totalSent} sent total`}
          </p>
          {preset.aiGenerated ? (
            <p className="text-xs text-muted-foreground/80 mt-0.5">
              Drafted fresh per listing from its photo score, details, and the agent&rsquo;s
              relationship status — recommended by default when enabled.
            </p>
          ) : (
            formatCriteria(preset) && (
              <p className="text-xs text-muted-foreground/80 mt-0.5">
                Recommended for: {formatCriteria(preset)}
              </p>
            )
          )}
          {!preset.pitchesListing && (
            <p className="text-xs text-muted-foreground/80 mt-0.5">About you: the listing is just the reason</p>
          )}
          {preset.quickActionPresetIds.length > 0 && (
            <p className="text-xs text-muted-foreground/80 mt-0.5">
              Quick actions:{" "}
              {preset.quickActionPresetIds
                .map((id) => quickActionChoices.find((t) => t.id === id)?.name)
                .filter(Boolean)
                .join(", ") || "none that still exist"}
            </p>
          )}
          {preset.quickActionOnly && (
            <p className="text-xs text-muted-foreground/80 mt-0.5">Only a quick action: not in the send dialogs</p>
          )}
          {!preset.aiGenerated && (preset.channel === "email" || preset.quickActionOnly || preset.attachments.length > 0) && (
            <div className="mt-2">
              <AttachmentManager presetId={preset.id} attachments={preset.attachments} />
              {preset.channel === "sms" && preset.attachments.length > 0 && (
                <p className="text-xs text-muted-foreground/80 mt-1">
                  Files on a text only go out from the iPhone app.
                </p>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <Switch checked={preset.enabled} onCheckedChange={handleToggle} disabled={isPending} />
          {/* The SMS AI draft is editable too, for its second message and follow-up email. */}
          {(!preset.aiGenerated || preset.channel === "sms") && (
            <PresetForm
              preset={preset}
              quickActionChoices={quickActionChoices}
              trigger={
                <Button variant="ghost" size="icon">
                  <Pencil />
                  <span className="sr-only">Edit</span>
                </Button>
              }
            />
          )}
          {!preset.protected && (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="ghost" size="icon" className="text-muted-foreground">
                <Trash2 />
                <span className="sr-only">Delete</span>
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete &ldquo;{preset.name}&rdquo;?</AlertDialogTitle>
                <AlertDialogDescription>
                  {totalSent > 0
                    ? "It disappears from this page, but its send history is kept so those agents still show as contacted."
                    : "This preset hasn't been sent yet — deleting it is safe."}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={handleDelete}>Delete</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          )}
        </div>
      </div>

      <div className="bg-muted/30 rounded-lg border-l-2 border-border pl-3 pr-2 py-1">
        {variants.length === 0 ? (
          <p className="text-sm text-muted-foreground/70 py-2">
            {preset.aiGenerated
              ? "Nothing sent yet — each send drafts and logs its own one-off variant here."
              : "No variants yet."}
          </p>
        ) : preset.aiGenerated ? (
          // Each AI send is its own one-off variant, so per-variant stats
          // are all 1-sent rows — show them combined, drafts folded away.
          <div className="py-3">
            <span className="text-sm font-medium text-foreground">All AI drafts combined</span>
            <StatsSummary stats={sumStats(variants.map((v) => statsByVariant[v.id] ?? emptyStats))} />
            <details className="mt-3 group/drafts">
              <summary className="text-xs text-muted-foreground cursor-pointer select-none w-fit">
                Individual drafts ({variants.length})
              </summary>
              <div className="mt-2">
                {variants.map((variant) => (
                  <VariantRow
                    key={variant.id}
                    variant={variant}
                    channel={preset.channel}
                    markets={markets}
                    stats={statsByVariant[variant.id] ?? emptyStats}
                  />
                ))}
              </div>
            </details>
          </div>
        ) : (
          variants.map((variant) => (
            <VariantRow
              key={variant.id}
              variant={variant}
              channel={preset.channel}
              markets={markets}
              stats={statsByVariant[variant.id] ?? emptyStats}
            />
          ))
        )}
      </div>

      {!preset.aiGenerated && (
        <VariantForm
          presetId={preset.id}
          channel={preset.channel}
          markets={markets}
          trigger={
            <Button variant="outline" size="sm" className="self-start">
              <Plus />
              Add variant
            </Button>
          }
        />
      )}
    </Card>
  );
}
