"use client";

import { Fragment, useEffect, useOptimistic, useRef, useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Camera, ChevronLeft, ChevronRight, MessageCircle, Paperclip, Send, Snowflake, Users, Zap } from "lucide-react";
import { toast } from "sonner";
import type { InboxConversations, InboxThread, ThreadActivity, ThreadBubble } from "@/lib/imessageInbox";
import type { ThreadQuickAction } from "@/lib/inboxActions";
import { formatPhone } from "@/lib/format";
import { normalizePhone } from "@/lib/normalize";
import { cn } from "@/lib/utils";
import type { AgentRelationshipStatus } from "@/db/schema";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { RelationshipBadge } from "../badges";
import { timeAgo, useNow } from "../useNow";
import type { RunRow } from "../auto-replies/data";
import { AutoReplyCard } from "./AutoReplyCard";
import { PendingBubbles } from "./PendingBubbles";
import { getInboxThreadScreenshot, markInboxThreadSeen, requestThreadScreenshot, sendInboxQuickAction, sendInboxText } from "./actions";

const threadHref = (lineId: string, handle: string) =>
  `/inbox?line=${encodeURIComponent(lineId)}&h=${encodeURIComponent(handle)}`;

const who = (name: string | null, handle: string) => name || formatPhone(handle) || handle;

/**
 * Re-fetches the server data while the inbox is open: every 2.5 s while a
 * text is still on its way (so the bubble flips to sent promptly), else 10 s.
 */
function usePoll(fast = false) {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, fast ? 2_500 : 10_000);
    return () => clearInterval(id);
  }, [router, fast]);
}

export function InboxView({
  lists,
  thread,
  showCold,
  showOther = false,
  draft = "",
  feed = null,
  replyRun = null,
}: {
  lists: InboxConversations;
  thread: InboxThread | null;
  showCold: boolean;
  /** ?other=1: the "Other chats" folder (conversations with no linked agent). */
  showOther?: boolean;
  /** ?draft= from a Follow Up Text button: prefills the composer, never sends. */
  draft?: string;
  /** ?feed= from that button: the Follow Up feed credited when the draft is sent. */
  feed?: string | null;
  /** The auto-reply run to show above the composer (awaiting approval, scheduled, flagged, or shadow). */
  replyRun?: RunRow | null;
}) {
  usePoll(!!thread?.messages.some((m) => m.pending) || (thread?.pending?.length ?? 0) > 0);
  const now = useNow(30_000);
  const selected = thread ? `${thread.lineId}\u0000${thread.handle}` : null;

  return (
    <div className="flex h-[calc(100dvh-7.5rem)] overflow-hidden md:h-[calc(100dvh-3rem)] md:rounded-xl md:border md:bg-card">
      {/* List: full width on mobile unless a thread is open. */}
      <div className={cn("flex w-full flex-col md:w-80 md:shrink-0 md:border-r", thread && "hidden md:flex")}>
        <div className="flex items-center gap-2 border-b px-4 py-3">
          {showCold || showOther ? (
            <Link href="/inbox" className="flex items-center gap-1 text-sm text-primary">
              <ChevronLeft className="size-4" />
              Inbox
            </Link>
          ) : (
            <h1 className="text-xl font-semibold tracking-tight text-foreground">Inbox</h1>
          )}
        </div>
        <div className="flex-1 overflow-y-auto">
          {showCold ? (
            <>
              <p className="px-4 pt-3 pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Cold &amp; declined agents · {lists.cold.count}
              </p>
              {lists.cold.recent.map((c) => (
                <ConversationRow
                  key={`${c.lineId}-${c.handle}`}
                  href={`${threadHref(c.lineId, c.handle)}&cold=1`}
                  title={who(c.agentName, c.handle)}
                  snippet={c.lastBody}
                  at={c.lastSentAt}
                  now={now}
                  unread={c.unread}
                  status={c.relationshipStatus === "cold" ? null : c.relationshipStatus}
                  active={selected === `${c.lineId}\u0000${c.handle}`}
                />
              ))}
              {lists.cold.count > lists.cold.recent.length && (
                <p className="px-4 py-3 text-center text-xs text-muted-foreground">
                  Showing the latest {lists.cold.recent.length}
                </p>
              )}
            </>
          ) : showOther ? (
            <>
              <p className="px-4 pt-3 pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Other chats · {lists.other.length}
              </p>
              {lists.other.length === 0 ? (
                <p className="px-4 py-10 text-center text-sm text-muted-foreground">No other chats.</p>
              ) : (
                lists.other.map((c) => (
                  <ConversationRow
                    key={`${c.lineId}-${c.handle}`}
                    href={`${threadHref(c.lineId, c.handle)}&other=1`}
                    title={who(c.agentName, c.handle)}
                    snippet={c.lastDirection === "out" && c.lastBody ? `You: ${c.lastBody}` : c.lastBody}
                    at={c.lastAt}
                    now={now}
                    unread={c.unread}
                    status={c.relationshipStatus}
                    active={selected === `${c.lineId}\u0000${c.handle}`}
                  />
                ))
              )}
            </>
          ) : (
            <>
              <Link
                href="/inbox?cold=1"
                className="flex items-center gap-3 border-b px-4 py-3 text-sm hover:bg-muted"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                  <Snowflake className="size-4" />
                </span>
                <span className="flex-1 font-medium text-foreground">Cold &amp; declined agents · {lists.cold.count}</span>
                <ChevronRight className="size-4 text-muted-foreground" />
              </Link>
              {lists.other.length > 0 && (
                <Link
                  href="/inbox?other=1"
                  className="flex items-center gap-3 border-b px-4 py-3 text-sm hover:bg-muted"
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                    <Users className="size-4" />
                  </span>
                  <span className="flex-1 font-medium text-foreground">Other chats · {lists.other.length}</span>
                  <ChevronRight className="size-4 text-muted-foreground" />
                </Link>
              )}
              {lists.conversations.length === 0 ? (
                <p className="px-4 py-10 text-center text-sm text-muted-foreground">No replies yet.</p>
              ) : (
                lists.conversations.map((c) => (
                  <ConversationRow
                    key={`${c.lineId}-${c.handle}`}
                    href={threadHref(c.lineId, c.handle)}
                    title={who(c.agentName, c.handle)}
                    snippet={c.lastDirection === "out" && c.lastBody ? `You: ${c.lastBody}` : c.lastBody}
                    at={c.lastAt}
                    now={now}
                    unread={c.unread}
                    status={c.relationshipStatus}
                    active={selected === `${c.lineId}\u0000${c.handle}`}
                  />
                ))
              )}
            </>
          )}
        </div>
      </div>

      {/* Thread: pushed view on mobile. */}
      <div className={cn("min-w-0 flex-1 flex-col", thread ? "flex" : "hidden md:flex")}>
        {thread ? (
          <ThreadPane key={`${thread.lineId}-${thread.handle}`} thread={thread} draft={draft} feed={feed} replyRun={replyRun} backHref={showCold ? "/inbox?cold=1" : showOther ? "/inbox?other=1" : "/inbox"} />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
            <MessageCircle className="size-8" />
            Pick a conversation
          </div>
        )}
      </div>
    </div>
  );
}

function ConversationRow({
  href,
  title,
  snippet,
  at,
  now,
  unread,
  active,
  status = null,
}: {
  href: string;
  title: string;
  snippet: string | null;
  at: Date;
  now: number | null;
  unread: number;
  active: boolean;
  /** The agent's relationship status, shown as the same badge everywhere (none for an unknown number). */
  status?: AgentRelationshipStatus | null;
}) {
  return (
    <Link
      href={href}
      className={cn("flex items-start gap-3 border-b px-4 py-3 hover:bg-muted", active && "bg-muted")}
    >
      <span className="mt-1.5 flex size-2 shrink-0">
        {unread > 0 && <span className="size-2 rounded-full bg-primary" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={cn("truncate text-sm text-foreground", unread > 0 ? "font-semibold" : "font-medium")}>
              {title}
            </span>
            {status && <RelationshipBadge status={status} className="shrink-0 px-1.5 py-0 text-[10px]" />}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">{now != null ? timeAgo(at, now) : ""}</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="line-clamp-2 text-xs text-muted-foreground">{snippet ?? "(attachment)"}</p>
          </div>
          {unread > 1 && (
            <span className="shrink-0 rounded-full bg-primary px-1.5 text-[10px] font-semibold leading-4 text-primary-foreground">
              {unread}
            </span>
          )}
        </div>
      </div>
    </Link>
  );
}

function dayLabel(date: Date): string {
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (same(date, today)) return "Today";
  if (same(date, yesterday)) return "Yesterday";
  return date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function deliveryState(m: ThreadBubble): { text: string; failed: boolean } {
  if (m.status === "failed" || m.error !== 0) return { text: "Not delivered", failed: true };
  if (m.pending) return { text: m.status === "sending" ? "Sending…" : "Pending", failed: false };
  if (m.deliveredAt) return { text: "Delivered", failed: false };
  return { text: "Sent", failed: false };
}

/** A bubble or a tracked activity note, merged in time order. */
type ThreadRow =
  | { kind: "message"; id: string; at: Date; message: ThreadBubble; messageIndex: number }
  | { kind: "activity"; id: string; at: Date; activity: ThreadActivity };

function ThreadPane({
  thread,
  backHref,
  draft,
  feed,
  replyRun,
}: {
  thread: InboxThread;
  backHref: string;
  draft: string;
  feed: string | null;
  replyRun: RunRow | null;
}) {
  const router = useRouter();
  const [text, setText] = useState(draft);
  const [confirming, setConfirming] = useState<{ action: ThreadQuickAction; email: string } | null>(null);
  // An address tapped in a message: pick an email quick action to send there.
  const [emailTarget, setEmailTarget] = useState<string | null>(null);
  const emailActions = thread.replyTools.quickActions.filter((a) => a.channel === "email");
  const { quickActions } = thread.replyTools;
  const [sending, startTransition] = useTransition();
  // A requested phone screenshot (lib/threadScreenshot.ts): the hub captures
  // it on the line's iPhone within ~1–2 minutes; poll until it lands.
  const [shotId, setShotId] = useState<string | null>(null);
  const [shotImage, setShotImage] = useState<string | null>(null);
  const [shotOpen, setShotOpen] = useState(false);
  useEffect(() => {
    if (!shotId) return;
    let cancelled = false;
    const startedAt = Date.now();
    const timer = setInterval(async () => {
      const result = await getInboxThreadScreenshot(shotId).catch(() => null);
      if (cancelled) return;
      if (result?.status === "done" && result.imageDataUrl) {
        setShotImage(result.imageDataUrl);
        setShotOpen(true);
        setShotId(null);
      } else if (result?.status === "failed") {
        toast.error(`Screenshot failed: ${result.error ?? "unknown error"}`);
        setShotId(null);
      } else if (Date.now() - startedAt > 180_000) {
        toast("Screenshot is taking long — the phone hub checks in every minute. Try again in a bit.");
        setShotId(null);
      }
    }, 3_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [shotId]);

  function takeScreenshot() {
    if (shotId) return;
    void (async () => {
      const result = await requestThreadScreenshot(thread.lineId, thread.handle).catch(() => null);
      if (!result || "error" in result) {
        toast.error(!result ? "Couldn’t queue the screenshot" : result.error);
        return;
      }
      setShotId(result.id);
      toast("Screenshot requested — it lands here within a couple of minutes.");
    })();
  }
  const [messages, addOptimistic] = useOptimistic(thread.messages, (state, body: string) => [
    ...state,
    {
      id: `optimistic-${state.length}`,
      direction: "out" as const,
      body,
      sentAt: new Date(),
      deliveredAt: null,
      error: 0,
      hasAttachments: false,
      pending: true,
      status: "pending",
    },
  ]);
  const bottomRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);

  // Opening a thread marks its replies read.
  useEffect(() => {
    markInboxThreadSeen(thread.lineId, thread.handle).catch(() => {});
    const t = setTimeout(() => setMounted(true), 0);
    return () => clearTimeout(t);
  }, [thread.lineId, thread.handle]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, thread.pending?.length]);

  const lastOutIndex = messages.findLastIndex((m) => m.direction === "out");
  const name = who(thread.agent?.name ?? null, thread.handle);

  // Bubbles and the agent's tracked activity (portfolio opens, contact saves,
  // gallery views…) in one oldest → newest list, so each note sits where it
  // happened. Dates survive the server → client boundary.
  const rows: ThreadRow[] = [
    ...messages.map((m, messageIndex) => ({
      kind: "message" as const,
      id: `m-${m.id}`,
      at: m.sentAt,
      message: m,
      messageIndex,
    })),
    ...thread.activities.map((a) => ({
      kind: "activity" as const,
      id: `a-${a.id}`,
      at: a.at,
      activity: a,
    })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());

  function send() {
    const body = text.trim();
    if (!body || sending) return;
    setText("");
    startTransition(async () => {
      addOptimistic(body);
      try {
        await sendInboxText(thread.lineId, thread.handle, body, thread.agent?.id, feed);
        router.refresh();
      } catch {
        setText(body);
        toast.error("Couldn’t queue the text");
      }
    });
  }

  return (
    <>
      <header className="flex items-center gap-3 border-b px-4 py-3">
        <Link href={backHref} className="text-primary md:hidden" aria-label="Back">
          <ChevronLeft className="size-5" />
        </Link>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {thread.agent ? (
              <Link
                href={`/agents?agent=${encodeURIComponent(normalizePhone(thread.handle))}`}
                className="truncate font-semibold text-foreground hover:underline"
              >
                {name}
              </Link>
            ) : (
              <span className="truncate font-semibold text-foreground">{name}</span>
            )}
            {thread.agent && <RelationshipBadge status={thread.agent.relationshipStatus} agentName={thread.agent.name} />}
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {[
              thread.agent?.brokerage,
              thread.agent?.name ? formatPhone(thread.handle) : null,
              `from your ${formatPhone(thread.linePhone) || thread.linePhone}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <Button variant="outline" size="sm" className="shrink-0" onClick={takeScreenshot} disabled={shotId != null}>
          <Camera className="size-4" />
          <span className="hidden sm:inline">{shotId ? "Waiting…" : "Screenshot"}</span>
        </Button>
        {quickActions.length > 0 && (
          <QuickActionsMenu actions={quickActions} onPick={(action) => setConfirming({ action, email: "" })} />
        )}
        {thread.agent && (
          <Link
            // The Agents page deep-links on the stored "541-555-1234" form.
            href={`/agents?agent=${encodeURIComponent(normalizePhone(thread.handle))}`}
            className="shrink-0 text-sm text-primary hover:underline"
          >
            Agent
          </Link>
        )}
      </header>

      <div className="flex-1 overflow-y-auto px-4 py-3">
        {rows.map((row, index) => {
          const prev = rows[index - 1];
          const newDay = mounted && (!prev || prev.at.toDateString() !== row.at.toDateString());
          const day = newDay && (
            <p className="my-3 text-center text-[11px] font-medium text-muted-foreground">
              {dayLabel(row.at)}{" "}
              <span className="font-normal">
                {row.at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
              </span>
            </p>
          );

          if (row.kind === "activity") {
            return (
              <Fragment key={row.id}>
                {day}
                {/* A tracked thing the agent did outside the texts, like iMessage's own centered notes. */}
                <p className="my-2 px-6 text-center text-[11px] leading-snug text-muted-foreground/80">
                  {row.activity.text}
                </p>
              </Fragment>
            );
          }

          const m = row.message;
          const prevMessage = row.messageIndex > 0 ? messages[row.messageIndex - 1] : undefined;
          const out = m.direction === "out";
          const state = out && row.messageIndex === lastOutIndex ? deliveryState(m) : null;
          return (
            <Fragment key={row.id}>
              {day}
              {/* Who sent it, once per automated text (its second part follows straight on). */}
              {out && m.sentBy?.kind === "auto" && prevMessage?.sentBy?.kind !== "auto" && (
                <p className="mt-3 text-right text-[11px] text-muted-foreground">
                  Sent automatically
                  {m.sentBy.template ? ` · ${m.sentBy.template}` : ""}
                  {m.sentBy.variant ? ` · ${m.sentBy.variant}` : ""}
                </p>
              )}
              <div className={cn("mt-1 flex", out ? "justify-end" : "justify-start")}>
                <div
                  className={cn(
                    "max-w-[75%] whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-sm",
                    out ? "rounded-br-md bg-primary text-primary-foreground" : "rounded-bl-md bg-muted text-foreground",
                    out && m.pending && "opacity-70"
                  )}
                >
                  {m.body ? (
                    <MessageBody
                      body={m.body}
                      onEmail={emailActions.length > 0 ? setEmailTarget : undefined}
                      linkClassName={out ? "text-primary-foreground" : "text-primary"}
                    />
                  ) : m.hasAttachments ? (
                    "(attachment)"
                  ) : (
                    ""
                  )}
                </div>
              </div>
              {state && (
                <p className={cn("mt-0.5 text-right text-[11px]", state.failed ? "text-red-600 dark:text-red-400" : "text-muted-foreground")}>
                  {state.text}
                </p>
              )}
            </Fragment>
          );
        })}
        {/* Scheduled template messages, still unsent: after the real messages,
            where their send instants belong. */}
        <PendingBubbles messages={thread.pending} />
        <div ref={bottomRef} />
      </div>

      <QuickActionsDialog
        open={emailTarget != null}
        onOpenChange={(o) => !o && setEmailTarget(null)}
        actions={emailActions}
        title={emailTarget ? `Email ${emailTarget}` : "Email"}
        description="Pick what to send. You'll see the email before it goes out."
        onPick={(action) => {
          const email = emailTarget ?? "";
          setEmailTarget(null);
          setConfirming({ action, email });
        }}
      />

      <QuickActionConfirm
        thread={thread}
        pending={confirming}
        onClose={() => setConfirming(null)}
        onSent={() => {
          setConfirming(null);
          router.refresh();
        }}
      />

      <Dialog open={shotOpen} onOpenChange={setShotOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Screenshot — {name}</DialogTitle>
            <DialogDescription>
              As it appears in Messages on your {formatPhone(thread.linePhone) || "line"} phone, taken just now.
            </DialogDescription>
          </DialogHeader>
          {shotImage && (
            <img
              src={shotImage}
              alt={`Screenshot of the conversation with ${name}`}
              className="mx-auto max-h-[65vh] w-auto rounded-md border"
            />
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setShotOpen(false)}>
              Close
            </Button>
            {shotImage && (
              <Button asChild>
                <a href={shotImage} download={`messages-${normalizePhone(thread.handle) || "thread"}.png`}>
                  Download
                </a>
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {replyRun && <AutoReplyCard run={replyRun} />}

      <form
        className="flex items-end gap-2 border-t p-3"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          rows={1}
          placeholder={`Text ${name}`}
          className="max-h-40 min-h-9 resize-none rounded-2xl"
        />
        <Button type="submit" size="icon" className="shrink-0 rounded-full" disabled={!text.trim() || sending} aria-label="Send">
          <Send className="size-4" />
        </Button>
      </form>
    </>
  );
}

const EMAIL_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/** A message's text with any email address in it turned into a button (when onEmail is given). */
function MessageBody({
  body,
  onEmail,
  linkClassName,
}: {
  body: string;
  onEmail?: (email: string) => void;
  linkClassName?: string;
}) {
  if (!onEmail) return <>{body}</>;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of body.matchAll(EMAIL_IN_TEXT)) {
    const start = match.index ?? 0;
    const email = match[0].replace(/\.+$/, "");
    if (start > last) parts.push(body.slice(last, start));
    parts.push(
      <button
        key={start}
        type="button"
        onClick={() => onEmail(email)}
        className={cn("underline underline-offset-2 break-all", linkClassName)}
      >
        {email}
      </button>
    );
    last = start + email.length;
  }
  if (parts.length === 0) return <>{body}</>;
  if (last < body.length) parts.push(body.slice(last));
  return <>{parts}</>;
}

function QuickActionsMenu({
  actions,
  onPick,
}: {
  actions: ThreadQuickAction[];
  onPick: (action: ThreadQuickAction) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" className="shrink-0" onClick={() => setOpen(true)}>
        <Zap className="size-4" />
        Quick actions
      </Button>
      <QuickActionsDialog open={open} onOpenChange={setOpen} actions={actions} onPick={onPick} />
    </>
  );
}

/** The list of quick actions. Picking one only opens its confirm step; nothing sends from here. */
function QuickActionsDialog({
  open,
  onOpenChange,
  actions,
  onPick,
  title = "Quick actions",
  description = "Pick one to see exactly what goes out before it sends.",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  actions: ThreadQuickAction[];
  onPick: (action: ThreadQuickAction) => void;
  title?: string;
  description?: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="break-all">{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          {actions.map((a) => (
            <button
              key={a.presetId}
              type="button"
              onClick={() => {
                onOpenChange(false);
                onPick(a);
              }}
              className="flex flex-col items-start gap-0.5 rounded-md px-3 py-2 text-left hover:bg-muted"
            >
              <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                {a.name}
                <span className="rounded border px-1 text-[10px] font-medium uppercase text-muted-foreground">
                  {a.channel === "email" ? "Email" : "Text"}
                </span>
              </span>
              {a.attachments.length > 0 && (
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Paperclip className="size-3" />
                  {a.attachments.join(", ")}
                </span>
              )}
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Shows exactly what a quick action sends; only the Send button here calls sendInboxQuickAction. */
function QuickActionConfirm({
  thread,
  pending,
  onClose,
  onSent,
}: {
  thread: InboxThread;
  pending: { action: ThreadQuickAction; email: string } | null;
  onClose: () => void;
  onSent: () => void;
}) {
  const [email, setEmail] = useState("");
  const [shownFor, setShownFor] = useState<typeof pending>(null);
  const [sending, startTransition] = useTransition();
  // Reset the address each time a new action is opened.
  if (pending !== shownFor) {
    setShownFor(pending);
    // The address in their reply, else the one on file.
    setEmail(pending?.email || thread.agent?.email || "");
  }
  const action = pending?.action;
  const isEmail = action?.channel === "email";

  function confirm() {
    if (!action) return;
    startTransition(async () => {
      const result = await sendInboxQuickAction(
        thread.lineId,
        thread.handle,
        action.presetId,
        isEmail && email.trim() ? email.trim() : undefined
      ).catch(() => ({ error: "Couldn’t send. Try again." }));
      if (result.error) {
        toast.error(result.error);
        return;
      }
      toast.success(isEmail ? "Email sent" : "Text queued");
      onSent();
    });
  }

  return (
    <Dialog open={!!action} onOpenChange={(o) => !o && !sending && onClose()}>
      <DialogContent className="sm:max-w-md">
        {action && (
          <>
            <DialogHeader>
              <DialogTitle>{action.name}</DialogTitle>
              <DialogDescription>
                {isEmail
                  ? "Sends a real email."
                  : `Sends from ${formatPhone(thread.linePhone) || thread.linePhone} in this conversation.`}
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-3 text-sm">
              {isEmail && (
                <>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">To</span>
                    <Input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="Address on file"
                    />
                  </label>
                  {action.subject && (
                    <p>
                      <span className="text-xs text-muted-foreground">Subject </span>
                      {action.subject}
                    </p>
                  )}
                </>
              )}
              <div className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted/60 px-3 py-2 text-foreground">
                {action.text}
              </div>
              {action.attachments.length > 0 && (
                <p className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Paperclip className="size-3" />
                  {action.attachments.join(", ")}
                </p>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={onClose} disabled={sending}>
                Cancel
              </Button>
              <Button onClick={confirm} disabled={sending}>
                {sending ? "Sending…" : isEmail ? "Send email" : "Send text"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
