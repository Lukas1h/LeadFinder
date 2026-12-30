import { Suspense } from "react";
import { Plus, MapPinned } from "lucide-react";
import { db } from "@/db";
import { searchSources } from "@/db/schema";
import { desc } from "drizzle-orm";
import { fetchAccountUsage } from "@/lib/zillapi";
import { getFollowUpAfterDays } from "@/lib/settings";
import { listMailboxes } from "@/lib/emailAccounts";
import { authGateEnabled } from "@/lib/adminSession";
import { signOut } from "@/app/login/actions";
import { SourceCard } from "./SourceCard";
import { SourceForm } from "./SourceForm";
import { EmailSourceCard } from "./EmailSourceCard";
import { EmailAccountsCard } from "./EmailAccountsCard";
import { NotificationsCard } from "./NotificationsCard";
import { FollowUpSettingsCard } from "./FollowUpSettingsCard";
import { YouTubeCard } from "./YouTubeCard";
import { TitusCard } from "./TitusCard";
import { getYouTubeOverview } from "@/app/booked/youtubeActions";
import { getTitusOverview } from "./titusActions";
import { BuilderBrokersCard } from "./BuilderBrokersCard";
import { listBuilderBrokerRows } from "@/lib/builderBrokers";
import { ImportShortcutCard } from "./ImportShortcutCard";
import { TextingLinesCard } from "./TextingLinesCard";
import { loadLines } from "@/app/markets/data";
import { getMarkets } from "@/lib/marketsData";
import { Button } from "@/components/ui/button";
import { SettingsSkeleton } from "./loading";

export default function SettingsPage() {
  return (
    <main className="max-w-3xl mx-auto w-full px-6 py-10">
      <Suspense fallback={<SettingsSkeleton />}>
        <SettingsContent />
      </Suspense>
    </main>
  );
}

async function SettingsContent() {
  // Deliberately NOT "use cache" — see the comment in src/app/page.tsx.

  const inboxAddress = process.env.AGENTMAIL_INBOX_ADDRESS ?? null;
  // Only shown in the accounts card so the fallback is visible when every
  // account has been deleted — otherwise the env vars would silently take over
  // and Lukas would have no idea which address outreach was leaving from.
  const envSenderEmail = process.env.ICLOUD_EMAIL ?? null;
  // Independent of each other, so run them concurrently instead of paying
  // for a DB round trip followed by a separate Zillapi round trip.
  const [sources, usage, followUpAfterDays, mailboxes, lines, mk, builderBrokers, youtube, titus] = await Promise.all([
    db.select().from(searchSources).orderBy(desc(searchSources.createdAt)),
    fetchAccountUsage(),
    getFollowUpAfterDays(),
    listMailboxes(),
    loadLines(),
    getMarkets(),
    listBuilderBrokerRows(),
    // Never lets a YouTube problem take Settings down.
    getYouTubeOverview().catch(() => null),
    getTitusOverview().catch(() => null),
  ]);

  const totalCount = sources.length + (inboxAddress ? 1 : 0);

  return (
    <>
      <header className="mb-6 flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Settings</h1>

        </div>
        <div className="flex items-center gap-3">
          {usage && (
            <div className="text-xs text-muted-foreground text-right leading-tight">
              <div className="font-medium text-foreground">
                {usage.creditsBalance.toLocaleString()} / {usage.creditsPerCycle.toLocaleString()}
              </div>
              <div>Zillapi credits left</div>
            </div>
          )}

        </div>
      </header>

      <NotificationsCard />

      <EmailAccountsCard accounts={mailboxes} envFallbackEmail={envSenderEmail} />

      <FollowUpSettingsCard followUpAfterDays={followUpAfterDays} />

      <YouTubeCard overview={youtube} />

      <TitusCard overview={titus} />

      <BuilderBrokersCard brokers={builderBrokers} />

      <TextingLinesCard lines={lines} markets={mk.all.map((m) => ({ key: m.key, label: m.label }))} />

      <header className="mb-4 flex items-end justify-between gap-4 flex-wrap">
        <h2 className="text-xl font-semibold tracking-tight text-foreground -mb-2">Sources</h2>
        <div className="flex items-center gap-3">

          <SourceForm
            trigger={
              <Button>
                <Plus />
                Add source
              </Button>
            }
          />
        </div>
      </header>

      <ImportShortcutCard />

      {totalCount === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 text-center py-16 text-muted-foreground">
          <MapPinned className="size-8" />
          <p>No other sources yet — add one to start finding leads.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {inboxAddress && <EmailSourceCard email={inboxAddress} />}
          {sources.map((source) => (
            <SourceCard key={source.id} source={source} />
          ))}
        </div>
      )}

      {/* Only when there's a session to end — with the gate off (local dev,
          either var unset) there's no cookie and the button would do nothing. */}
      {authGateEnabled() && (
        <form action={signOut} className="mt-12 flex justify-center">
          <Button type="submit" variant="ghost" className="text-muted-foreground">
            Sign out
          </Button>
        </form>
      )}
    </>
  );
}
