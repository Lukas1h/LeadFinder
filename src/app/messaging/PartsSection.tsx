"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Archive, Copy, Pencil, Plus, Puzzle, Trash2 } from "lucide-react";
import {
  archivePart,
  createPart,
  createPartVersion,
  deletePartVersion,
  updatePart,
  updatePartVersion,
  type PartVersionWithStats,
  type PartWithStats,
} from "./partActions";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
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

const tag = (name: string) => `{{> ${name}}}`;

/**
 * The Messaging page's "Parts" section: reusable `{{> name}}` snippets whose
 * versions rotate per send, with per-version stats (message_sends.part_picks).
 */
export function PartsSection({ parts }: { parts: PartWithStats[] }) {
  const active = parts.filter((p) => !p.archived);
  const archived = parts.filter((p) => p.archived);

  return (
    <div>
      <div className="flex items-center justify-between gap-4 mb-1">
        <h2 className="text-lg font-semibold text-foreground">Parts</h2>
        <PartForm
          trigger={
            <Button variant="outline" size="sm">
              <Plus />
              Add part
            </Button>
          }
        />
      </div>
      <p className="text-xs text-muted-foreground mb-3">
        Put <code className="font-mono">{tag("name")}</code> in any template; each send picks one of the part&rsquo;s
        enabled versions by weight, the same one every time for a given agent and template.
      </p>

      {active.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 text-center py-10 text-muted-foreground">
          <Puzzle className="size-8" />
          <p>No parts yet — add one to rotate a greeting or sign-off across templates.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {active.map((part) => (
            <PartCard key={part.id} part={part} />
          ))}
        </div>
      )}

      {archived.length > 0 && (
        <details className="group/archived-parts mt-6">
          <summary className="text-sm font-medium text-muted-foreground cursor-pointer select-none w-fit">
            Archived parts ({archived.length})
          </summary>
          <div className="flex flex-col gap-2 mt-3">
            {archived.map((part) => (
              <div key={part.id} className="rounded-lg border border-border/70 p-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <code className="font-mono text-sm text-foreground">{tag(part.name)}</code>
                  <span className="text-xs text-muted-foreground">
                    {part.versions.length} version{part.versions.length === 1 ? "" : "s"} ·{" "}
                    {part.versions.reduce((sum, v) => sum + v.stats.sends, 0)} sent
                  </span>
                </div>
                {part.description && <p className="text-xs text-muted-foreground mt-1">{part.description}</p>}
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function CopyTagButton({ name }: { name: string }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-7 text-muted-foreground"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(tag(name));
          toast.success(`Copied ${tag(name)}`);
        } catch {
          toast.error("Couldn't copy");
        }
      }}
    >
      <Copy />
      <span className="sr-only">Copy tag</span>
    </Button>
  );
}

function PartCard({ part }: { part: PartWithStats }) {
  const [isPending, startTransition] = useTransition();
  const versions = part.versions.filter((v) => !v.archived);
  const totalSent = part.versions.reduce((sum, v) => sum + v.stats.sends, 0);

  const handleArchive = () => {
    startTransition(async () => {
      const result = await archivePart(part.id);
      if (result.error) {
        toast.error(result.error);
        return;
      }
      toast.success(`Archived ${tag(part.name)}`);
    });
  };

  return (
    <Card className="p-4 gap-3">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-1 flex-wrap">
            <code className="font-mono font-semibold text-foreground">{tag(part.name)}</code>
            <CopyTagButton name={part.name} />
          </div>
          {part.description && <p className="text-xs text-muted-foreground/80 mt-0.5">{part.description}</p>}
          <p className="text-xs text-muted-foreground mt-1">
            {versions.length} version{versions.length === 1 ? "" : "s"} · {totalSent} sent total
          </p>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <PartForm
            part={part}
            trigger={
              <Button variant="ghost" size="icon">
                <Pencil />
                <span className="sr-only">Edit part</span>
              </Button>
            }
          />
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="ghost" size="icon" className="text-muted-foreground" disabled={isPending}>
                <Archive />
                <span className="sr-only">Archive part</span>
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Archive {tag(part.name)}?</AlertDialogTitle>
                <AlertDialogDescription>
                  Only possible once no enabled variant uses it. Its versions and stats are kept.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={handleArchive}>Archive</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>

      <div className="bg-muted/30 rounded-lg border-l-2 border-border pl-3 pr-2 py-1">
        {versions.length === 0 ? (
          <p className="text-sm text-muted-foreground/70 py-2">No versions yet — a template using it can&rsquo;t send.</p>
        ) : (
          versions.map((version) => <VersionRow key={version.id} version={version} />)
        )}
      </div>

      <VersionForm
        partId={part.id}
        trigger={
          <Button variant="outline" size="sm" className="self-start">
            <Plus />
            Add version
          </Button>
        }
      />
    </Card>
  );
}

function VersionRow({ version }: { version: PartVersionWithStats }) {
  const [isPending, startTransition] = useTransition();
  const { stats } = version;

  const handleToggle = (checked: boolean) => {
    startTransition(async () => {
      const result = await updatePartVersion(version.id, { enabled: checked });
      if (result.error) toast.error(result.error);
    });
  };

  const handleDelete = () => {
    startTransition(async () => {
      const result = await deletePartVersion(version.id);
      if (result.error) {
        toast.error(result.error);
        return;
      }
      toast.success(result.archived ? `Archived "${version.label}"` : `Deleted "${version.label}"`);
    });
  };

  return (
    <div className="border-t border-border/70 py-3 first:border-t-0 first:pt-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-foreground">{version.label}</span>
            {version.weight !== 1 && (
              <Badge variant="outline" title="Share of the rotation next to the other versions">
                Weight {version.weight}
              </Badge>
            )}
            {!version.enabled && <span className="text-xs text-muted-foreground">(disabled)</span>}
          </div>
          <p className="text-sm text-muted-foreground whitespace-pre-wrap line-clamp-3 mt-1">{version.body}</p>
          <div className="flex flex-wrap gap-2 mt-2">
            <Badge variant="secondary">{stats.sends} sent</Badge>
            <Badge variant="secondary">{stats.replied} replied</Badge>
            <Badge variant="secondary">
              {stats.sends > 0 ? `${Math.round(stats.replyRate * 100)}%` : "—"} reply rate
            </Badge>
            <Badge variant="secondary">{stats.booked} booked</Badge>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <Switch checked={version.enabled} onCheckedChange={handleToggle} disabled={isPending} />
          <VersionForm
            partId={version.partId}
            version={version}
            trigger={
              <Button variant="ghost" size="icon">
                <Pencil />
                <span className="sr-only">Edit version</span>
              </Button>
            }
          />
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="ghost" size="icon" className="text-muted-foreground" disabled={isPending}>
                <Trash2 />
                <span className="sr-only">Delete version</span>
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete &ldquo;{version.label}&rdquo;?</AlertDialogTitle>
                <AlertDialogDescription>
                  {stats.sends > 0
                    ? "It has been sent, so it's archived instead: no longer picked, stats kept."
                    : "It hasn't been sent yet — deleting it is safe."}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={handleDelete}>Delete</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    </div>
  );
}

function PartForm({ part, trigger }: { part?: PartWithStats; trigger: React.ReactNode }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [name, setName] = useState(part?.name ?? "");
  const [description, setDescription] = useState(part?.description ?? "");
  const [error, setError] = useState<string | null>(null);
  const isEditing = !!part;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIsSubmitting(true);
    const input = { name, description: description || null };
    const result = isEditing ? await updatePart(part.id, input) : await createPart(input);
    setIsSubmitting(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    toast.success(isEditing ? "Part updated" : "Part added");
    setOpen(false);
    if (!isEditing) {
      setName("");
      setDescription("");
    }
    router.refresh();
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>{isEditing ? "Edit part" : "Add part"}</DialogTitle>
            <DialogDescription>
              Templates use it as <code className="font-mono">{tag(name.trim() || "name")}</code>. Letters, digits and
              underscores, starting with a letter.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4 py-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="part-name">Name</Label>
              <Input
                id="part-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. greeting"
                className="font-mono"
                required
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="part-description">Description</Label>
              <Input
                id="part-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="e.g. Opening line before the pitch"
              />
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting ? "Saving…" : isEditing ? "Save changes" : "Add part"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function VersionForm({
  partId,
  version,
  trigger,
}: {
  partId: string;
  version?: PartVersionWithStats;
  trigger: React.ReactNode;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [label, setLabel] = useState(version?.label ?? "");
  const [body, setBody] = useState(version?.body ?? "");
  const [weight, setWeight] = useState(String(version?.weight ?? 1));
  const [enabled, setEnabled] = useState(version?.enabled ?? true);
  const [error, setError] = useState<string | null>(null);
  const isEditing = !!version;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIsSubmitting(true);
    const input = { label, body, weight: Number(weight), enabled };
    const result = isEditing ? await updatePartVersion(version.id, input) : await createPartVersion(partId, input);
    setIsSubmitting(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    toast.success(isEditing ? "Version updated" : "Version added");
    setOpen(false);
    if (!isEditing) {
      setLabel("");
      setBody("");
      setWeight("1");
      setEnabled(true);
    }
    router.refresh();
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>{isEditing ? "Edit version" : "Add version"}</DialogTitle>
            <DialogDescription>
              Same variables as templates (<code className="font-mono">{"{{firstName}}"}</code>,{" "}
              <code className="font-mono">{"{{street}}"}</code>…), but no other part tags.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4 py-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="version-label">Label</Label>
              <Input
                id="version-label"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. Hey, Hi there"
                required
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="version-body">Text</Label>
              <Textarea
                id="version-body"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Hey {{firstName}},"
                rows={4}
              />
            </div>
            <div className="flex items-end gap-6">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="version-weight">Weight</Label>
                <Input
                  id="version-weight"
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  step="0.01"
                  value={weight}
                  onChange={(e) => setWeight(e.target.value)}
                  className="w-28"
                  required
                />
              </div>
              <div className="flex items-center gap-2 h-9">
                <Switch id="version-enabled" checked={enabled} onCheckedChange={setEnabled} />
                <Label htmlFor="version-enabled">Enabled</Label>
              </div>
            </div>
            <p className="text-xs text-muted-foreground -mt-2">
              How often it&rsquo;s picked next to the part&rsquo;s other enabled versions.
            </p>
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting ? "Saving…" : isEditing ? "Save changes" : "Add version"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
