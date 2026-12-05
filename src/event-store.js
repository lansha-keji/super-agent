import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

// Keep the event stream out of the chat store. A delivery writes one row even after years of history.
export function openEventStore(directory) {
  const db = new DatabaseSync(join(directory, 'events.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records (kind TEXT, id TEXT, payload TEXT NOT NULL, PRIMARY KEY(kind,id))');
  const data = { projects: [], events: [], batches: [] };
  const legacy = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='state'").get();
  const write = db.prepare('INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload');
  function save(changes) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [kind, records] of Object.entries(changes)) {
        for (const record of records) write.run(kind, kind==='events' ? record.key : record.id, JSON.stringify(record));
      }
      db.exec('COMMIT');
    } catch(error) { db.exec('ROLLBACK'); throw error; }
  }
  if (legacy) {
    const row=db.prepare('SELECT payload FROM state WHERE id=1').get();
    if(row) save(JSON.parse(row.payload));
    db.exec('DROP TABLE state');
  }
  for(const row of db.prepare('SELECT kind,payload FROM records ORDER BY rowid').iterate()) data[row.kind].push(JSON.parse(row.payload));
  return { data, save, close:()=>db.close() };
}
