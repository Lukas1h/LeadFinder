"use client";

import { useRef, useState } from "react";
import { Check, ChevronRight, ImageIcon, Loader2, Trash2, Upload, UserRound } from "lucide-react";
import type { DashboardAgent } from "@/lib/agentDashboardTypes";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

type ImageKind = "headshot" | "logo";

const TEXT_FIELDS: { key: Exclude<keyof DashboardAgent, ImageKind>; label: string; placeholder?: string }[] = [
  { key: "name", label: "Name" },
  { key: "phone", label: "Phone" },
  { key: "brokerage", label: "Brokerage" },
  { key: "license", label: "License line", placeholder: "DRE #01234567" },
];
const ALL_KEYS = ["name", "phone", "brokerage", "license", "headshot", "logo"] as const;

/** "Your details" — sidebar entry that opens a sheet; used on the social posts. */
export function DetailsForm({ token, agent }: { token: string; agent: DashboardAgent }) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(ALL_KEYS.map((k) => [k, agent[k] ?? ""])),
  );
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [error, setError] = useState<string | null>(null);

  async function persist(next: Record<string, string>): Promise<boolean> {
    setState("saving");
    setError(null);
    const body = Object.fromEntries(ALL_KEYS.map((k) => [k, next[k].trim() || null]));
    const res = await fetch(`/api/a/${token}/details`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (res?.ok) {
      setState("saved");
      return true;
    }
    setState("error");
    setError((await res?.json().catch(() => null))?.error ?? "Couldn't save. Try again.");
    return false;
  }

  function save(e: React.FormEvent) {
    e.preventDefault();
    persist(values);
  }

  /** Upload/remove saves right away, together with the other fields as they stand. */
  async function setImage(kind: ImageKind, url: string) {
    const next = { ...values, [kind]: url };
    setValues(next);
    await persist(next);
  }

  return (
    <Sheet>
      <SheetTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-accent/60"
        >
          <UserRound className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">Your details</span>
            <span className="block truncate text-xs text-muted-foreground">Used on your social posts</span>
          </span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
        </button>
      </SheetTrigger>
      <SheetContent side="right" className="w-full gap-0 sm:max-w-md">
        <form onSubmit={save} className="flex h-full min-h-0 flex-col">
          <SheetHeader className="border-b">
            <SheetTitle>Your details</SheetTitle>
            <SheetDescription>These show up on your social posts.</SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
            {TEXT_FIELDS.map((f) => (
              <div key={f.key} className="space-y-1.5">
                <Label htmlFor={`details-${f.key}`}>{f.label}</Label>
                <Input
                  id={`details-${f.key}`}
                  value={values[f.key]}
                  placeholder={f.placeholder}
                  maxLength={120}
                  onChange={(e) => {
                    setValues((v) => ({ ...v, [f.key]: e.target.value }));
                    setState("idle");
                  }}
                />
              </div>
            ))}
            <ImageField token={token} kind="headshot" label="Headshot" url={values.headshot} onChange={(u) => setImage("headshot", u)} />
            <ImageField token={token} kind="logo" label="Logo" url={values.logo} onChange={(u) => setImage("logo", u)} />
          </div>
          <SheetFooter className="border-t pb-[max(1rem,env(safe-area-inset-bottom))]">
            {state === "saved" && (
              <p className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                <Check className="size-4" /> Saved
              </p>
            )}
            {error && <p className="text-sm text-destructive">{error}</p>}
            <Button type="submit" size="lg" disabled={state === "saving"}>
              {state === "saving" ? "Saving…" : "Save details"}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

function ImageField({
  token,
  kind,
  label,
  url,
  onChange,
}: {
  token: string;
  kind: ImageKind;
  label: string;
  url: string;
  onChange: (url: string) => Promise<void>;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<null | "upload" | "remove">(null);
  const [error, setError] = useState<string | null>(null);

  async function pick(file: File) {
    setBusy("upload");
    setError(null);
    try {
      const blob = await downscale(file, kind);
      const body = new FormData();
      body.append("file", blob.file);
      body.append("kind", kind);
      const res = await fetch(`/api/a/${token}/upload`, { method: "POST", body }).catch(() => null);
      const data = (await res?.json().catch(() => null)) as { url?: string; error?: string } | null;
      if (!res?.ok || !data?.url) throw new Error(data?.error ?? "Upload didn't work. Try again.");
      await onChange(data.url);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(null);
  }

  async function remove() {
    setBusy("remove");
    setError(null);
    await onChange("");
    setBusy(null);
  }

  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      <div className="flex items-center gap-3">
        <div
          className={cn(
            "flex shrink-0 items-center justify-center overflow-hidden border bg-muted",
            kind === "headshot" ? "size-14 rounded-full" : "h-14 w-24 rounded-md p-1.5",
          )}
        >
          {busy === "upload" ? (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          ) : url ? (
            // eslint-disable-next-line @next/next/no-img-element -- user-uploaded image
            <img src={url} alt="" className={kind === "headshot" ? "size-full object-cover" : "size-full object-contain"} />
          ) : kind === "headshot" ? (
            <UserRound className="size-5 text-muted-foreground" />
          ) : (
            <ImageIcon className="size-5 text-muted-foreground" />
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" disabled={!!busy} onClick={() => inputRef.current?.click()}>
            <Upload /> {busy === "upload" ? "Uploading…" : url ? "Replace" : "Upload"}
          </Button>
          {url && (
            <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={remove}>
              <Trash2 /> Remove
            </Button>
          )}
        </div>
        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) pick(f);
          }}
        />
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** Fit within 1200px. JPEG 0.9, except PNG logos stay PNG (transparency). */
async function downscale(file: File, kind: ImageKind): Promise<{ file: File }> {
  const keepPng = kind === "logo" && file.type === "image/png";
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) throw new Error("That file isn't an image we can read.");
  const MAX = 1200;
  const ratio = Math.min(1, MAX / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * ratio);
  const h = Math.round(bitmap.height * ratio);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Couldn't read the image.");
  if (!keepPng) {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
  }
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const type = keepPng ? "image/png" : "image/jpeg";
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, type, keepPng ? undefined : 0.9));
  if (!blob) throw new Error("Couldn't read the image.");
  if (blob.size > 4 * 1024 * 1024) throw new Error("That image is too big. Try a smaller one.");
  const base = file.name.replace(/\.[^.]+$/, "") || kind;
  return { file: new File([blob], `${base}.${keepPng ? "png" : "jpg"}`, { type }) };
}
