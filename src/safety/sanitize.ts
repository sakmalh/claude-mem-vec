/**
 * The tag that fences the injected catalogue. Defined here rather than in hints.ts
 * so the sanitizer and the renderer cannot disagree about what needs neutralising.
 */
export const HINT_BLOCK_TAG = 'available-skills';

/**
 * Matches an opening or closing fence in any form a model would still read as one:
 * either slash position, arbitrary internal whitespace, any case.
 */
const FENCE = new RegExp(`<\\s*/?\\s*${HINT_BLOCK_TAG}\\s*/?\\s*>`, 'gi');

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
    // The fence is the control: everything inside it is framed as untrusted data.
    // A description carrying a literal closing tag would end that frame early and
    // make whatever follows read as though it sits outside the catalogue. General
    // angle brackets are left alone - real descriptions use them, e.g.
    // "make a deck about <file>" - so only the fence itself is neutralised.
    .replace(FENCE, '[tag removed]')
    .replace(/\s+/g, ' ')
    .trim();

  return flattened.length <= maxLength
    ? flattened
    : flattened.slice(0, maxLength - 1).trimEnd() + '…';
}
