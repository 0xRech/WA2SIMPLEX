import { DatabaseSync } from 'node:sqlite';
import { openSync,closeSync,chmodSync,mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// One owner process per database. Keep the directory private and backed up.
export class Outbox {
  constructor(path,{now=Date.now,maxAttempts=8,maxPending=1000}={}) {
    if (path!==':memory:') {mkdirSync(dirname(path),{recursive:true,mode:0o700});const fd=openSync(path,'a',0o600);closeSync(fd);chmodSync(path,0o600);}
    Object.assign(this,{now,maxAttempts,maxPending});
    this.db=new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, destination TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','uncertain','dead')),
        attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS outbox_due ON outbox(state,due);
      UPDATE outbox SET state='uncertain' WHERE state='sending';`);
  }
  enqueue({id,destination,payload}) {
    if(typeof id!=='string'||!id||typeof destination!=='string'||!destination||typeof payload?.text!=='string') throw new TypeError('Stable ID, destination and text required');
    const body=JSON.stringify(payload);if(Buffer.byteLength(body)>65536)throw new Error('Text payload too large');
    const existing=this.get(id);if(existing){if(existing.destination!==destination||(existing.state!=='sent'&&existing.payload!==body))throw new Error('Outbox ID collision');return false;}
    if(this.db.prepare("SELECT count(*) n FROM outbox WHERE state IN ('pending','sending','uncertain','dead')").get().n>=this.maxPending)throw new Error('Outbox capacity reached');
    const n=this.now();return this.db.prepare("INSERT INTO outbox VALUES(?,?,?,'pending',0,?,?,?) ON CONFLICT(id) DO NOTHING").run(id,destination,body,n,n,n).changes===1;
  }
  get(id){return this.db.prepare('SELECT * FROM outbox WHERE id=?').get(id);}
  counts(){return Object.fromEntries(this.db.prepare('SELECT state,count(*) n FROM outbox GROUP BY state').all().map(r=>[r.state,r.n]));}
  claim(){const n=this.now();return this.db.prepare(`UPDATE outbox SET state='sending',attempts=attempts+1,updated=? WHERE id=(SELECT id FROM outbox WHERE state='pending' AND due<=? ORDER BY due,created LIMIT 1) RETURNING *`).get(n,n);}
  finish(id,state){if(!['sent','uncertain','dead'].includes(state))throw new Error('Invalid final state');return this.db.prepare("UPDATE outbox SET state=?,updated=?,payload=CASE WHEN ?='sent' THEN '{}' ELSE payload END WHERE id=? AND state='sending'").run(state,this.now(),state,id).changes===1;}
  retry(row){if(row.attempts>=this.maxAttempts)return this.finish(row.id,'dead');const n=this.now(),delay=Math.min(300_000,3000*2**Math.min(row.attempts-1,8));return this.db.prepare("UPDATE outbox SET state='pending',due=?,updated=? WHERE id=? AND state='sending'").run(n+delay,n,row.id).changes===1;}
  async drainOne({ready,send}){
    if(!ready())return false;
    const row=this.claim();if(!row)return false;
    try{await send(row.destination,JSON.parse(row.payload),row.id);}
    catch(error){if(error instanceof NotDispatchedError)this.retry(row);else this.finish(row.id,'uncertain');return true;}
    this.finish(row.id,'sent');return true;
  }
  // Use only after an operator has verified whether an uncertain send was delivered.
  resolve(id,delivered){return this.db.prepare("UPDATE outbox SET state=?,due=?,updated=?,payload=CASE WHEN ?=1 THEN '{}' ELSE payload END WHERE id=? AND state='uncertain'").run(delivered?'sent':'pending',this.now(),this.now(),delivered?1:0,id).changes===1;}
  close(){this.db.close();}
}
// Raise ONLY if the adapter can prove that no send request was dispatched.
export class NotDispatchedError extends Error {}
