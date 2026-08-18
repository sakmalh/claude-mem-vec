/**
 * S6: FTS5 MATCH takes a query language, not a plain string. Bare user text can
 * change the query's meaning (OR, NEAR, prefix *, column filters) or raise a
 * syntax error. Every term is emitted as a quoted phrase, which FTS5 treats as
 * a literal, so no operator survives.
 */
export function toFtsQuery(raw: string): string {
  const terms = raw
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((t) => t.length > 0 && t.length <= 64)
    .slice(0, 32);

  if (terms.length === 0) return '';
  return terms.map((t) => `"${t.replaceAll('"', '""')}"`).join(' OR ');
}
