import { MongoClient, Binary } from 'mongodb';

const c = new MongoClient(process.env.CMV_MONGODB_URI);
await c.connect();
const db = c.db('cmv_spike');
const col = db.collection('probe');
await col.drop().catch(() => {});

// Does the driver expose the float32 BSON vector subtype?
console.log('Binary.fromFloat32Array:', typeof Binary.fromFloat32Array);
const v = (n) => { const a = new Float32Array(4); a[n] = 1; return Binary.fromFloat32Array(a); };
await col.insertMany([
  { name: 'alpha', embedding: v(0) },
  { name: 'beta',  embedding: v(1) },
  { name: 'gamma', embedding: v(2) },
]);
const stored = await col.findOne({ name: 'alpha' });
console.log('stored subtype:', stored.embedding.sub_type, '(9 = float32 vector)  bytes:', stored.embedding.length());
console.log('round-trip:', Array.from(stored.embedding.toFloat32Array()));

await col.createSearchIndex({
  name: 'probe_vec', type: 'vectorSearch',
  definition: { fields: [{ type: 'vector', path: 'embedding', numDimensions: 4, similarity: 'cosine' }] },
});
process.stdout.write('waiting for index');
for (let i = 0; i < 60; i++) {
  const [ix] = await col.listSearchIndexes().toArray();
  if (ix?.queryable) { console.log(` ready after ${i}s (status ${ix.status})`); break; }
  process.stdout.write('.'); await new Promise((r) => setTimeout(r, 1000));
}
const q = new Float32Array([1, 0, 0, 0]);
const hits = await col.aggregate([
  { $vectorSearch: { index: 'probe_vec', path: 'embedding', queryVector: Array.from(q), numCandidates: 10, limit: 3 } },
  { $project: { name: 1, _id: 0, score: { $meta: 'vectorSearchScore' } } },
]).toArray();
console.log('$vectorSearch:', JSON.stringify(hits));
await c.close();
