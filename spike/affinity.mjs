import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE t (i INTEGER, t TEXT, a);`);
const big = 1787015484675;
db.prepare('INSERT INTO t VALUES (?,?,?)').run(big, big, big);
console.log('bound as JS number ->', JSON.stringify(
  db.prepare('SELECT typeof(i) i, typeof(t) t, typeof(a) a, i AS iv FROM t').get()));
db.prepare('INSERT INTO t VALUES (?,?,?)').run(BigInt(big), BigInt(big), BigInt(big));
console.log('bound as BigInt    ->', JSON.stringify(
  db.prepare('SELECT typeof(i) i, typeof(t) t, typeof(a) a FROM t LIMIT 1 OFFSET 1').get()));
