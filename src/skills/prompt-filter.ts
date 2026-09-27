/**
 * Text that no person wrote carries no intent to match a skill against.
 *
 * The prompt hook sees everything Claude Code submits as a prompt, and a fifth of
 * that in the real log was machine text: task notifications from background jobs,
 * pasted stack traces, log lines, slash-command output. Three quarters of those
 * fired, because a traceback is dense with vocabulary that some skill shares. The
 * hint block those produced was answered by nothing, every time (docs/shortlist.md).
 *
 * Kept deliberately narrow: a leading system tag, or an opening line that reads as
 * program output. A human sentence that happens to mention an error still gets
 * through — "the pytest suite is failing" is exactly the prompt this system exists
 * for.
 */

/** Tags Claude Code wraps around text it generated itself. */
const SYSTEM_TAG = /^\s*<(task-notification|system-reminder|local-command-caveat|local-command-stdout|command-name|command-message)\b/i;

/**
 * An opening line that is program output rather than prose. Anchored to the start so
 * a sentence *about* a traceback does not match.
 */
const PROGRAM_OUTPUT = [
  /^\s*Traceback \(most recent call last\)/,
  /^\s*(INFO|DEBUG|WARN(ING)?|ERROR|FATAL|TRACE)[: ]/,
  /^\s*\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/, // timestamped log line
  /^\s*\(Use `node --trace-warnings/,
  /^\s*\(node:\d+\) /, // node process warning
  /^\s*at \S+ \(.+:\d+:\d+\)\s*$/, // bare stack frame
  /^\s*\{\s*"[^"]+"\s*:/, // a JSON object
];

/** True when the text was produced by a tool or the harness, not typed by a person. */
export function isMachinePrompt(prompt: string): boolean {
  if (SYSTEM_TAG.test(prompt)) return true;
  const firstLine = prompt.trimStart().split('\n', 1)[0] ?? '';
  return PROGRAM_OUTPUT.some((re) => re.test(firstLine));
}

/**
 * A single word is an acknowledgement, not a task. "continue" reached the ranker
 * 11 times in the real log and was answered with a skill every time; there is no
 * intent in it to match. Two words is the floor — "make slides" is a real request.
 */
export function isBarePrompt(prompt: string): boolean {
  return prompt.trim().split(/\s+/).filter(Boolean).length < 2;
}

/** The one check the hook, the worker and `cmv skills why` all apply. */
export const skipPrompt = (prompt: string): boolean => isBarePrompt(prompt) || isMachinePrompt(prompt);
