/**
 * Minimal line diff for skill review.
 *
 * S1 depends on this: a changed body is refused until reviewed, and "review" is
 * meaningless without a way to see the change. A dependency would do it better,
 * but this is a few dozen lines and the registry is the wrong place to widen the
 * supply chain.
 */
export interface DiffLine {
  readonly kind: ' ' | '-' | '+';
  readonly text: string;
}

/** Longest common subsequence over lines, then walked back into a diff. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');

  const lcs: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: ' ', text: a[i]! }); i++; j++; }
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) { out.push({ kind: '-', text: a[i]! }); i++; }
    else { out.push({ kind: '+', text: b[j]! }); j++; }
  }
  while (i < a.length) out.push({ kind: '-', text: a[i++]! });
  while (j < b.length) out.push({ kind: '+', text: b[j++]! });
  return out;
}

export interface DiffSummary {
  readonly added: number;
  readonly removed: number;
}

export function summarize(lines: readonly DiffLine[]): DiffSummary {
  return {
    added: lines.filter((l) => l.kind === '+').length,
    removed: lines.filter((l) => l.kind === '-').length,
  };
}

/** Unchanged runs longer than `context` collapse, so a large body stays reviewable. */
export function render(lines: readonly DiffLine[], context = 3): string {
  const keep = new Set<number>();
  lines.forEach((l, idx) => {
    if (l.kind === ' ') return;
    for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) {
      keep.add(k);
    }
  });

  const out: string[] = [];
  let skipping = false;
  lines.forEach((l, idx) => {
    if (keep.has(idx)) {
      out.push(`${l.kind}${l.text}`);
      skipping = false;
    } else if (!skipping) {
      out.push('…');
      skipping = true;
    }
  });
  return out.join('\n');
}
