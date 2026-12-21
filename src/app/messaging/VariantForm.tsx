"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ArrowDown, ArrowUp, Plus, Shuffle, X } from "lucide-react";
import type { MessagePresetVariant, MessageChannel } from "@/db/schema";
import { createVariant, updateVariant } from "./actions";
import { previewVariantDraft, type PreviewDraftResult } from "./partActions";
import { usePartNames } from "./PartNamesContext";
import { PORTFOLIO_LINK_PLACEHOLDER, tryRenderMessageBody, tryRenderSubject } from "@/lib/messageTemplate";
import { splitLinkMessages, variantMessages } from "@/lib/template/messages";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogTrigger,
} from "@/components/ui/dialog";

/** Stand-in for the portfolio page a send will create, so the marker previews as the link bubble it sends. */
const PORTFOLIO_LINK_SAMPLE = "https://lukashahn.media/portfolio/abc123";

export function VariantForm({
  presetId,
  variant,
  channel,
  markets,
  trigger,
}: {
  presetId: string;
  variant?: MessagePresetVariant;
  channel: MessageChannel;
  /** Every market (any status), as plain labels — the server's MarketIndex can't cross to a client component. */
  markets: { key: string; label: string }[];
  trigger: React.ReactNode;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [label, setLabel] = useState(variant?.label ?? "");
  const [subject, setSubject] = useState(variant?.subject ?? "");
  const [body, setBody] = useState(variant?.body ?? "");
  const [moreMessages, setMoreMessages] = useState<string[]>(variant?.moreMessages ?? []);
  const [market, setMarket] = useState<string>(variant?.market ?? "");
  const [weight, setWeight] = useState(String(variant?.weight ?? 1));
  const [error, setError] = useState<string | null>(null);

  const partNames = usePartNames();
  // The text field the "Insert part" menu writes into: "subject", or a message index (0 = body).
  const focusedField = useRef<{ field: "subject" | number; el: HTMLInputElement | HTMLTextAreaElement } | null>(null);

  const isEditing = !!variant;
  const isEmail = channel === "email";
  const messages = [body, ...moreMessages];

  const setMessage = (index: number, value: string) => {
    if (index === 0) {
      setBody(value);
      return;
    }
    setMoreMessages((current) => current.map((message, i) => (i === index - 1 ? value : message)));
  };

  const moveMessage = (index: number, delta: number) => {
    const next = [...messages];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setBody(next[0]);
    setMoreMessages(next.slice(1));
  };

  const insertPart = (name: string) => {
    const tag = `{{> ${name}}}`;
    const target = focusedField.current ?? { field: 0 as const, el: null };
    const current = target.field === "subject" ? subject : target.field === 0 ? body : (moreMessages[target.field - 1] ?? "");
    const start = target.el?.selectionStart ?? current.length;
    const end = target.el?.selectionEnd ?? current.length;
    const next = current.slice(0, start) + tag + current.slice(end);
    if (target.field === "subject") setSubject(next);
    else setMessage(target.field, next);
    const el = target.el;
    if (el) {
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + tag.length, start + tag.length);
      });
    }
  };

  const removeMessage = (index: number) => {
    setMoreMessages((current) => current.filter((_, i) => i !== index - 1));
  };

  const previewChannel = isEmail ? ("email" as const) : ("sms" as const);
  const moreMessagesKey = moreMessages.join("\u0000");
  const hasPartTags = /\{\{\s*>/.test([subject, body, ...moreMessages].join("\n"));
  const [previewSeed, setPreviewSeed] = useState(() => Math.random().toString(36).slice(2));
  const [partPreviewState, setPartPreview] = useState<PreviewDraftResult | null>(null);
  // Stale results are ignored once the text has no part tags (no setState in the effect).
  const partPreview = hasPartTags ? partPreviewState : null;
  useEffect(() => {
    if (!hasPartTags) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      previewVariantDraft({
        channel: previewChannel,
        subject: isEmail ? subject : undefined,
        body,
        moreMessages: isEmail ? undefined : moreMessagesKey ? moreMessagesKey.split("\u0000") : [],
        seed: previewSeed,
      }).then((result) => {
        if (!cancelled) setPartPreview(result);
      });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasPartTags, subject, body, moreMessagesKey, isEmail, previewChannel, previewSeed]);

  const subjectPreview = tryRenderSubject(subject, "Sarah Nantucket", { channel: previewChannel });
  const bodyPreview = tryRenderMessageBody(body, "Sarah Nantucket", "827 Nantucket Ave", "Eugene", null, null, {
    channel: previewChannel,
  });

  // Texts go out one bubble per message, with links split out the way sending does.
  const previewBubbles = isEmail
    ? []
    : variantMessages({ body, moreMessages }).flatMap((message) => {
        const rendered = tryRenderMessageBody(message, "Sarah Nantucket", "827 Nantucket Ave", "Eugene", null, null, {
          channel: previewChannel,
          portfolioLink: PORTFOLIO_LINK_SAMPLE,
        });
        if ("error" in rendered) return [`Template error: ${rendered.error}`];
        return splitLinkMessages([rendered.text.replaceAll(PORTFOLIO_LINK_PLACEHOLDER, PORTFOLIO_LINK_SAMPLE)]);
      });
  const showPreview = isEmail ? body.trim().length > 0 || subject.trim().length > 0 : previewBubbles.length > 0;
  const partPreviewBubbles = partPreview?.ok ? partPreview.messages : [];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIsSubmitting(true);

    const input = {
      label,
      body,
      subject: isEmail ? subject : undefined,
      market: market || null,
      moreMessages: isEmail ? undefined : moreMessages,
      weight: Number(weight),
    };
    const result = isEditing ? await updateVariant(variant.id, input) : await createVariant(presetId, input);

    setIsSubmitting(false);

    if (result.error) {
      setError(result.error);
      return;
    }

    toast.success(isEditing ? "Variant updated" : "Variant added");
    setOpen(false);
    router.refresh();
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>{isEditing ? "Edit variant" : "Add variant"}</DialogTitle>
            <DialogDescription>
              Use <code className="font-mono">{"{{firstName}}"}</code>
              {!isEmail && (
                <>
                  {" "}
                  , <code className="font-mono">{"{{street}}"}</code> and{" "}
                  <code className="font-mono">{"{{area}}"}</code> (&ldquo;in the Portland area&rdquo;, &ldquo;here in Roseburg&rdquo;…)
                  {" "}— plus <code className="font-mono">{"{{packagePrice}}"}</code>, <code className="font-mono">{"{{photoPrice}}"}</code>, <code className="font-mono">{"{{zillow3dPrice}}"}</code>, <code className="font-mono">{"{{videoPrice}}"}</code>,{" "}
                  <code className="font-mono">{"{{dronePrice}}"}</code> and <code className="font-mono">{"{{bundlePrice}}"}</code> for the market&rsquo;s prices
                </>
              )}{" "}
              to personalize — {isEmail ? "filled in from the name you enter when composing" : "they're filled in from the listing when a message is sent"}.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4 py-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="variant-label">Label</Label>
              <Input
                id="variant-label"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. A, Casual, With urgency"
                required
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="variant-weight">Weight</Label>
              <Input
                id="variant-weight"
                type="number"
                inputMode="decimal"
                min="0.01"
                step="0.01"
                value={weight}
                onChange={(e) => setWeight(e.target.value)}
                className="w-28"
                required
              />
              <p className="text-xs text-muted-foreground">
                How often it goes out next to the template&rsquo;s other variants. Four at 0.25 together go out as often as one at 1.
              </p>
            </div>

            {!isEmail && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="variant-market">Market</Label>
                <select
                  id="variant-market"
                  value={market}
                  onChange={(e) => setMarket(e.target.value)}
                  className="h-9 rounded-md border border-input bg-transparent px-2.5 text-sm"
                >
                  <option value="">All markets (regular wording)</option>
                  {markets.map((m) => (
                    <option key={m.key} value={m.key}>
                      {m.label} only
                    </option>
                  ))}
                </select>
                <p className="text-xs text-muted-foreground">
                  A listing in a market with its own variants gets only those; everywhere else gets the regular ones.
                </p>
              </div>
            )}

            {isEmail && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="variant-subject">Subject</Label>
                <Input
                  id="variant-subject"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  onFocus={(e) => (focusedField.current = { field: "subject", el: e.currentTarget })}
                  placeholder="e.g. Backup photographer for {{firstName}}'s listings"
                  required
                />
              </div>
            )}

            {isEmail ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="variant-body">Message</Label>
                <Textarea
                  id="variant-body"
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  onFocus={(e) => (focusedField.current = { field: 0, el: e.currentTarget })}
                  placeholder="Hi {{firstName}}, I'm Lukas…"
                  rows={10}
                  required
                />
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <Label>Messages</Label>
                <div className="flex flex-col gap-3">
                  {messages.map((message, index) => (
                    <div key={index} className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor={`variant-message-${index}`} className="text-xs">
                          Text {index + 1}
                        </Label>
                        {index > 0 && (
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-7"
                              onClick={() => moveMessage(index, -1)}
                              aria-label={`Move text ${index + 1} up`}
                            >
                              <ArrowUp />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-7"
                              disabled={index === messages.length - 1}
                              onClick={() => moveMessage(index, 1)}
                              aria-label={`Move text ${index + 1} down`}
                            >
                              <ArrowDown />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-7"
                              onClick={() => removeMessage(index)}
                              aria-label={`Remove text ${index + 1}`}
                            >
                              <X />
                            </Button>
                          </div>
                        )}
                      </div>
                      <Textarea
                        id={`variant-message-${index}`}
                        value={message}
                        onChange={(e) => setMessage(index, e.target.value)}
                        onFocus={(e) => (focusedField.current = { field: index, el: e.currentTarget })}
                        placeholder={
                          index === 0
                            ? "Hey {{firstName}}, I saw your listing on {{street}} go up…"
                            : "Another text, sent a couple of seconds later…"
                        }
                        rows={index === 0 ? 5 : 3}
                        required={index === 0}
                      />
                    </div>
                  ))}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="self-start"
                  disabled={moreMessages.length >= 10}
                  onClick={() => setMoreMessages((current) => [...current, ""])}
                >
                  <Plus />
                  Add text
                </Button>
                <p className="text-xs text-muted-foreground">
                  Each box goes out as its own text, a couple of seconds apart, like you&rsquo;re typing them. A link is always sent as its own text.
                </p>
              </div>
            )}

            {partNames.length > 0 && (
              <div className="flex items-center gap-2 -mt-2">
                <select
                  aria-label="Insert part"
                  value=""
                  onChange={(e) => {
                    if (e.target.value) insertPart(e.target.value);
                  }}
                  className="h-8 rounded-md border border-input bg-transparent px-2 text-xs text-muted-foreground"
                >
                  <option value="">Insert part…</option>
                  {partNames.map((name) => (
                    <option key={name} value={name}>
                      {`{{> ${name}}}`}
                    </option>
                  ))}
                </select>
                <span className="text-xs text-muted-foreground">at the cursor of the last text field you clicked</span>
              </div>
            )}

            {showPreview && (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-xs text-muted-foreground">Preview</Label>
                  {hasPartTags && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 text-xs text-muted-foreground"
                      onClick={() => setPreviewSeed(Math.random().toString(36).slice(2))}
                    >
                      <Shuffle />
                      Shuffle
                    </Button>
                  )}
                </div>
                {hasPartTags && partPreview && partPreview.picks.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {partPreview.picks.map((pick, i) => (
                      <span key={pick.name}>
                        {i > 0 && " · "}
                        <code className="font-mono">{pick.name}</code> → {pick.label || "no enabled version"}
                      </span>
                    ))}
                  </p>
                )}
                {hasPartTags ? (
                  partPreview?.ok ? (
                    isEmail ? (
                      <>
                        {partPreview.subject && (
                          <p className="text-sm font-medium rounded-t-lg border border-input border-b-0 bg-muted/40 px-2.5 py-2">
                            {partPreview.subject}
                          </p>
                        )}
                        <p
                          className={`text-sm border border-input bg-muted/40 px-2.5 py-2 whitespace-pre-wrap ${
                            partPreview.subject ? "rounded-b-lg" : "rounded-lg"
                          }`}
                        >
                          {partPreview.messages[0] ?? ""}
                        </p>
                      </>
                    ) : (
                      partPreviewBubbles.map((bubble, index) => (
                        <p
                          key={index}
                          className="text-sm border border-input bg-muted/40 px-2.5 py-2 whitespace-pre-wrap break-words rounded-lg"
                        >
                          {bubble}
                        </p>
                      ))
                    )
                  ) : partPreview ? (
                    <p className="text-sm border border-input bg-muted/40 px-2.5 py-2 whitespace-pre-wrap rounded-lg">
                      Template error: {partPreview.errors?.join("; ") ?? "couldn't render"}
                    </p>
                  ) : (
                    <p className="text-sm text-muted-foreground">Previewing…</p>
                  )
                ) : isEmail ? (
                  <>
                    {subject.trim() && (
                      <p className="text-sm font-medium rounded-t-lg border border-input border-b-0 bg-muted/40 px-2.5 py-2">
                        {"text" in subjectPreview ? subjectPreview.text : `Template error: ${subjectPreview.error}`}
                      </p>
                    )}
                    <p
                      className={`text-sm border border-input bg-muted/40 px-2.5 py-2 whitespace-pre-wrap ${
                        subject.trim() ? "rounded-b-lg" : "rounded-lg"
                      }`}
                    >
                      {"text" in bodyPreview ? bodyPreview.text : `Template error: ${bodyPreview.error}`}
                    </p>
                  </>
                ) : (
                  previewBubbles.map((bubble, index) => (
                    <p
                      key={index}
                      className="text-sm border border-input bg-muted/40 px-2.5 py-2 whitespace-pre-wrap break-words rounded-lg"
                    >
                      {bubble}
                    </p>
                  ))
                )}
              </div>
            )}

            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>

          <DialogFooter>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting ? "Saving…" : isEditing ? "Save changes" : "Add variant"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
