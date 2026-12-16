import type { AutomationSource } from "../spec";
import { coldQueueSource } from "../coldQueue";
import { firstReplySource } from "../firstReply";
import { coldFollowUpSource } from "./coldFollowUp";
import { linkNudgeSource } from "./linkNudge";
import { listingNewsSource } from "./listingNews";

/** Every automation source, keyed by the `trigger.source` a spec names. */
export const SOURCES: Record<string, AutomationSource> = {
  [coldFollowUpSource.key]: coldFollowUpSource,
  [linkNudgeSource.key]: linkNudgeSource,
  [listingNewsSource.key]: listingNewsSource,
  [coldQueueSource.key]: coldQueueSource,
  [firstReplySource.key]: firstReplySource,
};

/** Look up a source by key; undefined when a spec names one that isn't registered. */
export function getSource(key: string): AutomationSource | undefined {
  return SOURCES[key];
}
