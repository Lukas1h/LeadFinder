"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import type { MessagePresetVariant, MessageChannel } from "@/db/schema";
import { createVariant, updateVariant } from "./actions";
import { tryRenderMessageBody, tryRenderSubject } from "@/lib/messageTemplate";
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
  const [market, setMarket] = useState<string>(variant?.market ?? "");
  const [skipSecondMessage, setSkipSecondMessage] = useState(variant?.skipSecondMessage ?? false);
  const [weight, setWeight] = useState(String(variant?.weight ?? 1));
  const [error, setError] = useState<string | null>(null);

  const isEditing = !!variant;
  const isEmail = channel === "email";
  const previewChannel = isEmail ? ("email" as const) : ("sms" as const);
  const subjectPreview = tryRenderSubject(subject, "Sarah Nantucket", { channel: previewChannel });
  const bodyPreview = tryRenderMessageBody(body, "Sarah Nantucket", "827 Nantucket Ave", "Eugene", null, null, {
    channel: previewChannel,
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIsSubmitting(true);

    const result = isEditing
      ? await updateVariant(variant.id, { label, body, subject: isEmail ? subject : undefined, market: market || null, skipSecondMessage, weight: Number(weight) })
      : await createVariant(presetId, { label, body, subject: isEmail ? subject : undefined, market: market || null, skipSecondMessage, weight: Number(weight) });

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
                  {" "}— plus <code className="font-mono">{"{{photoPrice}}"}</code>, <code className="font-mono">{"{{videoPrice}}"}</code>,{" "}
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

            {!isEmail && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="size-4 mt-0.5 accent-primary"
                  checked={skipSecondMessage}
                  onChange={(e) => setSkipSecondMessage(e.target.checked)}
                />
                <span>
                  No second text
                  <span className="block text-xs text-muted-foreground">
                    Don&rsquo;t follow this variant with the template&rsquo;s second text (when this message already asks it).
                  </span>
                </span>
              </label>
            )}

            {isEmail && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="variant-subject">Subject</Label>
                <Input
                  id="variant-subject"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="e.g. Backup photographer for {{firstName}}'s listings"
                  required
                />
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="variant-body">Message</Label>
              <Textarea
                id="variant-body"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder={
                  isEmail
                    ? "Hi {{firstName}}, I'm Lukas…"
                    : "Hey {{firstName}}, I saw your listing on {{street}} go up…"
                }
                rows={isEmail ? 10 : 5}
                required
              />
            </div>

            {(body.trim() || subject.trim()) && (
              <div className="flex flex-col gap-1.5">
                <Label className="text-xs text-muted-foreground">Preview</Label>
                {isEmail && subject.trim() && (
                  <p className="text-sm font-medium rounded-t-lg border border-input border-b-0 bg-muted/40 px-2.5 py-2">
                    {"text" in subjectPreview ? subjectPreview.text : `Template error: ${subjectPreview.error}`}
                  </p>
                )}
                <p
                  className={`text-sm border border-input bg-muted/40 px-2.5 py-2 whitespace-pre-wrap ${
                    isEmail && subject.trim() ? "rounded-b-lg" : "rounded-lg"
                  }`}
                >
                  {"text" in bodyPreview ? bodyPreview.text : `Template error: ${bodyPreview.error}`}
                </p>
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
