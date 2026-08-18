import { pipeline } from '@huggingface/transformers';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(process.env.CMV_EVAL_DB, { readOnly: true });
const rows = db.prepare(`SELECT id, title, embedding_text FROM observations`).all();
const TRUTH = {
  'schema drift': /MongoInterviewApplicant|MongoUserAssessment|job_opening_id|FieldDoesNotExist|Incompatible/i,
  'why did saving break': /\.save\(\)|Document Save|save calls/i,
  'crash loading documents': /CRASH Loading|FieldDoesNotExist/i,
};
const MODELS = [
  ['all-MiniLM-L6-v2 (current)', 'Xenova/all-MiniLM-L6-v2', ''],
  ['bge-small-en-v1.5', 'Xenova/bge-small-en-v1.5', 'Represent this sentence for searching relevant passages: '],
  ['gte-small', 'Xenova/gte-small', ''],
];
const dot = (a,b)=>{let s=0;for(let i=0;i<a.length;i++)s+=a[i]*b[i];return s};

for (const [label, id, qPrefix] of MODELS) {
  let ex;
  try { ex = await pipeline('feature-extraction', id); }
  catch (e) { console.log(`${label}: LOAD FAILED ${String(e).slice(0,60)}`); continue; }
  const t0 = Date.now();
  const vecs = [];
  for (let i = 0; i < rows.length; i += 64) {
    const out = await ex(rows.slice(i, i+64).map(r => r.embedding_text || r.title), { pooling: 'mean', normalize: true });
    for (const v of out.tolist()) vecs.push(Float32Array.from(v));
  }
  const secs = ((Date.now()-t0)/1000).toFixed(0);
  const ranks = [];
  for (const [q, truth] of Object.entries(TRUTH)) {
    const out = await ex([qPrefix + q], { pooling: 'mean', normalize: true });
    const qv = Float32Array.from(out.tolist()[0]);
    const scored = rows.map((r, i) => ({ t: r.title, s: dot(qv, vecs[i]) })).sort((a,b)=>b.s-a.s);
    const idx = scored.findIndex(r => truth.test(r.t));
    ranks.push(`${q.slice(0,22).padEnd(22)} rank ${idx === -1 ? '>N' : String(idx+1).padStart(3)}`);
  }
  console.log(`\n${label}  (embed ${rows.length} rows in ${secs}s)`);
  for (const r of ranks) console.log('   ', r);
}
