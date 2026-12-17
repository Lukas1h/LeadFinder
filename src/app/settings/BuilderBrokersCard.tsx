"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Building2, Trash2 } from "lucide-react";
import { createBuilderBroker, setBuilderBrokerActive, deleteBuilderBroker } from "./actions";
import type { BuilderBroker } from "@/db/schema";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";

/**
 * The builder/corporate brokerage list (builder_brokers table,
 * lib/builderBrokers.ts). A listing whose brokerage matches an active name
 * goes to Unlikely matches — builders' sales reps don't hire
 * photographers, and Opendoor/Redfin have no agent choice to win. Matching
 * ignores case and punctuation, so one entry covers every spelling
 * ("SEKISUI HOUSE PNW, INC." / "…, INC").
 */
export function BuilderBrokersCard({ brokers }: { brokers: BuilderBroker[] }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"builder" | "corporate">("builder");
  const [isPending, startTransition] = useTransition();

  const run = (fn: () => Promise<{ error: string | null }>, ok: string) => {
    startTransition(async () => {
      const result = await fn();
      if (result.error) toast.error(result.error);
      else toast.success(ok);
    });
  };

  const handleAdd = () => {
    run(async () => createBuilderBroker({ name, kind }), "Brokerage added");
    setName("");
  };

  const builders = brokers.filter((b) => b.kind !== "corporate");
  const corporates = brokers.filter((b) => b.kind === "corporate");

  const row = (b: BuilderBroker) => (
    <div key={b.id} className="flex items-center gap-2 py-2 border-b last:border-0 text-sm">
      <div className="flex-1 min-w-0 flex items-center gap-2 flex-wrap">
        <span className={b.active ? "font-medium" : "font-medium text-muted-foreground line-through"}>{b.name}</span>
        {!b.active && <Badge variant="outline">Off</Badge>}
      </div>
      <Switch
        checked={b.active}
        disabled={isPending}
        onCheckedChange={(v) => run(() => setBuilderBrokerActive(b.id, v), v ? "Brokerage on" : "Brokerage off")}
        aria-label={`${b.active ? "Turn off" : "Turn on"} ${b.name}`}
      />
      <Button
        size="icon"
        variant="ghost"
        disabled={isPending}
        onClick={() => run(() => deleteBuilderBroker(b.id), "Brokerage removed")}
        aria-label={`Remove ${b.name}`}
      >
        <Trash2 className="size-4" />
      </Button>
    </div>
  );

  return (
    <Card className="p-4 mb-8 gap-3">
      <div className="flex items-center gap-2">
        <Building2 className="size-4 text-muted-foreground" />
        <h2 className="font-semibold text-foreground text-sm">Builder &amp; corporate brokers</h2>
      </div>
      <p className="text-sm text-muted-foreground">
        Listings from these brokerages go to Unlikely matches — builders&apos; sales reps don&apos;t hire
        photographers, and corporate sellers (Opendoor, Redfin) leave the agent no choice of shooter.
        Matching ignores case and punctuation. Turn one off to stop excluding it without deleting the row.
      </p>

      <div className="flex items-end gap-3 flex-wrap">
        <div className="flex flex-col gap-1.5 flex-1 min-w-44">
          <Label htmlFor="builder-broker-name">Brokerage name</Label>
          <Input
            id="builder-broker-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Dream Finders Homes"
            onKeyDown={(e) => {
              if (e.key === "Enter" && name.trim()) handleAdd();
            }}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="builder-broker-kind">Kind</Label>
          <select
            id="builder-broker-kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as "builder" | "corporate")}
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
          >
            <option value="builder">Builder</option>
            <option value="corporate">Corporate</option>
          </select>
        </div>
        <Button onClick={handleAdd} disabled={isPending || !name.trim()}>
          Add
        </Button>
      </div>

      {brokers.length === 0 && <p className="text-sm text-muted-foreground">No brokerages listed yet.</p>}
      {builders.length > 0 && (
        <div>
          <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mb-1">Builders</p>
          <div className="flex flex-col">{builders.map(row)}</div>
        </div>
      )}
      {corporates.length > 0 && (
        <div>
          <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mb-1">Corporate</p>
          <div className="flex flex-col">{corporates.map(row)}</div>
        </div>
      )}
    </Card>
  );
}
