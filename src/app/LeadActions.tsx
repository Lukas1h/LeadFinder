"use client";

import { useTransition } from "react";
import { MessageCircle, Bookmark } from "lucide-react";
import { updateListingStatus, markListingsPassed } from "./actions";
import { passNewAgentCard } from "./newAgentActions";
import { SendContactDialog } from "./SendContactDialog";
import { firstName } from "@/lib/sms";
import { Button } from "@/components/ui/button";

export function LeadActions({
  listingId,
  agentLeadId,
  agentName,
  agentPhone,
  altPhone,
  agentEmail,
  address,
  city,
  passListingIds,
}: {
  /** The lead's listing; empty for a listing-less agent lead. */
  listingId: string;
  /**
   * Set instead of a listing for a lead that is an agent (the "Newly
   * licensed" cards): Contact opens the dialog on the agent, Pass takes the
   * card off its section, and there's no Save (nothing to save for later).
   */
  agentLeadId?: string;
  agentName: string | null;
  agentPhone: string | null;
  altPhone?: string | null;
  agentEmail?: string | null;
  address?: string | null;
  city?: string | null;
  /** Agent cards: Pass drops every one of the agent's open listings, not just this one. */
  passListingIds?: string[];
}) {
  const [isPending, startTransition] = useTransition();

  const handleSave = () => {
    startTransition(() => {
      updateListingStatus(listingId, "saved");
    });
  };

  // Triage, not rejection — nobody has been contacted at this point in the
  // funnel, so this is purely Lukas deciding the property isn't for him.
  const handlePass = () => {
    startTransition(() => {
      if (agentLeadId) passNewAgentCard(agentLeadId);
      else if (passListingIds && passListingIds.length > 1) markListingsPassed(passListingIds);
      else updateListingStatus(listingId, "passed");
    });
  };

  return (
    <div className="flex items-center gap-2 flex-wrap">
      <SendContactDialog
        listingId={listingId}
        agentLeadId={agentLeadId}
        type="initial_outreach"
        agentPhone={agentPhone}
        altPhone={altPhone}
        agentEmail={agentEmail ?? null}
        agentName={agentName}
        address={address ?? null}
        city={city ?? null}
        trigger={
          <Button disabled={isPending}>
            <MessageCircle />
            Contact {firstName(agentName) ?? "agent"}
          </Button>
        }
      />

      {!agentLeadId && (
        <Button variant="outline" onClick={handleSave} disabled={isPending}>
          <Bookmark />
          Save
        </Button>
      )}
      <Button variant="ghost" className="text-muted-foreground" onClick={handlePass} disabled={isPending}>
        {passListingIds && passListingIds.length > 1 ? `Pass all ${passListingIds.length}` : "Pass"}
      </Button>
    </div>
  );
}
