import { DatabaseSync } from 'node:sqlite'

const queueLimit = 100
const workLimit = 1024 * 1024
const batchWindow = 200
const batchLimit = 10

function decode(row) {
  if (!row) return
  const {id,session,track,payload}=row
  return {id,session:session ?? undefined,track:track ?? undefined,...JSON.parse(payload)}
}

function isBatchable(session,role,batchKey) {
  return session!=null && role==='event' && typeof batchKey==='string' && batchKey.length>0
}

export class InstanceQueue {
  #db
  #maxSessions
  #maxConcurrentTurns

  constructor(file,{maxSessions=100,maxConcurrentTurns=10}={}) {
    this.#db=new DatabaseSync(file)
    this.#maxSessions=maxSessions
    this.#maxConcurrentTurns=maxConcurrentTurns
    try {
      this.#db.exec(`
        PRAGMA busy_timeout=1000;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS sessions(key TEXT PRIMARY KEY) STRICT;
        CREATE TABLE IF NOT EXISTS session_models(
          session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
          model TEXT,
          effort TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS session_subscriptions(
          session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
          payload TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS work(
          sequence INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          session TEXT REFERENCES sessions(key) ON DELETE CASCADE,
          track TEXT,
          role TEXT NOT NULL CHECK(role IN ('event','message','call')),
          state TEXT NOT NULL CHECK(state IN ('pending','processing','interrupted')),
          payload TEXT NOT NULL,
          batch_due INTEGER,
          claim_sequence INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS work_delivery ON work(state,sequence);
        CREATE INDEX IF NOT EXISTS work_session ON work(session,state);
        CREATE INDEX IF NOT EXISTS work_track ON work(track,state);
      `)
      this.#atomic(()=>{
        const columns=this.#db.prepare('PRAGMA table_info(work)').all().map(row=>row.name)
        if (!columns.includes('batch_due')) this.#db.exec('ALTER TABLE work ADD COLUMN batch_due INTEGER')
        if (!columns.includes('claim_sequence')) this.#db.exec('ALTER TABLE work ADD COLUMN claim_sequence INTEGER')
        this.#db.exec(`
          DELETE FROM work WHERE role='call' OR (session IS NULL AND state='processing');
          UPDATE work SET state='interrupted',claim_sequence=NULL WHERE state='processing';
        `)
      })
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  #atomic(work) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result=work()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  sessions() {
    return this.#db.prepare('SELECT key FROM sessions ORDER BY key').all().map(row=>row.key)
  }

  has(session) {
    return !!this.#db.prepare('SELECT 1 FROM sessions WHERE key=?').get(session)
  }

  sessionModel(session) {
    const row=this.#db.prepare('SELECT model,effort FROM session_models WHERE session=?').get(session)
    return {model:row?.model ?? null,effort:row?.effort ?? null}
  }

  setSessionModel(session,{model,effort}) {
    this.#db.prepare(`INSERT INTO session_models(session,model,effort) VALUES(?,?,?)
      ON CONFLICT(session) DO UPDATE SET model=excluded.model,effort=excluded.effort`).run(session,model,effort)
  }

  configure({maxSessions=100,maxConcurrentTurns=10}={}) {
    this.#maxSessions=maxSessions
    this.#maxConcurrentTurns=maxConcurrentTurns
  }

  pendingCalls() {
    return this.#db.prepare("SELECT * FROM work WHERE state='pending' AND role='call' ORDER BY sequence").all().map(decode)
  }

  discardPending() {
    this.#db.exec("DELETE FROM work WHERE state='pending'")
  }

  subscriptions() {
    return this.#db.prepare('SELECT session,payload FROM session_subscriptions').all().map(row=>[row.session,JSON.parse(row.payload)])
  }

  setSubscriptions(session,subscriptions,removed) {
    this.#atomic(()=>{
      this.#db.prepare('INSERT INTO session_subscriptions(session,payload) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET payload=excluded.payload')
        .run(session,JSON.stringify(subscriptions))
      if (removed===undefined) return
      const rows=this.#db.prepare("SELECT id,payload FROM work WHERE session=? AND role='event' AND state='pending'").all(session)
      const update=this.#db.prepare('UPDATE work SET payload=? WHERE id=?')
      const discard=this.#db.prepare('DELETE FROM work WHERE id=?')
      for (const {id,payload} of rows) {
        const task=JSON.parse(payload)
        const {item}=task
        if (!item?.reasons || !Object.hasOwn(item.reasons,removed)) continue
        delete item.reasons[removed]
        if (item.manifestRoute || Object.keys(item.reasons).length) update.run(JSON.stringify(task),id)
        else discard.run(id)
      }
    })
  }

  updateCall(task) {
    const {id,session,track,role,...payload}=task
    this.#db.prepare("UPDATE work SET session=?,payload=? WHERE id=? AND state='pending'").run(
      session ?? null,JSON.stringify(payload),id)
  }

  #ensure(session,initialModel) {
    if (this.has(session)) return
    if (this.#db.prepare('SELECT count(*) AS total FROM sessions').get().total>=this.#maxSessions)
      throw Error('APP session limit reached')
    this.#db.prepare('INSERT INTO sessions(key) VALUES(?)').run(session)
    if (initialModel) this.setSessionModel(session,initialModel())
  }

  ensure(session) {
    this.#atomic(()=>this.#ensure(session))
  }

  state() {
    const active=this.#db.prepare(`
      SELECT id,coalesce(claim_sequence,sequence) AS claim FROM work WHERE state='processing' ORDER BY sequence
    `).all()
    const queued=this.#db.prepare("SELECT count(*) AS total FROM work WHERE state='pending'").get().total
    return {active:new Set(active.map(row=>row.claim)).size,ids:active.map(row=>row.id),queued,restarting:false}
  }

  snapshot() {
    const {active,queued}=this.state()
    return {slots:{busy:active,limit:this.#maxConcurrentTurns},queue:{pending:queued,limit:queueLimit}}
  }

  enqueue({id,session,track,role='event',...payload},now=Date.now(),initialModel) {
    const json=JSON.stringify(payload)
    if (Buffer.byteLength(json)>workLimit) throw Error('Agent input exceeds 1 MiB')
    this.#atomic(()=>{
      if (this.state().queued>=queueLimit) throw Error('APP queue is full')
      if (session!==undefined) this.#ensure(session,initialModel)
      const due=isBatchable(session,role,payload.batchKey) ? this.#batchDeadline(session,payload.batchKey,now) : null
      this.#db.prepare("INSERT INTO work(id,session,track,role,state,payload,batch_due) VALUES(?,?,?,?,'pending',?,?)")
        .run(id,session ?? null,track ?? null,role,json,due)
    })
  }

  #batchDeadline(session,batchKey,now) {
    const tail=this.#db.prepare(`
      SELECT state,role,batch_due,json_extract(payload,'$.batchKey') AS batchKey
      FROM work WHERE session=? AND state IN ('pending','processing') ORDER BY sequence DESC LIMIT 1
    `).get(session)
    if (!tail) return now+batchWindow
    // Keep the original deadline on each member so removing a pending head leaves the window intact.
    return tail.state==='pending' && tail.role==='event' && tail.batchKey===batchKey ? tail.batch_due : null
  }

  #eligible(excluded) {
    if (this.state().active>=this.#maxConcurrentTurns) return []
    return this.#db.prepare(`
      SELECT w.sequence,w.batch_due FROM work w WHERE w.state='pending' AND (w.session IS NULL OR NOT EXISTS(
        SELECT 1 FROM work prior WHERE prior.session=w.session AND (
          prior.state='processing' OR (prior.state='pending' AND prior.sequence<w.sequence)
        )
      ) AND w.session NOT IN (SELECT value FROM json_each(?))) ORDER BY w.sequence
    `).all(JSON.stringify(excluded))
  }

  nextWake(excluded=[],now=Date.now()) {
    let earliest
    for (const {batch_due:due} of this.#eligible(excluded)) {
      if (due!==null && due>now && (earliest===undefined || due<earliest)) earliest=due
    }
    return earliest
  }

  next(excluded=[],now=Date.now()) {
    return this.#atomic(()=>{
      const head=this.#eligible(excluded).find(row=>row.batch_due===null || row.batch_due<=now)
      if (!head) return
      const row=this.#db.prepare('SELECT * FROM work WHERE sequence=?').get(head.sequence)
      const task={...decode(row),role:row.role}
      const claim=this.#db.prepare("UPDATE work SET state='processing',claim_sequence=? WHERE sequence=?")
      claim.run(row.sequence,row.sequence)
      if (!isBatchable(task.session,task.role,task.batchKey)) return task

      const neighbors=this.#db.prepare(`
        SELECT * FROM work WHERE session=? AND state='pending' ORDER BY sequence LIMIT ?
      `).all(task.session,batchLimit-1)
      const batch=[task]
      for (const neighbor of neighbors) {
        if (neighbor.role!=='event') break
        const member=decode(neighbor)
        if (member.batchKey!==task.batchKey) break
        claim.run(row.sequence,neighbor.sequence)
        batch.push({...member,role:neighbor.role})
      }
      return batch.length>1 ? {...task,batch} : task
    })
  }

  tracked(track) {
    return this.#db.prepare(`
      SELECT session,id,state FROM work WHERE track=? AND state IN ('pending','processing') ORDER BY sequence
    `).all(track).map(row=>({...row}))
  }

  replace(id,item) {
    return this.#atomic(()=>{
      const row=this.#db.prepare("SELECT payload FROM work WHERE id=? AND state='pending'").get(id)
      if (!row) return false
      const payload=JSON.stringify({...JSON.parse(row.payload),item})
      if (Buffer.byteLength(payload)>workLimit) throw Error('Agent input exceeds 1 MiB')
      this.#db.prepare('UPDATE work SET payload=? WHERE id=?').run(payload,id)
      return true
    })
  }

  remove(id) {
    return this.#db.prepare("DELETE FROM work WHERE id=? AND state='pending'").run(id).changes!==0
  }

  finish(id) {
    this.#db.prepare("DELETE FROM work WHERE id=? AND state='processing'").run(id)
  }

  interrupt(id) {
    this.#db.prepare("UPDATE work SET state='interrupted' WHERE id=? AND state='processing' AND session IS NOT NULL").run(id)
    this.finish(id)
  }

  finishMany(ids,interrupted=false) {
    this.#atomic(()=>{
      for (const id of ids) {
        if (interrupted) this.interrupt(id)
        else this.finish(id)
      }
    })
  }

  interrupted(session) {
    return this.#db.prepare("SELECT * FROM work WHERE session=? AND state='interrupted' ORDER BY sequence")
      .all(session).map(decode)
  }

  clearInterrupted(session) {
    this.#db.prepare("DELETE FROM work WHERE session=? AND state='interrupted'").run(session)
  }

  delete(session) {
    return this.#atomic(()=>{
      if (this.#db.prepare("SELECT 1 FROM work WHERE session=? AND state='processing'").get(session))
        throw Error('Session is active')
      const calls=this.#db.prepare("SELECT id FROM work WHERE session=? AND role='call'").all(session)
      this.#db.prepare('DELETE FROM sessions WHERE key=?').run(session)
      return calls.map(row=>row.id)
    })
  }

  close() {
    this.#db.close()
  }
}
