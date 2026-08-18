/**
 * S2: skill names, descriptions and tags are rendered into the hook's
 * additionalContext, which lands beside system content. Left raw, a description
 * is an injection channel that needs no tool call to fire.
 */
export function sanitizeForInjection(raw: string, maxLength = 200): string {
  const flattened = raw
    // Strip C0/C1 controls (newlines included) so nothing can forge a new line
    // or a fake block boundary in the rendered hint.
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    // Bidi overrides can visually reorder text to hide content from a reviewer.
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return flattened.length <= maxLength
    ? flattened
    : flattened.slice(0, maxLength - 1).trimEnd() + '…';
}
