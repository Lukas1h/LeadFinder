import type { Agent, DashboardAgentDetails } from "@/db/schema";
import { renderSocialPost, type RenderSocialAgent } from "@/lib/renderSocialPost";

/**
 * Shared pieces for rendering an approved social-kit post for the agent
 * dashboard: the single-post render route and the zip download route both use
 * these so edited posts come out identical in both places.
 */

export const KIT_TEMPLATE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/;

export function slugify(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Effective agent details for a rendered post: dashboard.details over the
 * agents row. License, headshot and logo come only from the dashboard details.
 */
export function dashboardRenderAgent(
  details: DashboardAgentDetails | null | undefined,
  agentRow: Pick<Agent, "name" | "phone" | "brokerage"> | null | undefined,
): RenderSocialAgent {
  const d = details ?? {};
  return {
    name: d.name ?? agentRow?.name ?? null,
    phone: d.phone ?? agentRow?.phone ?? null,
    brokerage: d.brokerage ?? agentRow?.brokerage ?? null,
    license: d.license ?? null,
    headshot: d.headshot ?? null,
    logo: d.logo ?? null,
  };
}

export interface KitPostRenderSpec {
  template: string;
  width: number;
  height: number;
  /** Effective keys of the post's text map (for validating edits). */
  allowedKeys: Set<string>;
}

/**
 * Validates one kit.json post definition's template and size. The error
 * strings are the same ones the render route returns (HTTP 400).
 */
export function kitPostRenderSpec(postDef: unknown): { spec: KitPostRenderSpec } | { error: string } {
  if (!postDef || typeof postDef !== "object" || Array.isArray(postDef)) {
    return { error: "Unknown post" };
  }
  const { template, width, height, text } = postDef as {
    template?: unknown;
    width?: unknown;
    height?: unknown;
    text?: unknown;
  };
  if (typeof template !== "string" || !KIT_TEMPLATE_RE.test(template)) {
    return { error: "This post has no valid template" };
  }
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > 4096 ||
    height > 4096
  ) {
    return { error: "This post has no valid size" };
  }
  const allowedKeys = new Set(
    text && typeof text === "object" && !Array.isArray(text)
      ? Object.keys(text as Record<string, unknown>)
      : [],
  );
  return { spec: { template, width, height, allowedKeys } };
}

export function kitTemplateBaseUrl(origin: string, token: string, mediaId: string): string {
  return `${origin}/api/a/${encodeURIComponent(token)}/kit/${mediaId}/`;
}

export interface RenderDashboardKitPostInput {
  /** Request origin, so the template loads through our own kit proxy. */
  origin: string;
  token: string;
  mediaId: string;
  template: string;
  width: number;
  height: number;
  /** Effective words (saved/unsaved); omitted fields keep kit.json's values. */
  text?: Record<string, string>;
  agent?: RenderSocialAgent | null;
}

/**
 * Renders one kit post to a JPEG with the agent's words and effective agent
 * details, loading the template through our own kit proxy (Blob serves .html
 * as an attachment, which Chrome aborts as a download).
 */
export async function renderDashboardKitPost({
  origin,
  token,
  mediaId,
  template,
  width,
  height,
  text,
  agent,
}: RenderDashboardKitPostInput): Promise<Buffer> {
  return renderSocialPost({
    templateBaseUrl: kitTemplateBaseUrl(origin, token, mediaId),
    post: { template, width, height },
    text,
    agent,
  });
}
