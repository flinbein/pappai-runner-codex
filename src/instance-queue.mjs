import { DatabaseSync } from 'node:sqlite'

const queueLimit = 100
const workLimit = 1024 * 1024

function decode(row) {
  if (!row) return
  const {id,session,track,payload}=row
  return {id,session:session ?? undefined,track:track ?? undefined,...JSON.parse(payload)}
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
          payload TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS work_delivery ON work(state,sequence);
        CREATE INDEX IF NOT EXISTS work_session ON work(session,state);
        CREATE INDEX IF NOT EXISTS work_track ON work(track,state);
        BEGIN IMMEDIATE;
        DELETE FROM work WHERE role='call' OR (session IS NULL AND state='processing');
        UPDATE work SET state='interrupted' WHERE state='processing';
        COMMIT;
      `)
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

  setSubscriptions(session,subscriptions) {
    this.#db.prepare('INSERT INTO session_subscriptions(session,payload) VALUES(?,?) ON CONFLICT(session) DO UPDATE SET payload=excluded.payload')
      .run(session,JSON.stringify(subscriptions))
  }

  updateCall(task) {
    const {id,session,track,role,...payload}=task
    this.#db.prepare("UPDATE work SET session=?,payload=? WHERE id=? AND state='pending'").run(
      session ?? null,JSON.stringify(payload),id)
  }

  #ensure(session) {
    if (this.has(session)) return
    if (this.#db.prepare('SELECT count(*) AS total FROM sessions').get().total>=this.#maxSessions)
      throw Error('APP session limit reached')
    this.#db.prepare('INSERT INTO sessions(key) VALUES(?)').run(session)
  }

  ensure(session) {
    this.#atomic(()=>this.#ensure(session))
  }

  state() {
    const active=this.#db.prepare("SELECT id FROM work WHERE state='processing' ORDER BY sequence").all()
    const queued=this.#db.prepare("SELECT count(*) AS total FROM work WHERE state='pending'").get().total
    return {active:active.length,ids:active.map(row=>row.id),queued,restarting:false}
  }

  snapshot() {
    const {active,queued}=this.state()
    return {slots:{busy:active,limit:this.#maxConcurrentTurns},queue:{pending:queued,limit:queueLimit}}
  }

  enqueue({id,session,track,role='event',...payload}) {
    const json=JSON.stringify(payload)
    if (Buffer.byteLength(json)>workLimit) throw Error('Agent input exceeds 1 MiB')
    this.#atomic(()=>{
      if (this.state().queued>=queueLimit) throw Error('APP queue is full')
      if (session!==undefined) this.#ensure(session)
      this.#db.prepare("INSERT INTO work(id,session,track,role,state,payload) VALUES(?,?,?,?,'pending',?)")
        .run(id,session ?? null,track ?? null,role,json)
    })
  }

  next(excluded=[]) {
    return this.#atomic(()=>{
      if (this.state().active>=this.#maxConcurrentTurns) return
      const row=this.#db.prepare(`
        SELECT w.* FROM work w WHERE w.state='pending' AND (w.session IS NULL OR NOT EXISTS(
          SELECT 1 FROM work active WHERE active.session=w.session AND active.state='processing'
        ) AND w.session NOT IN (SELECT value FROM json_each(?))) ORDER BY w.sequence LIMIT 1
      `).get(JSON.stringify(excluded))
      if (!row) return
      this.#db.prepare("UPDATE work SET state='processing' WHERE id=?").run(row.id)
      return {...decode(row),role:row.role}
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
