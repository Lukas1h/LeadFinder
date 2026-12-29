/**
 * Replaces `{key}` placeholders in a social-kit caption with the post's own
 * text (kit.json defaults merged with the agent's saved edits). Unknown
 * placeholders are left as they are, so a missing value never blanks a line.
 */
export function fillCaption(caption: string, text: Record<string, string>): string {
  return caption.replace(/\{([^{}]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(text, key) ? text[key] : match,
  );
}
