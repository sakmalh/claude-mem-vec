/**
 * How a skill is turned into retrieval keys.
 *
 * One vector per skill was the original design, and it fails on the prompts people
 * actually type. A description is not one idea: it is a summary sentence plus a list
 * of trigger conditions ("Use when...", "Triggers on..."), and averaging them into a
 * single 384-dimension point blurs every individual trigger into the mean.
 *
 * Measured on 12 real prompts against a 191-skill registry, embedding each sentence
 * separately and scoring a skill by its *closest* sentence lifts top-1 from 5/12 to
 * 9/12 and top-3 from 9/12 to 12/12 — while leaving distances on unrelated prompts
 * essentially unmoved, so the gate does not get louder. "give me ideas for what to
 * build" reaches `brainstorming` only through the one sentence that mentions ideas;
 * the mean of that description is nowhere near it.
 */

/** The chunk holding the whole description. Index 0 by construction — the gate reads it. */
export const WHOLE_DESCRIPTION_CHUNK = 0;

/** Chunks per skill. The vec0 rowid packs skill and chunk index, so this bounds the shift. */
export const MAX_SKILL_CHUNKS = 8;

/** Chunk ids reserved per skill. Must exceed MAX_SKILL_CHUNKS and stay a power of two. */
export const CHUNK_ID_STRIDE = 16;

/** Too short to carry meaning on its own; folded into the whole-description chunk instead. */
const MIN_CHUNK_CHARS = 12;

/** Keeps a sentence chunk within the embedding model's window without a tokenizer. */
const MAX_CHUNK_CHARS = 400;

/**
 * The retrieval keys for one skill: the whole description first, then each sentence
 * of it.
 *
 * Every chunk is prefixed with the skill name. A bare trailing clause ("Triggers on
 * 'ideate', 'refine the idea'") is ambiguous on its own, and the name is both short
 * and the single most discriminating token a skill has.
 */
export function skillChunks(name: string, description: string): string[] {
  // Chunk 0 is deliberately byte-identical to the single key this index used before
  // sentences were added — untruncated, newline-separated. The gate reads only this
  // chunk, so keeping it unchanged means the threshold calibration still holds.
  const whole = `${name}\n${description}`;

  const sentences = description
    // Sentence ends, and semicolons — descriptions routinely chain triggers with them.
    .split(/(?<=[.!?])\s+|;\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= MIN_CHUNK_CHARS)
    .map((s) => `${name}. ${s}`.slice(0, MAX_CHUNK_CHARS));

  // Deduplicated because a one-sentence description would otherwise be embedded twice,
  // which costs a chunk slot and buys nothing.
  const out: string[] = [];
  for (const c of [whole, ...sentences]) {
    if (!out.includes(c)) out.push(c);
    if (out.length >= MAX_SKILL_CHUNKS) break;
  }
  return out;
}

/**
 * vec0 gives one integer rowid per row, so skill and chunk index are packed into it.
 * That keeps "replace every vector for this skill" a range delete and needs no
 * separate id sequence to stay consistent with the skills table.
 */
export const chunkRowid = (skillId: number, index: number): bigint =>
  BigInt(skillId) * BigInt(CHUNK_ID_STRIDE) + BigInt(index);
