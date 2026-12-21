import { Suspense } from "react";
import { Plus, FlaskConical, Mail } from "lucide-react";
import { db } from "@/db";
import { and, eq, getTableColumns, isNotNull, isNull } from "drizzle-orm";
import { attachmentMetaSql } from "@/lib/attachments";
import { messagePresets, messagePresetVariants, imessageLines, PRESET_TYPES, type PresetCategory, type MessageChannel } from "@/db/schema";
import { PRESET_CATEGORY_LABELS, PRESET_CATEGORY_ORDER, presetCategory } from "@/lib/template/messages";
import { ensureDefaultPresets, ensureAiDraftPresets } from "@/app/messageActions";
import { ensureDefaultEmailPreset } from "@/app/composeEmailActions";
import { getMarkets } from "@/lib/marketsData";
import { computeVariantStats, computeMessagingStats, getRecentMessageSends } from "@/lib/messageStats";
import { PresetCard } from "./PresetCard";
import { PresetForm } from "./PresetForm";
import { ComposeEmailDialog } from "./ComposeEmailDialog";
import { MessagingStatsCard } from "./MessagingStatsCard";
import { GoalCard } from "./GoalCard";
import { computeGoalProgress } from "@/lib/goal";
import { MessageHistoryCard } from "./MessageHistoryCard";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { PresetsSkeleton } from "./loading";
import { ArchivedTemplates } from "./ArchivedTemplates";
import { AutoOutreachPanel } from "../AutoOutreachPanel";
import { getAutoOutreachStatus } from "@/lib/autoOutreach/status";
import { listPartsWithStats } from "./partActions";
import { PartsSection } from "./PartsSection";
import { PartNamesProvider } from "./PartNamesContext";

const { attachments: _files, ...presetColumnsWithoutFiles } = getTableColumns(messagePresets);

const CATEGORY_DESCRIPTIONS: Record<PresetCategory, string> = {
  outreach: "The first text or email to a cold agent.",
  outreach_follow_up: "Openers and pitches for following up with cold agents who never replied.",
  reply: "Sent after an agent answers: portfolio link, samples, auto-reply texts.",
  follow_up: "The Follow up page's suggested texts, one per feed.",
};

export default function MessagingPage() {
  return (
    <main className="max-w-3xl mx-auto w-full px-6 py-10">
      <Suspense fallback={<PresetsSkeleton />}>
        <MessagingContent />
      </Suspense>
    </main>
  );
}

async function MessagingContent() {
  // Deliberately NOT "use cache" — see the comment in src/app/page.tsx.

  await ensureDefaultPresets();
  await Promise.all(PRESET_TYPES.map((type) => ensureAiDraftPresets(type)));
  await ensureDefaultEmailPreset();

  const [
    storedPresets,
    variants,
    archivedPresets,
    archivedVariants,
    statsByVariant,
    messagingStats,
    recentSends,
    goal,
    mk,
    lineMarkets,
    parts,
  ] = await Promise.all([
    // Names and sizes only: the files themselves are megabytes per template,
    // and reading them on every page view used up the database's monthly
    // network allowance (2026-12-07).
    db
      .select({ ...presetColumnsWithoutFiles, attachments: attachmentMetaSql })
      .from(messagePresets)
      .where(isNull(messagePresets.archivedAt))
      .orderBy(messagePresets.createdAt),
    db
      .select()
      .from(messagePresetVariants)
      .where(isNull(messagePresetVariants.archivedAt))
      .orderBy(messagePresetVariants.createdAt),
    db
      .select({ id: messagePresets.id, name: messagePresets.name, channel: messagePresets.channel })
      .from(messagePresets)
      .where(isNotNull(messagePresets.archivedAt))
      .orderBy(messagePresets.createdAt),
    // Variants of an archived preset come back with the preset, so they're
    // listed there rather than as rows of their own.
    db
      .select({
        id: messagePresetVariants.id,
        label: messagePresetVariants.label,
        body: messagePresetVariants.body,
        presetName: messagePresets.name,
      })
      .from(messagePresetVariants)
      .innerJoin(messagePresets, eq(messagePresets.id, messagePresetVariants.presetId))
      .where(and(isNotNull(messagePresetVariants.archivedAt), isNull(messagePresets.archivedAt)))
      .orderBy(messagePresetVariants.createdAt),
    computeVariantStats(),
    computeMessagingStats(),
    getRecentMessageSends(),
    computeGoalProgress(),
    getMarkets(),
    // The Outreach tab opens with the same auto-outreach status panel the
    // Leads tab shows for a market: one per market that has an automated line.
    db
      .select({ marketKey: imessageLines.marketKey })
      .from(imessageLines)
      .orderBy(imessageLines.createdAt),
    listPartsWithStats(),
  ]);

  const automatedMarkets = [...new Set(lineMarkets.map((l) => l.marketKey).filter((key): key is string => !!key))];
  const autoOutreach = await Promise.all(automatedMarkets.map((key) => getAutoOutreachStatus(key)));

  // The cards only name the attachments; the bytes (megabytes of photos and
  // PDFs) have no business in the page.
  const presets = storedPresets.map((p) => ({
    ...p,
    attachments: p.attachments.map((a) => ({ id: a.id, filename: a.filename, contentType: a.contentType, market: a.market, content: "" })),
  }));

  const variantsByPreset: Record<string, typeof variants> = {};
  for (const v of variants) {
    (variantsByPreset[v.presetId] ??= []).push(v);
  }

  const smsPresets = presets.filter((p) => p.channel === "sms");
  const emailPresets = presets.filter((p) => p.channel === "email");
  // What an SMS template can offer as a quick action: a follow-up of either
  // channel, or a template made only to be one.
  const quickActionChoices = presets
    .filter((p) => !p.aiGenerated && !p.protected && p.enabled && (p.type === "follow_up" || p.quickActionOnly))
    .map((p) => ({ id: p.id, name: p.name, channel: p.channel }));
  // Every market, any status: a paused market's variants still show their
  // label, and the dropdown still lets a variant keep its market.
  const markets = mk.all.map((m) => ({ key: m.key, label: m.label }));
  // Hidden from the lists above, kept here read-only so their send history
  // (and the wording) isn't lost.
  const archivedItems = [
    ...archivedPresets.map((p) => ({
      kind: "preset" as const,
      id: p.id,
      name: p.name,
      detail: p.channel === "sms" ? "SMS template" : "Email template",
      body: null,
    })),
    ...archivedVariants.map((v) => ({
      kind: "variant" as const,
      id: v.id,
      name: v.label,
      detail: `Variant of ${v.presetName}`,
      body: v.body,
    })),
  ];

  const partNames = parts.filter((p) => !p.archived).map((p) => p.name);

  return (
    <PartNamesProvider names={partNames}>
      <header className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Messaging</h1>
          <p className="text-sm text-muted-foreground mt-1">
            How your texts and emails are doing, and the templates they send from.
          </p>
        </div>
        <ComposeEmailDialog
          trigger={
            <Button className="shrink-0">
              <Mail />
              Compose
            </Button>
          }
        />
      </header>

      <div className="flex flex-col gap-6 mb-8">
        {/* Same panel, loader and props as the Leads page, one per automated
            market: the Outreach tab opens with sending status instead of it
            being a Leads-page-only detail. */}
        {autoOutreach.map((status, i) =>
          status.line ? (
            <AutoOutreachPanel key={automatedMarkets[i]} status={status} marketLabel={mk.label(automatedMarkets[i])} />
          ) : null
        )}
        <GoalCard goal={goal} />
        <MessagingStatsCard stats={messagingStats} />
        <MessageHistoryCard sends={recentSends} />
      </div>

      <Separator className="mb-8" />

      <TemplateSection
        title="Texts"
        channel="sms"
        presets={smsPresets}
        variantsByPreset={variantsByPreset}
        statsByVariant={statsByVariant}
        quickActionChoices={quickActionChoices}
        markets={markets}
      />

      <Separator className="my-8" />

      <TemplateSection
        title="Emails"
        channel="email"
        presets={emailPresets}
        variantsByPreset={variantsByPreset}
        statsByVariant={statsByVariant}
        markets={markets}
      />

      <Separator className="my-8" />

      <PartsSection parts={parts} />

      {archivedItems.length > 0 && (
        <>
          <Separator className="my-8" />
          <ArchivedTemplates items={archivedItems} />
        </>
      )}
    </PartNamesProvider>
  );
}

function TemplateSection({
  title,
  channel,
  presets,
  variantsByPreset,
  statsByVariant,
  quickActionChoices,
  markets,
}: {
  title: string;
  channel: MessageChannel;
  presets: (typeof messagePresets.$inferSelect)[];
  variantsByPreset: Record<string, (typeof messagePresetVariants.$inferSelect)[]>;
  statsByVariant: Awaited<ReturnType<typeof computeVariantStats>>;
  /** For SMS presets' quick actions. */
  quickActionChoices?: { id: string; name: string; channel: MessageChannel }[];
  /** Every market (any status), for the variant "Market" dropdown and badges. */
  markets: { key: string; label: string }[];
}) {
  // Texts keep every category visible so a new category always has an add
  // button; emails only list the ones they actually use.
  const categories =
    channel === "sms"
      ? PRESET_CATEGORY_ORDER
      : PRESET_CATEGORY_ORDER.filter((category) => presets.some((p) => presetCategory(p) === category));

  return (
    <div>
      <h2 className="text-lg font-semibold text-foreground mb-1">{title}</h2>

      {presets.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-2 text-center py-10 text-muted-foreground">
          <FlaskConical className="size-8" />
          <p>No {title.toLowerCase()} yet — add one below to start A/B testing your outreach.</p>
        </div>
      )}

      {channel === "email" && (
        <div className="flex justify-end mb-3">
          <PresetForm
            defaultCategory="outreach"
            defaultChannel={channel}
            quickActionChoices={quickActionChoices}
            trigger={
              <Button variant="outline" size="sm">
                <Plus />
                Add template
              </Button>
            }
          />
        </div>
      )}

      {categories.map((category) => {
        const categoryPresets = presets
          .filter((p) => presetCategory(p) === category)
          .sort((a, b) => a.name.localeCompare(b.name));
        return (
          <section key={category} className="mb-8">
            <div className="flex items-center justify-between gap-4 mb-1">
              <h3 className="text-sm font-medium text-muted-foreground">{PRESET_CATEGORY_LABELS[category]}</h3>
              <PresetForm
                defaultCategory={category}
                defaultChannel={channel}
                quickActionChoices={quickActionChoices}
                trigger={
                  <Button variant="outline" size="sm">
                    <Plus />
                    Add template
                  </Button>
                }
              />
            </div>
            <p className="text-xs text-muted-foreground mb-3">{CATEGORY_DESCRIPTIONS[category]}</p>

            {categoryPresets.length === 0 ? (
              <p className="text-sm text-muted-foreground/70">No templates here yet.</p>
            ) : (
              <div className="flex flex-col gap-4">
                {categoryPresets.map((preset) => (
                  <PresetCard
                    key={preset.id}
                    preset={preset}
                    variants={variantsByPreset[preset.id] ?? []}
                    markets={markets}
                    statsByVariant={statsByVariant}
                    quickActionChoices={quickActionChoices}
                  />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
