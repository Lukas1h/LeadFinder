"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy, Download, Loader2, RotateCcw } from "lucide-react";
import type { DashboardKitPost } from "@/lib/agentDashboardTypes";
import { fillCaption } from "@/lib/kitCaption";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";

const FIELD_LABELS: Record<string, string> = {
  word: "Big word",
  line: "Headline",
  sub: "Small line",
  title: "Title",
  text: "Text",
  day: "Day",
  time: "Time",
  figure: "Number",
};
const fieldLabel = (k: string) => FIELD_LABELS[k] ?? k.charAt(0).toUpperCase() + k.slice(1);

type TemplateWindow = Window & {
  postReady?: Promise<unknown>;
  updatePost?: (opts: { text: Record<string, string> }) => Promise<unknown>;
};

const same = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);

function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** Full-screen sheet on mobile, centered dialog on desktop: live iframe preview + fields. */
export function PostEditor({
  token,
  mediaId,
  post,
  address,
  onClose,
  onSaved,
}: {
  token: string;
  mediaId: string;
  post: DashboardKitPost;
  address: string;
  onClose: () => void;
  onSaved: (post: DashboardKitPost) => void;
}) {
  const [text, setText] = useState(post.text);
  const [caption, setCaption] = useState(post.caption);
  const [saved, setSaved] = useState({ text: post.text, caption: post.caption, edited: post.edited });
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [status, setStatus] = useState<null | "saving" | "rendering" | "resetting">(null);
  const [message, setMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [ready, setReady] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  // Callback ref: the sheet content mounts in a portal after this component's first layout pass.
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0);

  // Fit the full-size template into the preview box.
  useLayoutEffect(() => {
    if (!box) return;
    const fit = () => setScale(Math.min(box.clientWidth / post.width, box.clientHeight / post.height));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(box);
    return () => ro.disconnect();
  }, [box, post.width, post.height]);

  // Escape and scroll lock are handled by the Sheet.

  const push = useCallback(async (next: Record<string, string>) => {
    const win = iframeRef.current?.contentWindow as TemplateWindow | null | undefined;
    if (!win?.updatePost) return;
    try {
      await win.updatePost({ text: next });
      setPreviewError(null);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err ?? "That text doesn’t fit this post"));
    }
  }, []);

  async function onLoad() {
    const win = iframeRef.current?.contentWindow as TemplateWindow | null | undefined;
    try {
      await win?.postReady;
    } catch {
      /* template still usable */
    }
    setReady(true);
    if (!same(text, post.originalText)) push(text);
  }

  // Debounced live preview.
  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => push(text), 250);
    return () => clearTimeout(t);
  }, [text, ready, push]);

  // Kit captions may hold {field} placeholders (e.g. "{day}, {time}") that
  // follow the post's words. Show and copy them filled in; once the agent
  // edits the caption, their literal text replaces the template.
  // The post's current saved image: its rendered edit, or the original.
  const [imageUrl, setImageUrl] = useState(post.imageUrl);
  const shownCaption = caption == null ? null : fillCaption(caption, text);

  const dirty = !same(text, saved.text) || caption !== saved.caption;

  async function postEdits(body: object) {
    const res = await fetch(`/api/a/${token}/kit/${mediaId}/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ post: post.key, ...body }),
    }).catch(() => null);
    if (!res?.ok) throw new Error((await res?.json().catch(() => null))?.error ?? "Couldn’t save — try again.");
    return (await res.json()) as { text: Record<string, string>; caption: string | null; imageUrl?: string };
  }

  async function save() {
    setStatus("saving");
    setMessage(null);
    try {
      const r = await postEdits({ text, caption });
      const edited = !same(r.text, post.originalText);
      setText(r.text);
      setCaption(r.caption);
      const nextImage = r.imageUrl ?? imageUrl;
      setImageUrl(nextImage);
      setSaved({ text: r.text, caption: r.caption, edited });
      onSaved({ ...post, text: r.text, caption: r.caption, edited, imageUrl: nextImage });
      setMessage("Saved");
    } catch (e) {
      setMessage((e as Error).message);
    }
    setStatus(null);
  }

  async function reset() {
    setStatus("resetting");
    setMessage(null);
    try {
      const r = await postEdits({ reset: true });
      setText(r.text);
      setCaption(r.caption);
      const nextImage = r.imageUrl ?? post.imageUrl;
      setImageUrl(nextImage);
      setSaved({ text: r.text, caption: r.caption, edited: false });
      onSaved({ ...post, text: r.text, caption: r.caption, edited: false, imageUrl: nextImage });
    } catch (e) {
      setMessage((e as Error).message);
    }
    setStatus(null);
  }

  async function download() {
    setMessage(null);
    const filename = `${slug(address)}-${post.key}.jpg`;
    // Saved words → the saved image (edits are rendered on save); unsaved → render now.
    const unchanged = same(text, saved.text);
    setStatus("rendering");
    try {
      let blob: Blob;
      if (unchanged) {
        const res = await fetch(imageUrl);
        if (!res.ok) throw new Error("Couldn’t download — try again.");
        blob = await res.blob();
      } else {
        const res = await fetch(`/api/a/${token}/kit/${mediaId}/render`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ post: post.key, text }),
        });
        if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "Couldn’t make the image — try again.");
        blob = await res.blob();
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch (e) {
      setMessage((e as Error).message);
    }
    setStatus(null);
  }

  async function copyCaption() {
    if (shownCaption == null) return;
    await navigator.clipboard.writeText(shownCaption).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  const keys = Object.keys(text);
  const isLong = (k: string) => (post.originalText[k] ?? "").length > 40 || k === "text";

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="bottom"
        className="gap-0 overflow-hidden p-0 data-[side=bottom]:h-dvh md:data-[side=bottom]:inset-auto md:data-[side=bottom]:top-1/2 md:data-[side=bottom]:left-1/2 md:data-[side=bottom]:h-[min(800px,90dvh)] md:data-[side=bottom]:w-[min(1000px,92vw)] md:data-[side=bottom]:-translate-x-1/2 md:data-[side=bottom]:-translate-y-1/2 md:data-[side=bottom]:rounded-xl md:data-[side=bottom]:border md:data-[side=bottom]:shadow-xl"
      >
        <SheetTitle className="sr-only">{post.format === "story" ? "Edit story" : "Edit post"}</SheetTitle>
        <SheetDescription className="sr-only">Change the words, copy the caption, or download the image.</SheetDescription>
        <div className="flex h-full min-h-0 flex-col md:flex-row">
          {/* Preview */}
          <div className="flex shrink-0 items-center justify-center border-b bg-muted/50 px-4 pt-12 pb-4 md:flex-1 md:border-r md:border-b-0 md:p-8">
            <div ref={setBox} className="relative h-[40dvh] w-full md:h-full">
              <div
                className="absolute top-1/2 left-1/2 overflow-hidden rounded-sm shadow-md ring-1 ring-foreground/10"
                style={{ width: post.width * scale, height: post.height * scale, transform: "translate(-50%, -50%)" }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- shown until the live template is ready */}
                {!ready && <img src={post.imageUrl} alt="" className="absolute inset-0 size-full object-cover" />}
                <iframe
                  ref={iframeRef}
                  src={post.templateUrl}
                  onLoad={onLoad}
                  title="Post preview"
                  tabIndex={-1}
                  scrolling="no"
                  className="pointer-events-none origin-top-left border-0"
                  style={{ width: post.width, height: post.height, transform: `scale(${scale})`, opacity: ready ? 1 : 0 }}
                />
              </div>
            </div>
          </div>

          {/* Fields */}
          <div className="flex min-h-0 flex-1 flex-col md:w-[380px] md:flex-none">
            <div className="hidden border-b px-5 py-4 pr-12 md:block">
              <div className="text-sm font-semibold">{post.format === "story" ? "Edit story" : "Edit post"}</div>
              <div className="text-xs text-muted-foreground">Changes show in the preview as you type.</div>
            </div>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
              {keys.map((k) => (
                <div key={k} className="space-y-1.5">
                  <Label htmlFor={`post-${k}`}>{fieldLabel(k)}</Label>
                  {isLong(k) ? (
                    <Textarea
                      id={`post-${k}`}
                      className="min-h-[72px] resize-y"
                      value={text[k]}
                      maxLength={300}
                      onChange={(e) => setText((t) => ({ ...t, [k]: e.target.value }))}
                    />
                  ) : (
                    <Input
                      id={`post-${k}`}
                      value={text[k]}
                      maxLength={300}
                      onChange={(e) => setText((t) => ({ ...t, [k]: e.target.value }))}
                    />
                  )}
                </div>
              ))}
              {previewError && (
                <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{previewError}</p>
              )}

              {caption != null && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="post-caption">Caption</Label>
                    <Button type="button" variant="ghost" size="xs" onClick={copyCaption}>
                      {copied ? <Check /> : <Copy />} {copied ? "Copied" : "Copy"}
                    </Button>
                  </div>
                  <Textarea
                    id="post-caption"
                    className="min-h-[140px] resize-y"
                    value={shownCaption ?? ""}
                    maxLength={2200}
                    onChange={(e) => setCaption(e.target.value)}
                  />
                </div>
              )}
            </div>

            <div className="space-y-2 border-t px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {status === "rendering" && (
                <p className="inline-flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" /> Making your image…
                </p>
              )}
              {message && status !== "rendering" && <p className="text-sm text-muted-foreground">{message}</p>}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="lg"
                  onClick={reset}
                  disabled={!!status || (!saved.edited && same(text, post.originalText))}
                  title="Reset to original"
                >
                  <RotateCcw /> Reset
                </Button>
                <div className="flex-1" />
                <Button type="button" variant="outline" size="lg" onClick={download} disabled={!!status || !!previewError}>
                  <Download /> Download
                </Button>
                <Button type="button" size="lg" onClick={save} disabled={!!status || !dirty || !!previewError}>
                  {status === "saving" ? "Saving…" : "Save"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
