import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { chatMethods } from './instance-features.mjs'
import { runtimeSubscriptionsSchema, sessionSubscriptionRequestSchema } from './run-configuration.mjs'
import { modelMethods } from './model.mjs'

const ajv=new Ajv2020({strict:true,addUsedSchema:false,ownProperties:true})
addFormats(ajv)
const validSubscriptions=ajv.compile(runtimeSubscriptionsSchema)
const validSubscriptionRequest=ajv.compile(sessionSubscriptionRequestSchema)
const emptyHistory={messages:[],hasMoreBefore:false,hasMoreAfter:false}
const launchKeys=['cwd','instructions','imagegen']
const oneShotLaunchKeys=[...launchKeys,'model','effort']
const snapshotFields=new Map([['agent.session.get','session'],['agent.context.get','context']])

function nameMatches(pattern,name) {
  const mask=pattern.split('.'), parts=name.split('.')
  if (mask.at(-1)==='**' ? parts.length<mask.length : parts.length!==mask.length) return false
  return mask.every((token,i)=>token==='*' || token==='**' || token===parts[i])
}

function eventMatcher(filter) {
  if (!Array.isArray(filter) && filter && typeof filter==='object') {
    const checks=Object.entries(filter).map(([pattern,schema])=>{
      const validate=ajv.compile(schema)
      if (typeof schema==='object') ajv.removeSchema(schema)
      return {pattern,validate}
    })
    return (event,data)=>checks.some(({pattern,validate})=>nameMatches(pattern,event) && validate(data))
  }
  const selectors=Array.isArray(filter) ? filter : [filter]
  return event=>{
    for (const token of selectors) {
      if (token===true) return true
      if (typeof token!=='string') continue
      const exclude=token.startsWith('!')
      if (nameMatches(exclude ? token.slice(1) : token,event)) return !exclude
    }
    return false
  }
}

function sessionName(value) {
  if (typeof value!=='string' || value.length===0 || value.length>4096) throw Error('Invalid session key')
  return value
}

export class CodexInstance {
  #running=new Map()
  #calls=new Map()
  #queries=new Map()
  #snapshots=new Map()
  #deleting=new Set()
  #deletingAll=false
  #ready=false
  #closed=false
  #restarting=false
  #methods=new Map()
  #eventTriggers=[]
  #subscriptions=[]
  #sessionSubscriptions=new Map()
  #subscriptionChanges=new Set()
  #sessionModelWrites=new Map()
  #batchTimer

  constructor({settings,options,directory},queue,services) {
    this.settings=settings
    this.options=options
    this.directory=directory
    this.queue=queue
    this.services=services
    for (const [index,trigger] of (settings.triggers ?? []).entries()) {
      if (trigger.method) {
        if (settings.features?.[trigger.method]?.type!=='method' || this.#methods.has(trigger.method))
          throw Error('Invalid or duplicate agent method route: '+trigger.method)
        const feature=settings.features[trigger.method]
        if (!trigger.run || trigger.session!==undefined || feature.pipe || feature.terminal || feature.schema?.output===undefined)
          throw Error('Agent methods require a one-shot run and an output schema: '+trigger.method)
        this.#methods.set(trigger.method,trigger)
      } else this.#eventTriggers.push({index,trigger,matches:eventMatcher(trigger.events)})
    }
    for (const [name,feature] of Object.entries(settings.features ?? {}))
      if (feature.type==='method' && !this.#methods.has(name)) throw Error('Missing agent method route: '+name)
    for (const [name,filter] of Object.entries(settings.subscriptions ?? {}))
      this.#subscriptions.push({name,filter,matches:eventMatcher(filter.events)})
  }

  async resume() {
    for (const [session,filters] of this.queue.subscriptions()) {
      const {entries,selectors}=this.#sessionFilters(session,filters)
      await this.services.replaceSelectors?.(session,selectors)
      this.#sessionSubscriptions.set(session,{filters,entries})
    }
    this.#ready=true
    this.#pump()
    return {}
  }

  state() {
    return {active:this.services.activeCount(),...this.queue.snapshot(),restarting:this.#restarting}
  }

  observe(event) {
    const {event:name,data}=event ?? {}
    const session=data?.session
    if (typeof session!=='string') return
    if (name==='agent.session.deleted') { this.#snapshots.delete(session); return }
    const snapshot=this.#snapshots.get(session) ?? {}
    if (name==='agent.session.updated') {
      snapshot.session=data.current
      if (data.current===null) snapshot.context=null
    } else if (name==='agent.session.cleared') {
      snapshot.session=null
      snapshot.context=null
    } else if (name==='agent.session.context.updated') snapshot.context=data.current
    else return
    this.#snapshots.set(session,snapshot)
  }

  #rememberSnapshot(session,snapshot) {
    if (!snapshot || typeof snapshot!=='object') return
    const current=this.#snapshots.get(session) ?? {}
    if (Object.hasOwn(snapshot,'session')) current.session=snapshot.session
    if (Object.hasOwn(snapshot,'context')) current.context=snapshot.context
    this.#snapshots.set(session,current)
  }

  #cachedQuery(session,method) {
    const field=snapshotFields.get(method)
    const snapshot=field && this.#snapshots.get(session)
    return snapshot && Object.hasOwn(snapshot,field) ? {hit:true,value:snapshot[field]} : {hit:false}
  }

  update(desired) {
    this.#checkAvailable()
    const configuration={settings:this.settings,options:this.options,directory:this.directory}
    const requested=new CodexInstance(desired,this.queue,this.services)
    const {features:beforeFeatures,triggers:before,...currentSettings}=this.settings
    const {features:afterFeatures,triggers:after,...desiredSettings}=requested.settings
    if (!isDeepStrictEqual(currentSettings,desiredSettings) ||
        !isDeepStrictEqual(configuration.options,desired.options) || configuration.directory!==desired.directory)
      return {configuration}
    const editable=trigger=>!!trigger.run
    const features=afterFeatures ?? {}
    const triggers=[...(after ?? []).filter(editable),...(before ?? []).filter(trigger=>!editable(trigger))]
    const settings={...desiredSettings,
      ...((afterFeatures!==undefined || beforeFeatures!==undefined) && {features}),
      ...((after!==undefined || before!==undefined) && {triggers}),
    }
    const applied={...desired,settings}
    // Ordering and omission of optional fields have no effect when the same
    // triggers and feature definitions are active.
    const complete=isDeepStrictEqual(features,afterFeatures ?? {}) &&
      triggers.length===(after?.length ?? 0) &&
      triggers.every(trigger=>after.some(candidate=>isDeepStrictEqual(trigger,candidate)))
    const effective=complete ? desired : applied
    this.#apply(new CodexInstance(effective,this.queue,this.services))
    setImmediate(()=>this.#pump())
    return {configuration:effective}
  }

  async restart(configuration) {
    this.#checkAvailable()
    const next=new CodexInstance(configuration,this.queue,this.services)
    this.#restarting=true
    this.#ready=false
    try {
      const active=[...this.#running.values()]
      await Promise.allSettled(active.map(worker=>worker.stop()))
      await Promise.allSettled(active.map(worker=>worker.settled))
      await Promise.allSettled([...this.#queries.values()])
      if (this.#closed) throw Error('Agent instance stopped')
      this.#apply(next)
      return {}
    } finally { this.#restarting=false; if (!this.#closed) await this.resume() }
  }

  #apply(next) {
    this.settings=next.settings
    this.options=next.options
    this.directory=next.directory
    this.#eventTriggers=next.#eventTriggers
    this.#methods=next.#methods
    this.#subscriptions=next.#subscriptions
    this.queue.configure(next.settings)
    for (const task of this.queue.pendingCalls()) {
      try {
        const {item}=task
        const feature=this.settings.features?.[item.method]
        const route=this.#methods.get(item.method)
        if (!route || (item.version && item.version!==feature.version) || item.streamMode)
          throw Error('Queued call no longer matches an agent method')
        if (feature.schema?.input!==undefined) {
          const schema=feature.schema.input
          const check=ajv.compile(schema)
          if (typeof schema==='object') ajv.removeSchema(schema)
          if (!check(item.data)) throw Error('Queued call no longer matches the input schema')
        }
        task.session=undefined
        task.run=route.run
        task.item.outputSchema=feature.schema?.output
        this.queue.updateCall(task)
      } catch (error) {
        this.queue.remove(task.id)
        this.#calls.get(task.id)?.reject(error)
        this.#calls.delete(task.id)
      }
    }
  }

  #expand(item) {
    return this.services.pattern({configuration:this.settings,options:this.options ?? {},parameters:item ? {
      id:item.id,caller:item.from,from:item.from,
      ...(item.method ? {method:item.method,input:item.data} : {event:item.event,data:item.data}),
    } : {}})
  }

  #modelSettings(item) {
    const expand=this.#expand(item)
    return key=>{
      if (!Object.hasOwn(this.settings,key)) return
      try { return expand(this.settings[key]) }
      catch (error) {
        if (item || error.message!=='Pattern selection unavailable') throw error
      }
    }
  }

  #launch(item,run={},session) {
    const expand=this.#expand(item)
    const keys=session===undefined ? oneShotLaunchKeys : launchKeys
    const launch=Object.fromEntries(keys.filter(key=>Object.hasOwn(run,key)||Object.hasOwn(this.settings,key))
      .map(key=>[key,key==='imagegen' ? run[key] ?? this.settings[key] : expand(run[key] ?? this.settings[key])]))
    launch.env=Object.fromEntries(Object.entries({...this.settings.env,...run.env}).map(([name,value])=>[name,expand(value)]))
    launch.cwd=this.services.cwd(this.directory,launch.cwd)
    return {...launch,mcp:this.settings.mcp,trackContext:this.settings.trackContext,maxSessionBytes:this.settings.maxSessionBytes}
  }

  #checkAvailable(session) {
    if (this.#closed || !this.#ready) throw Error('Agent instance is unavailable')
    if (this.#deletingAll || this.#deleting.has(session)) throw Error('Session is being deleted')
  }

  #enqueue(task) {
    this.#checkAvailable(task.session)
    this.#pump()
    this.queue.enqueue(task,undefined,()=>this.services.modelDefaults(this.#modelSettings(task.item)))
    this.#pump()
  }

  #pump() {
    clearTimeout(this.#batchTimer)
    if (this.#closed || !this.#ready || this.#deletingAll) return
    const excluded=[...this.#queries.keys(),...this.#deleting]
    for (;;) {
      const now=Date.now()
      const task=this.queue.next(excluded,now)
      if (!task) {
        const wake=this.queue.nextWake(excluded,now)
        if (wake!==undefined) this.#batchTimer=setTimeout(()=>this.#pump(),Math.max(1,wake-Date.now()))
        return
      }
      const members=task.batch ?? [task]
      const memberIds=members.map(member=>member.id)
      let work
      try {
        const {deadline,item}=task
        if (deadline && deadline<=Date.now()) throw Error('Call timed out before the turn started')
        const input=task.batch ? {...item,batchEvents:members.map(member=>member.item)} : item
        work=this.services.run({...task,item:input},this.#launch(item,task.run,task.session))
      } catch (error) {
        this.services.reportIssue?.(error)
        this.queue.finishMany(memberIds)
        this.#calls.get(task.id)?.reject(error)
        this.#calls.delete(task.id)
        continue
      }
      const active={task,...work}
      this.#running.set(task.id,active)
      active.settled=work.done.then(result=>{
        this.queue.finishMany(memberIds)
        this.#calls.get(task.id)?.resolve(result)
      },error=>{
        this.queue.finishMany(memberIds,task.role!=='call')
        this.#calls.get(task.id)?.reject(error)
      }).catch(()=>{
        this.#ready=false
        this.services.reportIssue?.(Error('Agent queue storage unavailable'))
        for (const pending of this.#calls.values()) pending.reject(Error('Agent queue storage unavailable'))
        this.#calls.clear()
      }).finally(()=>{
        this.#calls.delete(task.id)
        this.#running.delete(task.id)
        this.#pump()
      })
    }
  }

  #runningSession(session) {
    return [...this.#running.values()].find(work=>work.task.session===session)
  }

  async #send(item,session) {
    this.#checkAvailable(session)
    if (typeof item.data.input!=='string' || !item.data.input.trim()) throw Error('Expected a message')
    const id=randomUUID()
    const input={id,from:item.from,event:'$.session.message',data:{sender:item.from,input:item.data.input}}
    if (await this.#runningSession(session)?.steer(input)) return {accepted:true,messageId:id}
    this.#enqueue({id,session,item:input,role:'message'})
    this.services.emit('agent.session.historyChanged',{session})
    return {accepted:true,messageId:id}
  }

  async #query(item,session,legacy) {
    const running=this.#runningSession(session)
    if (legacy==='agent.interrupt') {
      if (!running) throw Error('No active Codex turn')
      return running.interrupt()
    }
    if (legacy==='agent.status.get' && !running) return {status:'idle'}
    if (!this.queue.has(session)) {
      if (legacy==='agent.getHistory') return emptyHistory
      if (legacy==='agent.session.clear') return {accepted:true}
      return null
    }
    if (legacy==='agent.session.clear') this.queue.clearInterrupted(session)
    let cached=this.#cachedQuery(session,legacy)
    if (cached.hit) return cached.value
    if (running && !running.retiring()) {
      try {
        this.#rememberSnapshot(session,running.snapshot?.())
        cached=this.#cachedQuery(session,legacy)
        if (cached.hit) return cached.value
        const result=await running.query({...item,method:legacy})
        this.#rememberSnapshot(session,running.snapshot?.())
        const field=snapshotFields.get(legacy)
        if (field) this.#rememberSnapshot(session,{[field]:result})
        return result
      }
      catch (error) {
        if (!running.retiring()) throw error
      }
    }
    const previous=this.#queries.get(session)
    const query=Promise.resolve(previous).catch(()=>{}).then(async ()=>{
      await running?.settled
      cached=this.#cachedQuery(session,legacy)
      if (cached.hit) return cached.value
      if (legacy==='agent.getHistory') {
        const page=await this.services.readSavedHistory?.(session,item.data,this.settings)
        if (page!==undefined) return page
      }
      const worker=await this.services.querySession(session,this.#launch(item,undefined,session))
      try {
        this.#rememberSnapshot(session,worker.snapshot?.())
        const result=await worker.query({...item,method:legacy})
        const field=snapshotFields.get(legacy)
        if (field) this.#rememberSnapshot(session,{[field]:result})
        return result
      }
      finally { await worker.stop() }
    })
    this.#queries.set(session,query)
    try { return await query }
    finally {
      if (this.#queries.get(session)===query) {
        this.#queries.delete(session)
        this.#pump()
      }
    }
  }

  async #delete(session) {
    if (!this.queue.has(session)) return
    if (this.#deleting.has(session)) throw Error('Session is being deleted')
    this.#deleting.add(session)
    try {
      const running=this.#runningSession(session)
      if (running) {
        await running.stop()
        await running.settled
      }
      const query=this.#queries.get(session)
      if (query) await query.catch(()=>{})
      await this.#sessionModelWrites.get(session)?.catch(()=>{})
      await this.services.deleteSession(session)
      for (const id of this.queue.delete(session)) {
        this.#calls.get(id)?.reject(Error('Session deleted'))
        this.#calls.delete(id)
      }
      this.#sessionSubscriptions.delete(session)
      await this.services.replaceSelectors?.(session,null)
      this.#snapshots.delete(session)
      this.services.emit('agent.session.deleted',{session})
    } finally { this.#deleting.delete(session); this.#pump() }
  }

  #sessionFilters(session,filters) {
    const entries=Object.entries(filters).map(([name,filter])=>({name,filter,matches:eventMatcher(filter.events),
      ...(filter.node!==undefined && {selector:JSON.stringify(['session',session,name])}),
    }))
    const selectors=Object.fromEntries(entries.filter(entry=>entry.selector).map(entry=>[entry.name,entry.filter.node]))
    return {entries,selectors}
  }

  async editSubscriptions(session,request) {
    this.#checkAvailable(session)
    if (!this.queue.has(session)) throw Error('Agent session does not exist')
    if (!validSubscriptionRequest(request)) throw Error('Invalid session subscription request')
    const {operation,name,subscription}=request
    if ((operation!=='list') !== (name!==undefined) || (operation==='create') !== (subscription!==undefined))
      throw Error('Invalid arguments for session subscription operation')
    const current=this.#sessionSubscriptions.get(session)?.filters ?? {}
    if (operation==='list') return {names:Object.keys(current)}
    if (operation==='get') return Object.hasOwn(current,name) ? current[name] : null
    if (operation==='create' && Object.hasOwn(current,name)) throw Error('Subscription already exists')
    if (operation==='remove' && !Object.hasOwn(current,name)) return {removed:false}
    if (this.#subscriptionChanges.has(session)) throw Error('Session subscriptions are being changed')
    const filters=operation==='create' ? {...current,[name]:subscription} : {...current}
    if (operation==='remove') delete filters[name]
    if (!validSubscriptions(filters)) throw Error('Invalid named agent subscriptions')
    const {entries,selectors}=this.#sessionFilters(session,filters)
    this.#subscriptionChanges.add(session)
    try {
      await this.services.replaceSelectors?.(session,selectors)
      this.#checkAvailable(session)
      this.queue.setSubscriptions(session,filters,operation==='remove' ? name : undefined)
      this.#sessionSubscriptions.set(session,{filters,entries})
      this.#pump()
    } finally { this.#subscriptionChanges.delete(session) }
    return operation==='create' ? {created:true} : {removed:true}
  }

  async call(item,deadline) {
    const {method,data}=item
    if (this.#closed || !this.#ready) throw Error('Agent instance is unavailable')
    if (Object.hasOwn(modelMethods,method)) {
      const settings=modelMethods[method].settingsKeys ? this.#modelSettings() : undefined
      return this.services.modelCall(method,data,settings)
    }
    if (method==='agent.session.model.get' || method==='agent.session.model.set') {
      const session=sessionName(data?.session)
      this.#checkAvailable(session)
      if (!this.queue.has(session)) throw Error('Agent session does not exist')
      if (method==='agent.session.model.get') return this.queue.sessionModel(session)
      const {session:_,...selection}=data
      return this.#setSessionModel(session,selection)
    }
    if (method==='agent.session.list') return {sessions:this.queue.sessions()}
    if (method==='agent.session.deleteAll') {
      this.#checkAvailable()
      this.#deletingAll=true
      try { for (const name of this.queue.sessions()) await this.#delete(name) }
      finally { this.#deletingAll=false; this.#pump() }
      return {accepted:true}
    }
    if (method==='agent.session.delete' || chatMethods.has(method)) {
      const session=sessionName(data?.session)
      this.#checkAvailable(session)
      if (method==='agent.session.delete') { await this.#delete(session); return {accepted:true} }
      if (method==='agent.session.sendMessage') return this.#send(item,session)
      return this.#query(item,session,chatMethods.get(method))
    }
    const trigger=this.#methods.get(method)
    if (!trigger) throw Error('Unknown agent method')
    if (item.streamMode) throw Error('Invalid agent method transport')
    const pending=Promise.withResolvers()
    this.#calls.set(item.id,pending)
    const input={...item,outputSchema:this.settings.features[method].schema.output}
    try { this.#enqueue({id:item.id,item:input,role:'call',deadline,run:trigger.run}) }
    catch (error) { this.#calls.delete(item.id); throw error }
    return pending.promise
  }

  async #setSessionModel(session,selection) {
    const pending=(this.#sessionModelWrites.get(session) ?? Promise.resolve()).catch(()=>{}).then(async()=>{
      const select=await this.services.sessionSelection(selection)
      this.#checkAvailable(session)
      const {previous,current,changed}=select(this.queue.sessionModel(session))
      if (changed.length) {
        this.queue.setSessionModel(session,current)
        this.services.emit('agent.session.model.updated',{session,previous,current,changed})
      }
      return current
    })
    this.#sessionModelWrites.set(session,pending)
    try { return await pending }
    finally { if (this.#sessionModelWrites.get(session)===pending) this.#sessionModelWrites.delete(session) }
  }

  cancel(id) {
    this.#calls.get(id)?.reject(Error('Call cancelled'))
    this.#calls.delete(id)
    if (!this.queue.remove(id)) this.#running.get(id)?.stop()
  }

  event(input) {
    if (this.#closed || !this.#ready) return {}
    const {id,from,event,data}=input
    const item={id,from,event,data}
    const expand=this.#expand(item)
    const targets=new Map()
    const target=session=>{
      if (!targets.has(session)) targets.set(session,{triggers:[],base:[],subscriptions:[]})
      return targets.get(session)
    }
    const keyFor=rule=>{
      const value=expand(rule.key)
      if (!value) throw Error('Invalid event key')
      return JSON.stringify([from,value])
    }
    for (const {index,trigger,matches} of this.#eventTriggers) {
      if (trigger.node!==undefined && input.nodeMatches?.[index]!==true || !matches(event,data)) continue
      try {
        if (trigger.run) this.#enqueue({id:id+':'+index,item:{...item,reasons:{}},role:'event',run:trigger.run})
        else if (trigger.session!==undefined) target(sessionName(expand(trigger.session))).triggers.push(trigger)
        else if (trigger.track) for (const found of this.queue.tracked(keyFor(trigger.track)))
          if (found.session!==null) target(found.session).triggers.push(trigger)
      } catch { /* Routing, quota and storage errors do not change publication. */ }
    }
    for (const session of this.queue.sessions()) {
      const matchesRule=({name,selector,filter,matches})=>
        (filter.node===undefined || input.subscriptionMatches?.includes(selector ?? name)) && matches(event,data)
      const base=this.#subscriptions.filter(matchesRule)
      const subscriptions=this.#sessionSubscriptions.get(session)?.entries.filter(matchesRule) ?? []
      if (base.length || subscriptions.length) Object.assign(target(session),{base,subscriptions})
    }
    for (const [session,match] of targets) {
      try {
        this.#checkAvailable(session)
        const reasons=Object.fromEntries(match.subscriptions.map(({name,filter})=>[name,filter.instruction ?? null]))
        const record={...item,id:id+':'+session,reasons,manifestRoute:match.triggers.length>0 || match.base.length>0}
        const filters=[...match.base,...match.subscriptions].map(({filter})=>filter)
        const triggerBatches=match.triggers.flatMap(({batch})=>batch ? [batch] : [])
        const batchRules=triggerBatches.length ? triggerBatches : filters.flatMap(({batch})=>batch ? [batch] : [])
        let batchKey
        if (batchRules.length) {
          try {
            const keys=batchRules.map(keyFor)
            if (keys.every(key=>key===keys[0])) batchKey=keys[0]
          } catch { /* An unresolved batch key delivers the event separately. */ }
        }
        const preferred=match.triggers.filter(trigger=>trigger.track).map(trigger=>trigger.track)
        const rules=preferred.length ? preferred :
          filters.flatMap(({track})=>track ? [track] : [])
        if (!rules.length) { this.#enqueue({id:record.id,item:record,session,batchKey,role:'event'}); continue }
        const decisions=rules.map(track=>{
          const key=keyFor(track)
          const original=this.queue.tracked(key).find(entry=>entry.session===session)
          return {key,original,action:track[original?.state ?? 'absent'] ?? 'ignore'}
        })
        const {key,original,action}=decisions[0]
        if (decisions.some(decision=>decision.key!==key || decision.action!==action)) continue
        if (action==='enqueue') this.#enqueue({id:record.id,item:record,session,track:key,batchKey,role:'event'})
        else if (action==='replace' && original?.state==='pending') this.queue.replace(original.id,{...record,id:original.id})
        else if (action==='remove' && original?.state==='pending') {
          this.queue.remove(original.id)
          this.#pump()
        }
        else if (action==='steer' && original?.state==='processing') {
          const active=[...this.#running.values()].find(({task})=>task.id===original.id ||
            task.batch?.some(member=>member.id===original.id))
          void active?.steer(record,true).catch(()=>{})
        }
      } catch { /* A failed or conflicting route does not affect the other sessions. */ }
    }
    return {}
  }

  async close(discardPending=false) {
    this.#closed=true
    clearTimeout(this.#batchTimer)
    for (const pending of this.#calls.values()) pending.reject(Error('Agent instance stopped'))
    this.#calls.clear()
    const workers=[...this.#running.values()]
    await Promise.allSettled(workers.map(work=>work.stop()))
    await Promise.allSettled(workers.map(work=>work.settled))
    await Promise.allSettled([...this.#queries.values()])
    if (discardPending) this.queue.discardPending()
    this.queue.close()
  }
}
