"use client";

import { Fragment, useEffect, useOptimistic, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, MessageCircle, Send, Snowflake } from "lucide-react";
import { toast } from "sonner";
import type { InboxConversations, InboxThread, ThreadBubble } from "@/lib/imessageInbox";
import { formatPhone } from "@/lib/format";
import { normalizePhone } from "@/lib/normalize";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { RelationshipBadge } from "../badges";
import { timeAgo, useNow } from "../useNow";
import { markInboxThreadSeen, sendInboxText } from "./actions";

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
}: {
  lists: InboxConversations;
  thread: InboxThread | null;
  showCold: boolean;
}) {
  usePoll(!!thread?.messages.some((m) => m.pending));
  const now = useNow(30_000);
  const selected = thread ? `${thread.lineId}\u0000${thread.handle}` : null;

  return (
    <div className="flex h-[calc(100dvh-7.5rem)] overflow-hidden md:h-[calc(100dvh-3rem)] md:rounded-xl md:border md:bg-card">
      {/* List: full width on mobile unless a thread is open. */}
      <div className={cn("flex w-full flex-col md:w-80 md:shrink-0 md:border-r", thread && "hidden md:flex")}>
        <div className="flex items-center gap-2 border-b px-4 py-3">
          {showCold ? (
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
                Cold agents · {lists.cold.count}
              </p>
              {lists.cold.recent.map((c) => (
                <ConversationRow
                  key={`${c.lineId}-${c.handle}`}
                  href={`${threadHref(c.lineId, c.handle)}&cold=1`}
                  title={who(c.agentName, c.handle)}
                  snippet={c.lastBody}
                  at={c.lastSentAt}
                  now={now}
                  unread={0}
                  active={selected === `${c.lineId}\u0000${c.handle}`}
                />
              ))}
              {lists.cold.count > lists.cold.recent.length && (
                <p className="px-4 py-3 text-center text-xs text-muted-foreground">
                  Showing the latest {lists.cold.recent.length}
                </p>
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
                <span className="flex-1 font-medium text-foreground">Cold agents · {lists.cold.count}</span>
                <ChevronRight className="size-4 text-muted-foreground" />
              </Link>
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
          <ThreadPane key={`${thread.lineId}-${thread.handle}`} thread={thread} backHref={showCold ? "/inbox?cold=1" : "/inbox"} />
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
}: {
  href: string;
  title: string;
  snippet: string | null;
  at: Date;
  now: number | null;
  unread: number;
  active: boolean;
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
          <span className={cn("truncate text-sm text-foreground", unread > 0 ? "font-semibold" : "font-medium")}>
            {title}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">{now != null ? timeAgo(at, now) : ""}</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <p className="line-clamp-2 text-xs text-muted-foreground">{snippet ?? "(attachment)"}</p>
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

function ThreadPane({ thread, backHref }: { thread: InboxThread; backHref: string }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [sending, startTransition] = useTransition();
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
  }, [messages.length]);

  const lastOutIndex = messages.findLastIndex((m) => m.direction === "out");
  const name = who(thread.agent?.name ?? null, thread.handle);

  function send() {
    const body = text.trim();
    if (!body || sending) return;
    setText("");
    startTransition(async () => {
      addOptimistic(body);
      try {
        await sendInboxText(thread.lineId, thread.handle, body, thread.agent?.id);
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
        {messages.map((m, i) => {
          const prev = messages[i - 1];
          const newDay = mounted && (!prev || prev.sentAt.toDateString() !== m.sentAt.toDateString());
          const out = m.direction === "out";
          const state = out && i === lastOutIndex ? deliveryState(m) : null;
          return (
            <Fragment key={m.id}>
              {newDay && (
                <p className="my-3 text-center text-[11px] font-medium text-muted-foreground">
                  {dayLabel(m.sentAt)}{" "}
                  <span className="font-normal">
                    {m.sentAt.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
                  </span>
                </p>
              )}
              {/* Who sent it, once per automated text (its second part follows straight on). */}
              {out && m.sentBy?.kind === "auto" && prev?.sentBy?.kind !== "auto" && (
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
                  {m.body || (m.hasAttachments ? "(attachment)" : "")}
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
        <div ref={bottomRef} />
      </div>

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
