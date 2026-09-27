/**
 * Turning a tool call into a retrieval query.
 *
 * The prompt hook only sees the opening message, and most work is not described
 * there. This reads the work itself, so a skill can surface at the moment it
 * becomes relevant.
 *
 * Only failing commands qualify, and that narrowness is measured rather than
 * cautious. File writes were tried first and six different gating signals were
 * unable to separate "worth interrupting" from "not worth interrupting" on them
 * (docs/mid-turn-hints.md): absolute distance, top-2 margin, top-5 spread,
 * skill breadth, BM25 over distinctive tokens, and token document frequency.
 * The reason is structural — every file write is "writing some kind of code",
 * and in a 191-skill registry there is always a skill about writing that kind of
 * code. Editing `src/types.ts` lands on `typescript-pro` at distance 0.344,
 * nearer than most genuine matches.
 *
 * A failed command is different. The error text is prose carrying domain
 * vocabulary, and the failures no skill can help with — `command not found`,
 * `Permission denied`, `No such file` — are semantically far from every skill in
 * the registry. Measured: 4/8 true positives with 0/6 false positives, the right
 * skill ranked first in every hit.
 */

/** Enough to characterise the failure without shipping a build log through the embedder. */
const MAX_QUERY_CHARS = 400;

/** Below this there is nothing to embed. */
const MIN_QUERY_CHARS = 12;

export interface ToolActivity {
  readonly toolName?: string | undefined;
  readonly toolInput?: Record<string, unknown> | undefined;
  readonly toolResponse?: string | undefined;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Matched loosely, because every runtime spells failure differently. */
const ERROR_MARKER = /\b(error|exception|traceback|failed|failure|fatal|panic|conflict)\b/i;

/**
 * Failures the user caused rather than the code: a typo, a missing path, a
 * permission. No skill in any registry helps with these, and they are the bulk of
 * what a shell produces on a bad day.
 */
const OPERATOR_ERROR =
  /(command not found|no such file or directory|permission denied|not a directory|directory not empty|no such process|cannot access)/i;

const errorTail = (response: string): string => {
  if (!ERROR_MARKER.test(response) || OPERATOR_ERROR.test(response)) return '';
  // The tail, not the head: stack traces put the cause last and boilerplate first.
  return response.slice(-MAX_QUERY_CHARS);
};

/**
 * A query describing a failure worth offering help with, or null when this tool
 * call is not one.
 */
export function activityQuery(activity: ToolActivity): string | null {
  if (activity.toolName !== 'Bash') return null;

  const tail = errorTail(str(activity.toolResponse));
  if (tail === '') return null;

  const input = activity.toolInput ?? {};
  const query = [str(input['description']), str(input['command']), tail]
    .filter((p) => p.trim().length > 0)
    .join('\n')
    .slice(0, MAX_QUERY_CHARS);

  return query.trim().length >= MIN_QUERY_CHARS ? query : null;
}
