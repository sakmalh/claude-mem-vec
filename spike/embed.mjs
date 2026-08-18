import { pipeline } from '@huggingface/transformers';

const t0 = Date.now();
const extractor = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
console.log(`model load: ${Date.now() - t0} ms`);

const texts = [
  'MongoInterviewApplicant will crash loading job_opening_id from backend',
  'Dependency version mismatch: ha-data pins diverged across services',
  'Extract wellness status computation to a shared function',
];

const t1 = Date.now();
const out = await extractor(texts, { pooling: 'mean', normalize: true });
const perEmbed = (Date.now() - t1) / texts.length;
console.log(`dims: ${out.dims}  per-embed: ${perEmbed.toFixed(1)} ms`);

const vecs = out.tolist().map((v) => Float32Array.from(v));
console.log('length:', vecs[0].length, ' type:', vecs[0].constructor.name);
const norm = Math.hypot(...vecs[0]);
console.log('L2 norm (expect ~1):', norm.toFixed(6));

const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
console.log('cos(0,1) unrelated :', dot(vecs[0], vecs[1]).toFixed(4));
console.log('cos(0,0) self      :', dot(vecs[0], vecs[0]).toFixed(4));

// The paraphrase case FTS5 fails on today.
const q = await extractor(['schema drift'], { pooling: 'mean', normalize: true });
const qv = Float32Array.from(q.tolist()[0]);
vecs.forEach((v, i) => console.log(`  "schema drift" vs [${i}]:`, dot(qv, v).toFixed(4)));
