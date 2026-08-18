import { MongoClient, Binary } from 'mongodb';
const c = new MongoClient(process.env.CMV_TEST_MONGODB_URI);
await c.connect();
const db = c.db('cmv_diag_' + Date.now());
const col = db.collection('skills');

await db.createCollection('skills');          // explicit: search index needs it to exist
console.log('collection created');
await col.createSearchIndex({
  name: 'skills_vec', type: 'vectorSearch',
  definition: { fields: [
    { type: 'vector', path: 'embedding', numDimensions: 384, similarity: 'cosine' },
    { type: 'filter', path: 'enabled' },
  ]},
});
for (let i = 0; i < 60; i++) {
  const [ix] = await col.listSearchIndexes().toArray();
  if (ix?.queryable) { console.log(`index queryable after ${i}s`); break; }
  await new Promise(r => setTimeout(r, 1000));
}

const v = new Float32Array(384); v[0] = 1;
await col.insertOne({ name: 'target', enabled: true, embedding: Binary.fromFloat32Array(v) });

const q = () => col.aggregate([
  { $vectorSearch: { index: 'skills_vec', path: 'embedding', queryVector: Array.from(v),
                     numCandidates: 100, limit: 5, filter: { enabled: true } } },
  { $project: { name: 1, _id: 0, score: { $meta: 'vectorSearchScore' } } },
]).toArray();

const t0 = Date.now();
for (let i = 0; i < 30; i++) {
  const r = await q();
  if (r.length) { console.log(`doc searchable after ${Date.now() - t0}ms:`, JSON.stringify(r)); break; }
  if (i === 29) console.log('never became searchable within 15s');
  await new Promise(r => setTimeout(r, 500));
}
await db.dropDatabase();
await c.close();
