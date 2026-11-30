"use client";

import { useTransition } from "react";
import { MessageCircle, Phone } from "lucide-react";
import { toast } from "sonner";
import { firstName, smsUrl, telUrl } from "@/lib/sms";
import { copyInTap } from "@/lib/clipboard";
import { Button } from "@/components/ui/button";
import { passNewAgentCard, startNewAgentText } from "./newAgentActions";

/**
 * A newly licensed agent's contact row. Same Text / Call / Pass hand-offs as
 * the listing cards, but the text is the "Newly licensed" template (its first
 * message, with the second copied to the clipboard) rather than a pitch about
 * a listing they don't have yet.
 */
export function NewAgentActions({
  agentId,
  agentName,
  phone,
  variantId,
  text1,
  text2,
}: {
  agentId: string;
  agentName: string | null;
  phone: string | null;
  variantId: string | null;
  text1: string | null;
  text2: string | null;
}) {
  const [isPending, startTransition] = useTransition();
  const callHref = telUrl(phone);
  const name = firstName(agentName) ?? "agent";

  const textButton = (
    <>
      <MessageCircle />
      Text {name}
    </>
  );

  return (
    <div className="flex items-center gap-2 flex-wrap">
      {phone ? (
        <Button asChild>
          <a
            href={smsUrl(phone, "")}
            onClick={(e) => {
              // Filled in on the click, not in the markup: the link's shape
              // depends on the device, which the server can't see.
              e.currentTarget.href = smsUrl(phone, text1 ?? "");
              if (text2) {
                copyInTap(text2);
                toast("Second text copied");
              }
              startNewAgentText(agentId, variantId).catch(() => {});
            }}
          >
            {textButton}
          </a>
        </Button>
      ) : (
        <Button disabled>{textButton}</Button>
      )}

      {callHref ? (
        <Button variant="outline" asChild>
          <a href={callHref}>
            <Phone />
            Call
          </a>
        </Button>
      ) : (
        <Button variant="outline" disabled>
          <Phone />
          Call
        </Button>
      )}

      <Button
        variant="ghost"
        className="text-muted-foreground"
        disabled={isPending}
        onClick={() =>
          startTransition(() => {
            passNewAgentCard(agentId);
          })
        }
      >
        Pass
      </Button>
    </div>
  );
}
