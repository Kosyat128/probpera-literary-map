import {describe,expect,it,vi} from 'vitest';
import worker,{checkedPreparationSourceUrl,createPreparationSourceFetch,createPreparationBindingAi,
  boundedNativeNewsCandidates,reusableNativeNewsRecord,runNativeNewsPreparation,PREPARATION_REPORT_KEY,
  observeNativeNewsPreparation,observeSlottedNativeNewsPreparation,DailyNewsPreparationCoordinator,PREPARATION_ATTEMPT_KEY} from './literary-news-preparation-worker.mjs';
import {NEWS_PREPARATION_FENCE_KEY} from '../lib/literary-news-preparation-fence.mjs';
import {NEWS_PREPARATION_SLOT_KEY} from '../lib/literary-news-preparation-slots.mjs';
import {LITERARY_NEWS_SOURCES} from '../lib/literary-news-sources.mjs';
import {emptyDailyLedger,checkedDailyCandidate,runDailyNewsAutomation} from '../lib/literary-news-daily-automation.mjs';
import {referencedDraftFixture} from '../lib/literary-news-evidence.test-fixture.mjs';
import {DAILY_NEWS_LEDGER_KEY,DAILY_NEWS_PROFILE_KEY,DAILY_NEWS_OWNER_KEY,
  DAILY_NEWS_WINDOW,DAILY_NEWS_POLICY,DAILY_NEWS_MODELS,makeDailyApprovedPayload,dailyNewsDigest,dailyRecordHashPayload} from '../lib/literary-news-daily-profile.mjs';

const current=new Date('2026-09-30T12:00:00Z');
const sources=[{id:'fixture',name:'Literary Fixture',url:'https://source.example/news/',language:'en',topics:['releases'],
  articleOrigins:['https://source.example'],linkPattern:/^\/news\/[^/]+$/,
  pagination:{allowedPathPattern:/^\/news\/page\/[1-9][0-9]*\/$/g}}];
function detail(n){const url='https://source.example/news/item'+n;return{sourceId:'fixture',source:{url},evidence:{
  url,canonical:url,httpStatus:200,responseSha256:'a'.repeat(64),accessedAt:current.toISOString(),headline:'New novel '+n,
  text:'The publisher released a new literary novel for readers. This factual source paragraph discusses its author and the current literary publishing programme. Novel '+n,
  publishedDates:[{value:'2026-09-30T08:00:00Z',method:'jsonld.datePublished'}]}};}
function storageFixture(){let values=new Map(),tail=Promise.resolve();return{get:async key=>structuredClone(values.get(key)),
  async transaction(work){const previous=tail;let release;tail=new Promise(resolve=>{release=resolve;});await previous;
    const next=new Map([...values].map(([k,v])=>[k,structuredClone(v)]));
    try{const result=await work({get:async key=>structuredClone(next.get(key)),put:async(key,value)=>next.set(key,structuredClone(value))});values=next;return result;}finally{release();}}};}
function fixture(){const values=new Map(),storage=storageFixture();
  const env={NEWS_AUTOMATION_ENABLED:'true',NEWS_AUTOMATION_WRITER:'native',NEWS_AUTOMATION_BOOTSTRAP:'true',AI:{run:vi.fn()},
    NEWS_STATE:{get:vi.fn(async key=>values.get(key)??null),put:vi.fn(async(key,value)=>values.set(key,
      value instanceof ReadableStream?await new Response(value).text():value))}};
  const collect=vi.fn(async()=>({details:[],counts:{checkedSources:32}}));
  return{env,values,storage,collect,run:extra=>runNativeNewsPreparation(env,storage,{now:()=>current,collect,waitImpl:async()=>{},...extra})};}
function quotaProbeExecution(){return vi.fn(async({previous,ai,current:at})=>{
  let stoppedReason=null;try{await ai.request({phase:'review',messages:[]});}catch(error){stoppedReason=error.message;}
  const state={...previous,providerStop:stoppedReason==='ai_quota_exceeded'?{reason:stoppedReason,httpStatus:null,
    retryAfterAt:new Date(Date.UTC(at.getUTCFullYear(),at.getUTCMonth(),at.getUTCDate()+1)).toISOString()}:null};
  return{state,profile:await makeDailyApprovedPayload(state.accepted,at),report:{schemaVersion:1,checkedAt:at.toISOString(),
    status:stoppedReason?'provider_degraded':'supply_degraded',stoppedReason,newlyAccepted:0,minimumDeficit:10}};
});}

describe('Private native daily preparation and bounded public source adapter',()=>{
  it('shares a slot across primary and recovery without rewriting the completed attempt',async()=>{
    const f=fixture(),run=vi.fn(async()=>({status:'supply_degraded',publicationConfirmed:true}));
    const first=await observeSlottedNativeNewsPreparation(f.env,f.storage,{now:()=>new Date('2026-09-30T12:17:00Z'),run});
    expect(first.report.publicationConfirmed).toBe(true);const attempt=f.values.get(PREPARATION_ATTEMPT_KEY);
    const second=await observeSlottedNativeNewsPreparation(f.env,f.storage,{trigger:'recovery',now:()=>new Date('2026-09-30T12:25:00Z'),run});
    expect(second).toEqual({httpStatus:200,report:{status:'skipped',reason:'daily_preparation_slot_already_claimed',publicationConfirmed:false,deliveryConfirmed:false}});
    expect(run).toHaveBeenCalledTimes(1);expect(f.values.get(PREPARATION_ATTEMPT_KEY)).toBe(attempt);expect(f.env.NEWS_STATE.put).toHaveBeenCalledTimes(1);
  });
  it('parallel primary and recovery requests run preparation and record health only once',async()=>{
    const f=fixture(),run=vi.fn(async()=>({status:'target_met',publicationConfirmed:true}));
    const results=await Promise.all(['primary','recovery','primary','recovery'].map(trigger=>observeSlottedNativeNewsPreparation(f.env,f.storage,
      {trigger,now:()=>new Date('2026-09-30T12:25:00Z'),run})));
    expect(results.filter(result=>result.report.status==='skipped')).toHaveLength(3);
    expect(run).toHaveBeenCalledTimes(1);expect(f.env.NEWS_STATE.put).toHaveBeenCalledTimes(1);
  });
  it('a failed actual attempt consumes only its slot and allows preparation in the next slot',async()=>{
    const f=fixture(),run=vi.fn().mockRejectedValueOnce(Error('ai_http_429')).mockResolvedValue({status:'supply_degraded',publicationConfirmed:true});
    const first=await observeSlottedNativeNewsPreparation(f.env,f.storage,{now:()=>new Date('2026-09-30T12:17:00Z'),run});
    expect(first).toMatchObject({httpStatus:503,report:{reason:'ai_http_429'}});const attempt=f.values.get(PREPARATION_ATTEMPT_KEY);
    const backup=await observeSlottedNativeNewsPreparation(f.env,f.storage,{trigger:'recovery',now:()=>new Date('2026-09-30T12:25:00Z'),run});
    expect(backup.report.status).toBe('skipped');expect(f.values.get(PREPARATION_ATTEMPT_KEY)).toBe(attempt);
    expect((await observeSlottedNativeNewsPreparation(f.env,f.storage,{trigger:'recovery',now:()=>new Date('2026-09-30T12:55:00Z'),run})).report.publicationConfirmed).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);expect(f.env.NEWS_STATE.put).toHaveBeenCalledTimes(2);
  });
  it('early recovery does not consume a slot, invoke preparation or manufacture an attempt',async()=>{
    const f=fixture(),run=vi.fn(),transaction=vi.spyOn(f.storage,'transaction');
    const result=await observeSlottedNativeNewsPreparation(f.env,f.storage,{trigger:'recovery',now:()=>new Date('2026-09-30T12:24:59.999Z'),run});
    expect(result.report).toMatchObject({status:'skipped',reason:'daily_preparation_recovery_not_due',publicationConfirmed:false});
    expect(transaction).not.toHaveBeenCalled();expect(run).not.toHaveBeenCalled();expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
  });
  it.each(['primary','recovery'])('disabled %s requests do not consume slots or touch storage',async(trigger)=>{
    const f=fixture(),run=vi.fn();f.env.NEWS_AUTOMATION_ENABLED='false';const transaction=vi.spyOn(f.storage,'transaction');
    expect((await observeSlottedNativeNewsPreparation(f.env,f.storage,{trigger,now:()=>current,run})).report.status).toBe('disabled');
    expect(transaction).not.toHaveBeenCalled();expect(run).not.toHaveBeenCalled();expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
  });
  it('outside the Moscow admission window consumes no slot and writes no attempt',async()=>{
    const f=fixture(),run=vi.fn(),transaction=vi.spyOn(f.storage,'transaction');
    expect((await observeSlottedNativeNewsPreparation(f.env,f.storage,{now:()=>new Date('2027-09-30T21:17:00Z'),run})).report.status).toBe('outside_admission_window');
    expect(transaction).not.toHaveBeenCalled();expect(run).not.toHaveBeenCalled();expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
  });
  it('a slot storage failure remains a safe failure without recording a fictitious attempt',async()=>{
    const f=fixture(),run=vi.fn();vi.spyOn(f.storage,'transaction').mockRejectedValue(Error('https://secret.example/token'));
    expect(await observeSlottedNativeNewsPreparation(f.env,f.storage,{now:()=>current,run})).toEqual({httpStatus:503,
      report:{status:'degraded',reason:'daily_preparation_unavailable',publicationConfirmed:false,deliveryConfirmed:false}});
    expect(run).not.toHaveBeenCalled();expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
  });
  it('corrupt durable slot state fails closed without preparation, a new claim or a heartbeat',async()=>{
    const f=fixture(),run=vi.fn();await f.storage.transaction(tx=>tx.put(NEWS_PREPARATION_SLOT_KEY,{schemaVersion:99}));
    expect(await observeSlottedNativeNewsPreparation(f.env,f.storage,{now:()=>current,run})).toEqual({httpStatus:503,
      report:{status:'degraded',reason:'daily_preparation_slot_invalid',publicationConfirmed:false,deliveryConfirmed:false}});
    expect(await f.storage.get(NEWS_PREPARATION_SLOT_KEY)).toEqual({schemaVersion:99});
    expect(run).not.toHaveBeenCalled();expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
  });
  it('the private coordinator accepts both routes and keeps public requests and other routes closed',async()=>{
    const f=fixture();f.env.NEWS_AUTOMATION_ENABLED='false';const coordinator=new DailyNewsPreparationCoordinator({storage:f.storage},f.env);
    for(const path of ['/run','/recover']){
      const request=new Request('https://coordinator.internal'+path,{method:'POST'});
      expect(await (await coordinator.fetch(request)).json()).toMatchObject({status:'disabled'});
      expect((await worker.fetch(request)).status).toBe(404);
      expect((await coordinator.fetch(new Request('https://coordinator.internal'+path))).status).toBe(404);
    }
    expect((await coordinator.fetch(new Request('https://coordinator.internal/other',{method:'POST'}))).status).toBe(404);
    expect(await f.storage.get(NEWS_PREPARATION_SLOT_KEY)).toBeUndefined();expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
  });
  it('the private routes use actual UTC time and ignore supplied timestamps before sharing a failed slot',async()=>{
    const f=fixture();f.env.NEWS_AUTOMATION_BOOTSTRAP='false';
    const coordinator=new DailyNewsPreparationCoordinator({storage:f.storage},f.env);
    const request=path=>new Request('https://coordinator.internal'+path+'?current=2026-09-30T12:25:00Z',
      {method:'POST',body:JSON.stringify({current:'2026-09-30T12:25:00Z',scheduledTime:Date.parse('2026-09-30T12:25:00Z')})});
    vi.useFakeTimers();
    try{
      vi.setSystemTime(new Date('2026-09-30T12:24:59.999Z'));
      expect(await (await coordinator.fetch(request('/recover'))).json()).toMatchObject({status:'skipped',reason:'daily_preparation_recovery_not_due'});
      expect(f.env.NEWS_STATE.get).not.toHaveBeenCalled();expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
      vi.setSystemTime(new Date('2026-09-30T12:25:00Z'));
      const failed=await coordinator.fetch(request('/recover'));expect(failed.status).toBe(503);
      expect(await failed.json()).toMatchObject({reason:'daily_native_owner_not_authorized'});
      const attempt=f.values.get(PREPARATION_ATTEMPT_KEY);
      vi.setSystemTime(new Date('2026-09-30T12:26:00Z'));
      expect(await (await coordinator.fetch(request('/run'))).json()).toMatchObject({status:'skipped',reason:'daily_preparation_slot_already_claimed'});
      expect(f.values.get(PREPARATION_ATTEMPT_KEY)).toBe(attempt);expect(f.env.NEWS_STATE.put).toHaveBeenCalledTimes(1);
    }finally{vi.useRealTimers();}
  });
  it('recovery preserves a current quota stop and its shared inference budget without sources or AI',async()=>{
    const f=fixture();await f.run();
    const saved=JSON.stringify({checkedAt:'2026-09-30T08:00:00Z',stoppedReason:'ai_quota_exceeded'});
    f.values.set(PREPARATION_REPORT_KEY,saved);const ledger=f.values.get(DAILY_NEWS_LEDGER_KEY),fence=await f.storage.get(NEWS_PREPARATION_FENCE_KEY);
    f.collect.mockClear();f.env.NEWS_STATE.put.mockClear();
    const run=(env,storage,{now})=>runNativeNewsPreparation(env,storage,{now,collect:f.collect,waitImpl:async()=>{}});
    const result=await observeSlottedNativeNewsPreparation(f.env,f.storage,{trigger:'recovery',now:()=>new Date('2026-09-30T12:25:00Z'),run});
    expect(result.report.status).toBe('provider_quota_cooldown');expect(result.report.publicationConfirmed).toBe(false);
    expect(f.values.get(PREPARATION_REPORT_KEY)).toBe(saved);expect(f.values.get(DAILY_NEWS_LEDGER_KEY)).toBe(ledger);
    expect(await f.storage.get(NEWS_PREPARATION_FENCE_KEY)).toEqual(fence);
    expect(f.collect).not.toHaveBeenCalled();expect(f.env.AI.run).not.toHaveBeenCalled();
    expect(f.env.NEWS_STATE.put.mock.calls.map(([key])=>key)).toEqual([PREPARATION_ATTEMPT_KEY]);
  });
  it('a recovered attempt retains native owner checks and does not call sources or AI for another owner',async()=>{
    const f=fixture();f.values.set(DAILY_NEWS_OWNER_KEY,JSON.stringify({schemaVersion:1,owner:'github',nativeEnabled:false,drained:false}));
    const run=vi.fn((env,storage,{now})=>runNativeNewsPreparation(env,storage,{now,collect:f.collect,waitImpl:async()=>{}}));
    const result=await observeSlottedNativeNewsPreparation(f.env,f.storage,{trigger:'recovery',now:()=>new Date('2026-09-30T12:25:00Z'),run});
    expect(result.httpStatus).toBe(503);expect(result.report.publicationConfirmed).toBe(false);expect(f.collect).not.toHaveBeenCalled();expect(f.env.AI.run).not.toHaveBeenCalled();
    expect(await f.storage.get(NEWS_PREPARATION_FENCE_KEY)).toBeUndefined();expect(await f.storage.get(NEWS_PREPARATION_SLOT_KEY)).toBeDefined();
  });
  it('records successful and cooldown attempts without replacing the publication checkpoint',async()=>{
    const f=fixture(),old=JSON.stringify({checkedAt:'2026-09-29T00:17:00Z',stoppedReason:'ai_quota_exceeded'});
    f.values.set(PREPARATION_REPORT_KEY,old);
    const report={status:'provider_quota_cooldown',stoppedReason:'ai_quota_exceeded',checkedAt:'2026-09-30T00:17:00Z',
      retryAfterAt:'2026-10-01T00:00:00.000Z',publicationConfirmed:false,privateText:'must not escape'};
    expect(await observeNativeNewsPreparation(f.env,f.storage,{now:()=>current,run:async()=>report})).toEqual({report,httpStatus:200});
    const attempt=JSON.parse(f.values.get(PREPARATION_ATTEMPT_KEY));
    expect(attempt).toEqual({schemaVersion:1,startedAt:current.toISOString(),finishedAt:current.toISOString(),
      status:'provider_quota_cooldown',reason:'ai_quota_exceeded',publicationConfirmed:false,retryAfterAt:'2026-10-01T00:00:00.000Z'});
    expect(f.values.get(PREPARATION_REPORT_KEY)).toBe(old);expect(JSON.stringify(attempt)).not.toContain('must not escape');
  });
  it('records a safe failure reason while retaining content and never leaking remote exception text',async()=>{
    const f=fixture();
    const result=await observeNativeNewsPreparation(f.env,f.storage,{now:()=>current,run:async()=>{throw Error('https://secret.invalid/token');}});
    expect(result).toMatchObject({httpStatus:503,report:{status:'degraded',reason:'daily_preparation_unavailable'}});
    const attempt=JSON.parse(f.values.get(PREPARATION_ATTEMPT_KEY));
    expect(attempt.reason).toBe('daily_preparation_unavailable');expect(attempt.publicationConfirmed).toBe(false);
    expect(f.values.size).toBe(1);expect(JSON.stringify(attempt)).not.toContain('secret');
  });
  it('does not undo a publication or infer failure when only the attempt diagnostic write fails',async()=>{
    const f=fixture();f.env.NEWS_STATE.put.mockRejectedValue(Error('network failure'));
    const result=await observeNativeNewsPreparation(f.env,f.storage,{now:()=>current,
      run:async()=>({status:'target_met',publicationConfirmed:true})});
    expect(result).toEqual({httpStatus:200,report:{status:'target_met',publicationConfirmed:true,diagnosticRecorded:false}});
  });
  it('does not write diagnostic state when preparation is disabled',async()=>{
    const f=fixture();f.env.NEWS_AUTOMATION_ENABLED='false';
    await observeNativeNewsPreparation(f.env,f.storage,{now:()=>current,run:async()=>({status:'disabled'})});
    expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
  });
  it('disabled scheduling/public requests do no storage, inference or network work',async()=>{
    const f=fixture();f.env.NEWS_AUTOMATION_ENABLED='false';
    expect((await f.run()).status).toBe('disabled');expect(f.env.NEWS_STATE.get).not.toHaveBeenCalled();expect(f.collect).not.toHaveBeenCalled();
    expect((await worker.fetch(new Request('https://public.example/run',{method:'POST'}))).status).toBe(404);
    expect(f.env.AI.run).not.toHaveBeenCalled();
  });
  it('same-UTC-day quota cooldown leaves the original report, ledger, profile, owner and lease untouched',async()=>{
    const f=fixture();await f.run();
    const checkedAt='2026-09-30T08:00:00Z';f.values.set(PREPARATION_REPORT_KEY,JSON.stringify({checkedAt,stoppedReason:'ai_quota_exceeded'}));
    const before=structuredClone(f.values),fence=await f.storage.get(NEWS_PREPARATION_FENCE_KEY),execute=quotaProbeExecution();
    const transactions=vi.spyOn(f.storage,'transaction');f.env.NEWS_STATE.get.mockClear();f.env.NEWS_STATE.put.mockClear();f.collect.mockClear();
    expect(await f.run({execute})).toEqual({status:'provider_quota_cooldown',stoppedReason:'ai_quota_exceeded',checkedAt,
      retryAfterAt:'2026-10-01T00:00:00.000Z',publicationConfirmed:false,deliveryConfirmed:false});
    expect(f.env.NEWS_STATE.get.mock.calls).toEqual([[DAILY_NEWS_OWNER_KEY,'text'],[PREPARATION_REPORT_KEY,'stream']]);
    expect(f.values).toEqual(before);expect(await f.storage.get(NEWS_PREPARATION_FENCE_KEY)).toEqual(fence);
    expect(transactions).not.toHaveBeenCalled();expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
    expect(f.collect).not.toHaveBeenCalled();expect(execute).not.toHaveBeenCalled();expect(f.env.AI.run).not.toHaveBeenCalled();
  });
  it.each([
    ['2026-09-30T20:59:50Z','2026-09-30T21:01:00Z',true], // Moscow midnight does not reset UTC quota.
    ['2026-09-30T23:59:50Z','2026-10-01T00:00:00Z',false], // Same Moscow date, next UTC day.
    ['2026-10-01T02:59:50+03:00','2026-10-01T00:00:00Z',false], // Normalize an offset before comparing UTC dates.
  ])('uses UTC quota boundary for report %s and tick %s',async(checkedAt,tick,cooling)=>{
    const f=fixture(),execute=quotaProbeExecution();f.env.AI.run.mockResolvedValue({response:'{"status":"held"}'});
    f.values.set(PREPARATION_REPORT_KEY,JSON.stringify({checkedAt,stoppedReason:'ai_quota_exceeded'}));
    const report=await f.run({now:()=>new Date(tick),execute});
    expect(report.status).toBe(cooling?'provider_quota_cooldown':'supply_degraded');
    expect(f.env.AI.run).toHaveBeenCalledTimes(cooling?0:1);expect(execute).toHaveBeenCalledTimes(cooling?0:1);
  });
  it('next UTC day retries the actual binding once; repeated quota persists today and blocks further same-day ticks',async()=>{
    const f=fixture(),execute=quotaProbeExecution();f.env.AI.run.mockResolvedValue({errors:[{code:4006}]});
    f.values.set(PREPARATION_REPORT_KEY,JSON.stringify({checkedAt:'2026-09-30T23:50:00Z',stoppedReason:'ai_quota_exceeded'}));
    const first=await f.run({now:()=>new Date('2026-10-01T00:07:00Z'),execute});
    expect(first.stoppedReason).toBe('ai_quota_exceeded');expect(f.env.AI.run).toHaveBeenCalledTimes(1);
    const saved=f.values.get(PREPARATION_REPORT_KEY),fence=await f.storage.get(NEWS_PREPARATION_FENCE_KEY);
    expect(JSON.parse(saved).checkedAt).toBe('2026-10-01T00:07:00.000Z');
    const second=await f.run({now:()=>new Date('2026-10-01T22:00:00Z'),execute});
    expect(second.status).toBe('provider_quota_cooldown');expect(f.values.get(PREPARATION_REPORT_KEY)).toBe(saved);
    expect(await f.storage.get(NEWS_PREPARATION_FENCE_KEY)).toEqual(fence);expect(f.env.AI.run).toHaveBeenCalledTimes(1);
    f.env.AI.run.mockResolvedValue({response:'{"status":"held"}'});
    expect((await f.run({now:()=>new Date('2026-10-02T00:07:00Z'),execute})).status).toBe('supply_degraded');
    expect(f.env.AI.run).toHaveBeenCalledTimes(2);expect(JSON.parse(f.values.get(DAILY_NEWS_LEDGER_KEY)).providerStop).toBeNull();
  });
  it('opens the next UTC slot when quota was observed before midnight and publication finished after it',async()=>{
    const f=fixture(),observedAt='2026-09-30T23:59:50.000Z',retryAfterAt='2026-10-01T00:00:00.000Z';
    let at=new Date(observedAt);
    const now=()=>at,execute=args=>runDailyNewsAutomation({...args,sources,intake:{details:[detail(0)]}});
    const put=f.env.NEWS_STATE.put.getMockImplementation();
    f.env.NEWS_STATE.put.mockImplementation(async(key,value)=>{
      await put(key,value);
      if(key===DAILY_NEWS_PROFILE_KEY&&at.toISOString()===observedAt)at=new Date('2026-10-01T00:00:02Z');
    });
    f.env.AI.run.mockResolvedValueOnce({status:429,errors:[{code:3036}]}).mockResolvedValue({response:{status:'held'}});

    const report=await f.run({now,execute});
    expect(now().toISOString()).toBe('2026-10-01T00:00:02.000Z');
    expect(report).toMatchObject({stoppedReason:'ai_quota_exceeded',checkedAt:observedAt,providerObservedAt:observedAt,retryAfterAt});
    expect(JSON.parse(f.values.get(DAILY_NEWS_LEDGER_KEY)).providerStop).toMatchObject({observedAt,retryAfterAt});
    at=new Date('2026-10-01T00:17:00Z');
    expect((await f.run({now,execute})).status).toBe('supply_degraded');
    expect(f.env.AI.run).toHaveBeenCalledTimes(2);
  });
  it('honors a refusal observed after midnight even while the fenced public checkpoint recovers',async()=>{
    const f=fixture(),observedAt='2026-10-01T00:00:01.000Z',retryAfterAt='2026-10-02T00:00:00.000Z';
    let at=new Date('2026-09-30T23:59:50Z'),failProfile=true;
    const now=()=>at,execute=args=>runDailyNewsAutomation({...args,sources,intake:{details:[detail(0)]}});
    const put=f.env.NEWS_STATE.put.getMockImplementation();
    f.env.NEWS_STATE.put.mockImplementation(async(key,value)=>{
      if(key===DAILY_NEWS_PROFILE_KEY&&failProfile){failProfile=false;throw Error('profile_write_unavailable');}
      return put(key,value);
    });
    f.env.AI.run.mockImplementationOnce(async()=>{at=new Date(observedAt);return{status:429,errors:[{code:3036}]};});

    await expect(f.run({now,execute})).rejects.toThrow('profile_write_unavailable');
    expect(f.values.has(PREPARATION_REPORT_KEY)).toBe(false);
    expect(JSON.parse(f.values.get(DAILY_NEWS_LEDGER_KEY)).providerStop).toMatchObject({observedAt,retryAfterAt});
    at=new Date('2026-10-01T00:17:00Z');
    expect(await f.run({now,execute})).toMatchObject({stoppedReason:'provider_cooldown',providerObservedAt:observedAt,retryAfterAt});
    expect(f.values.has(DAILY_NEWS_PROFILE_KEY)).toBe(true);
    expect(f.env.AI.run).toHaveBeenCalledOnce();
  });
  it('fails closed when a timed quota report contradicts its daily retry bound',async()=>{
    const f=fixture(),observedAt='2026-09-30T08:00:00Z';
    f.values.set(PREPARATION_REPORT_KEY,JSON.stringify({checkedAt:observedAt,stoppedReason:'ai_quota_exceeded',
      providerObservedAt:observedAt,retryAfterAt:'2026-09-30T09:00:00.000Z'}));
    await expect(f.run()).rejects.toThrow('daily_provider_quota_checkpoint_uncertain');
    expect(f.env.AI.run).not.toHaveBeenCalled();
    expect(await f.storage.get(NEWS_PREPARATION_FENCE_KEY)).toBeUndefined();
  });
  it.each([undefined,null,'2026-09-30','invalid','2026-10-01T00:00:00Z'])('invalid or future quota timestamp %s fails closed without touching the fence',async checkedAt=>{
    const f=fixture(),execute=quotaProbeExecution();f.values.set(PREPARATION_REPORT_KEY,JSON.stringify({checkedAt,stoppedReason:'ai_quota_exceeded'}));
    await expect(f.run({execute})).rejects.toThrow('daily_provider_quota_checkpoint_uncertain');
    expect(f.env.AI.run).not.toHaveBeenCalled();expect(execute).not.toHaveBeenCalled();expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
    expect(await f.storage.get(NEWS_PREPARATION_FENCE_KEY)).toBeUndefined();
  });
  it('retained non-quota errors do not bypass the next actual attempt or authorize a competing owner',async()=>{
    const f=fixture(),execute=quotaProbeExecution();f.env.AI.run.mockResolvedValue({response:'{"status":"held"}'});
    f.values.set(PREPARATION_REPORT_KEY,JSON.stringify({checkedAt:current.toISOString(),stoppedReason:'ai_http_401'}));
    expect((await f.run({execute})).status).toBe('supply_degraded');expect(f.env.AI.run).toHaveBeenCalledTimes(1);
    f.values.set(PREPARATION_REPORT_KEY,JSON.stringify({checkedAt:current.toISOString(),stoppedReason:'ai_quota_exceeded'}));
    f.values.set(DAILY_NEWS_OWNER_KEY,JSON.stringify({schemaVersion:1,owner:'node-fallback',nativeEnabled:false,drained:true}));
    await expect(f.run({execute})).rejects.toThrow('daily_native_owner_not_authorized');expect(f.env.AI.run).toHaveBeenCalledTimes(1);
  });
  it('bounds the one report read and keeps disabled mode free of report reads',async()=>{
    const f=fixture();f.values.set(PREPARATION_REPORT_KEY,' '.repeat(65537));
    await expect(f.run()).rejects.toThrow('daily_storage_capacity');expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
    expect(f.env.NEWS_STATE.get.mock.calls.filter(([key])=>key===PREPARATION_REPORT_KEY)).toHaveLength(1);
    f.env.NEWS_STATE.get.mockClear();f.env.NEWS_AUTOMATION_ENABLED='false';
    expect((await f.run()).status).toBe('disabled');expect(f.env.NEWS_STATE.get).not.toHaveBeenCalled();expect(f.env.AI.run).not.toHaveBeenCalled();
  });
  it.each([[undefined,'json-object'],['responses','responses']])
  ('uses the verified native default or an explicit response-format override (%s)',async (configured,format)=>{
    const f=fixture();
    if(configured!==undefined)f.env.NEWS_AUTOMATION_DRAFT_FORMAT=configured;
    f.env.AI.run.mockResolvedValue(format==='json-object'?{response:{status:'held'}}:{status:'completed',output_text:'{"status":"held"}'});
    const execute=vi.fn(async ({ai,draftFormat,...options})=>{
      expect(draftFormat).toBe(format);
      expect(await ai.request({phase:'draft',messages:[{role:'system',content:'Return JSON.'}]})).toEqual({status:'held'});
      return runDailyNewsAutomation({...options,ai,draftFormat});
    });
    await f.run({execute});
    expect(execute).toHaveBeenCalledOnce();
    expect(f.env.AI.run.mock.calls[0][0]).toBe(DAILY_NEWS_MODELS.draft);
    expect(f.env.AI.run.mock.calls[0][1]).toHaveProperty(format==='json-object'?'response_format.type':'text.format.type',
      format==='json-object'?'json_object':'json_schema');
  });
  it('rejects unknown native draft format before reading or mutating state',async()=>{
    const f=fixture();
    f.env.NEWS_AUTOMATION_DRAFT_FORMAT='bad-format';
    await expect(f.run()).rejects.toThrow('daily_draft_format_invalid');
    expect(f.env.NEWS_STATE.get).not.toHaveBeenCalled();
    expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
  });
  it('uses the shared Moscow annual boundary and requires native owner or explicit bootstrap',async()=>{
    const f=fixture();expect((await f.run({now:()=>new Date(DAILY_NEWS_WINDOW.endExclusive+'T00:00:00+03:00')})).status).toBe('outside_admission_window');
    f.env.NEWS_AUTOMATION_BOOTSTRAP='false';await expect(f.run()).rejects.toThrow('daily_native_owner_not_authorized');
    f.env.NEWS_AUTOMATION_BOOTSTRAP='true';f.values.set(DAILY_NEWS_OWNER_KEY,JSON.stringify({schemaVersion:1,owner:'node-fallback',nativeEnabled:false,drained:true}));
    await expect(f.run()).rejects.toThrow('daily_native_owner_not_authorized');expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
  });
  it('a corrupt existing ledger or profile is never reset by bootstrap',async()=>{
    const f=fixture();f.values.set(DAILY_NEWS_LEDGER_KEY,'{"accepted":"broken"}');
    await expect(f.run()).rejects.toThrow('daily_ledger_invalid');expect(f.env.NEWS_STATE.put).not.toHaveBeenCalled();
    f.values.delete(DAILY_NEWS_LEDGER_KEY);f.values.set(DAILY_NEWS_PROFILE_KEY,'{"records":"broken"}');
    await expect(f.run()).rejects.toThrow('daily_profile_invalid');expect(await f.storage.get(NEWS_PREPARATION_FENCE_KEY)).toBeUndefined();
  });
  it('publishes only validated profile/ledger and reports the actual empty daily deficit',async()=>{
    const f=fixture(),report=await f.run();
    expect(report).toMatchObject({status:'supply_degraded',minimumDeficit:8,newlyAccepted:0,minimum:8,maximum:10,publicationConfirmed:true,deliveryConfirmed:false,
      native:{maximumCandidateAttempts:5,maximumAiCalls:10,sourceCounts:{checkedSources:32}}});
    expect(f.env.AI.run).not.toHaveBeenCalled();
    expect(JSON.parse(f.values.get(DAILY_NEWS_OWNER_KEY))).toMatchObject({owner:'native',nativeEnabled:true,drained:false});
    expect(JSON.parse(f.values.get(DAILY_NEWS_LEDGER_KEY)).accepted).toEqual([]);
    expect(JSON.parse(f.values.get(PREPARATION_REPORT_KEY)).minimumDeficit).toBe(8);
    expect(await f.storage.get(NEWS_PREPARATION_FENCE_KEY)).toMatchObject({lease:null,pendingLedgerSha:null,pendingProfileSha:null});
  });
  it('preserves a saved inference budget and fences a profile PUT with a lost acknowledgement',async()=>{
    const f=fixture();let lost=true;
    f.env.NEWS_STATE.put.mockImplementation(async(key,value)=>{f.values.set(key,value instanceof ReadableStream?await new Response(value).text():value);
      if(key===DAILY_NEWS_PROFILE_KEY&&lost){lost=false;throw Error('simulated_lost_response');}});
    const execute=async({previous,saveCheckpoint})=>{const state={...previous,inferenceBudgets:[{day:'2026-09-30',reservedCalls:1,draftRequests:1}]};
      await saveCheckpoint(state);return{state,profile:await makeDailyApprovedPayload(state.accepted,current),report:{status:'supply_degraded',minimumDeficit:10}};};
    await expect(f.run({execute})).rejects.toThrow('simulated_lost_response');
    expect(JSON.parse(f.values.get(DAILY_NEWS_LEDGER_KEY)).inferenceBudgets[0].reservedCalls).toBe(1);
    const control=await f.storage.get(NEWS_PREPARATION_FENCE_KEY);expect(control.lease).toBeNull();expect(control.pendingProfileSha).toMatch(/^[a-f0-9]{64}$/);
    expect((await f.run({execute})).publicationConfirmed).toBe(true);
    expect((await f.storage.get(NEWS_PREPARATION_FENCE_KEY)).pendingProfileSha).toBeNull();
  });
  it('admits at most five eligible candidates, bypasses unchanged rejections and does not infer unknown dates',async()=>{
    const all=Array.from({length:9},(_,n)=>detail(n)),unknown=detail(99);unknown.evidence.publishedDates=[];
    const rejected=await checkedDailyCandidate(all[0],current,sources);
    const bounded=await boundedNativeNewsCandidates({details:[unknown,...all]},
      {...emptyDailyLedger(current),reviewCache:[{key:rejected.key,status:'rejected',reason:'daily_draft_ungrounded',
        protocolVersion:'literal-evidence-refs-v1',detailReason:'identity'}]},current,sources);
    expect(bounded.intake.details).toEqual(all.slice(1,6));expect(bounded.held.map(row=>row.reason)).toEqual(['daily_publication_date_unknown','daily_draft_ungrounded']);
    const legacy=await boundedNativeNewsCandidates({details:all},
      {...emptyDailyLedger(current),reviewCache:[{key:rejected.legacyKey,status:'rejected',reason:'daily_draft_ungrounded'}]},current,sources);
    expect(bounded.held[1]).toMatchObject({protocolVersion:'literal-evidence-refs-v1',detailReason:'identity'});
    expect(legacy.intake.details).toEqual(all.slice(0,5));
    const wrapper=structuredClone(all[0]);wrapper.evidence.responseSha256='b'.repeat(64);
    const stable=await boundedNativeNewsCandidates({details:[wrapper,...all.slice(1)]},
      {...emptyDailyLedger(current),reviewCache:[{key:rejected.key,status:'rejected',reason:'daily_draft_ungrounded',protocolVersion:'literal-evidence-refs-v1'}]},current,sources);
    expect(stable.intake.details).toEqual(all.slice(1,6));
    const annual=await boundedNativeNewsCandidates({details:all},{...emptyDailyLedger(current),accepted:new Array(3000)},current,sources);
    expect(annual.maximum).toBe(2);expect(annual.intake.details).toHaveLength(2);
  });
  it('uses one exact retained draft for regular review when only the draft budget is closed',async()=>{
    const fresh=Array.from({length:5},(_,n)=>detail(n)),retained=[detail(6),detail(7)];
    const draftAi={request:vi.fn(async({phase,messages})=>{
      expect(phase).toBe('draft');
      const number=JSON.parse(messages[1].content).SOURCE_DATA.url.at(-1);
      return referencedDraftFixture({status:'draft',reason:'',category:'releases',eventIdentity:`literary fixture novel ${number} release`,
        title:{ru:'Издательство выпустило роман',en:'Publisher released a new novel'},
        summary:{ru:'Издательство выпустило новый литературный роман.',en:'The publisher released a new literary novel for readers.'},
        literaryEvidence:'new literary novel',facts:[{quote:'The publisher released a new literary novel for readers.'}]},messages);
    })};
    let ledger=emptyDailyLedger(current);
    for(const article of retained){
      const result=await runDailyNewsAutomation({intake:{details:[article]},previous:ledger,current,sources,ai:draftAi,maxAiCalls:1});
      expect(result.report.stoppedReason).toBe('ai_request_budget_exhausted');
      ledger=result.state;
    }
    expect(ledger.reviewCache.map(row=>row.status)).toEqual(['draft','draft']);
    const retryAt=new Date('2026-10-01T04:47:55Z'),budget={day:'2026-10-01',reservedCalls:20,draftRequests:20};
    const previous={...ledger,inferenceBudgets:[...ledger.inferenceBudgets,budget]};
    const ordered={details:[...fresh,...retained]},bounded=await boundedNativeNewsCandidates(ordered,previous,retryAt,sources);
    expect(bounded.maximum).toBe(5);
    expect(bounded.intake.details).toEqual([retained[0],...fresh.slice(0,4)]);
    const reviewAi={request:vi.fn(async({phase,messages})=>{
      expect(phase).toBe('review');
      expect(JSON.parse(messages[1].content).SOURCE_DATA).toMatchObject({url:retained[0].source.url,text:retained[0].evidence.text});
      return {accepted:true,literaryTopic:true,categoryMatches:true,translationsMatch:true,titleSupported:true,summarySupported:true,
        publicationDateMatches:true,duplicateOf:null,unsupportedClaims:[],factChecks:[{factIndex:0,supported:true}]};
    })};
    const result=await runDailyNewsAutomation({intake:bounded.intake,previous,current:retryAt,sources,ai:reviewAi});
    expect(reviewAi.request).toHaveBeenCalledOnce();
    expect(result.report).toMatchObject({newlyAccepted:1,reservedAiCallsToday:21,draftRequestsToday:20,
      stoppedReason:'ai_daily_candidate_budget_deferred'});
    expect(result.profile.records[0].provenance).toMatchObject({reviewPassed:true,sourceEvidence:{publication:{
      value:retained[0].evidence.publishedDates[0].value}}});

    for(const counters of [{reservedCalls:19,draftRequests:19},{reservedCalls:40,draftRequests:20}]){
      const state={...previous,inferenceBudgets:[{...budget,...counters}]};
      expect((await boundedNativeNewsCandidates(ordered,state,retryAt,sources)).intake.details).toEqual(fresh);
    }
    const edited=structuredClone(retained[0]);edited.evidence.text+=' The publisher added a new detail.';
    expect((await boundedNativeNewsCandidates({details:[...fresh,edited]},previous,retryAt,sources)).intake.details).toEqual(fresh);
  });
  it('reuses prior immutable records only after validating the incoming content, not just its copied old hash field',async()=>{
    const url='https://source.example/news/verified-proof',hash='a'.repeat(64),record={
      id:'daily-'+(await dailyNewsDigest(url)).slice(0,32),eventKey:'daily-topic:'+(await dailyNewsDigest('fixture-topic')).slice(0,40),
      sourceId:'fixture',kind:'news',category:'releases',eventDate:'2026-09-30',publishedAt:'2026-09-30T08:00:00Z',verifiedAt:current.toISOString(),verification:'confirmed',
      title:{ru:'Новый роман',en:'New novel'},summary:{ru:'Издатель представил новый роман.',en:'The publisher announced a new novel.'},
      source:{name:sources[0].name,url,language:'en'},provenance:{reviewKind:'machineReviewed',policy:DAILY_NEWS_POLICY,firstAcceptedAt:current.toISOString(),
        draftModel:DAILY_NEWS_MODELS.draft,reviewModel:DAILY_NEWS_MODELS.review,eventDateBasis:'source-publication',draftSha256:hash,reviewSha256:hash,reviewPassed:true,
        sourceEvidence:{documentSha256:hash,textSha256:hash,accessedAt:'2026-09-30T08:00:00Z',publication:{value:'2026-09-30T08:00:00Z',method:'jsonld.datePublished'},
          quotes:['The publisher announced a new novel.'],literaryQuote:'new novel'}}};
    record.provenance.recordSha256=await dailyNewsDigest(dailyRecordHashPayload(record));const prior=new Map([[record.id,record]]);
    expect(await reusableNativeNewsRecord(structuredClone(record),prior,current,sources)).toBe(record);
    const tampered=structuredClone(record);tampered.title.en='An unsupported replacement';
    await expect(reusableNativeNewsRecord(tampered,prior,current,sources)).rejects.toThrow('daily_record_proof_invalid');
    expect(prior.get(record.id).title.en).toBe('New novel');
  });
  it('accepts only code-owned HTTPS hosts and valid immutable pagination',()=>{
    for(const url of ['http://source.example/news/item1','https://source.example:8443/news/item1','https://u:p@source.example/news/item1',
      'https://127.0.0.1/news/item1','https://source.example/account/private','https://other.example/news/item1'])
      expect(()=>checkedPreparationSourceUrl(url,sources)).toThrow('daily_source_destination_rejected');
    Object.freeze(sources[0].pagination.allowedPathPattern);
    expect(checkedPreparationSourceUrl('https://source.example/news/page/2/',sources).source.id).toBe('fixture');
  });
  it('fetches bounded source bytes with exact evidence hash and rejects cross-host redirects before fetching them',async()=>{
    const html='<html><h1>A literary news article</h1></html>',fetchImpl=vi.fn(async()=>new Response(html,{headers:{'content-type':'text/html'}}));
    const fetchSource=createPreparationSourceFetch({sources,fetchImpl,current:()=>current,maxRequests:1});
    const evidence=await fetchSource('https://source.example/news/item1',{includeBytes:true});
    const expected=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(html)))].map(n=>n.toString(16).padStart(2,'0')).join('');
    expect(evidence).toMatchObject({status:200,sha256:expected,accessedAt:current.toISOString()});expect(evidence.rawBytes.byteLength).toBe(html.length);
    await expect(fetchSource('https://source.example/news/item2')).rejects.toThrow('daily_source_request_budget');
    const redirect=vi.fn(async()=>new Response(null,{status:302,headers:{location:'https://private.example/secret'}}));
    await expect(createPreparationSourceFetch({sources,fetchImpl:redirect})('https://source.example/news/item1')).rejects.toThrow('daily_source_redirect_rejected');
    expect(redirect).toHaveBeenCalledTimes(1);
  });
  it('rejects excess source streams and unexpected MIME types',async()=>{
    const big=vi.fn(async()=>new Response(new Uint8Array(512*1024+1),{headers:{'content-type':'text/html'}}));
    await expect(createPreparationSourceFetch({sources,fetchImpl:big})('https://source.example/news/item1')).rejects.toThrow('daily_source_response_too_large');
    const binary=vi.fn(async()=>new Response('binary',{headers:{'content-type':'application/octet-stream'}}));
    await expect(createPreparationSourceFetch({sources,fetchImpl:binary})('https://source.example/news/item1')).rejects.toThrow('daily_source_content_type_invalid');
  });
  it('accepts a 1.6 MB detail only under its matched frozen registered profile and ignores caller limits',async()=>{
    const size=1_600_000,approved=[Object.freeze({...sources[0],detailMaxBytes:2*1024*1024})];
    const body=()=>new Response(new Uint8Array(size),{headers:{'content-type':'text/html'}});
    const fetchImpl=vi.fn(async()=>body()),fetchSource=createPreparationSourceFetch({sources:approved,fetchImpl,current:()=>current,maxRequests:2});
    const evidence=await fetchSource('https://source.example/news/item1',{maxBytes:1});
    expect(evidence).toMatchObject({bytes:size,status:200,accessedAt:current.toISOString()});
    expect(evidence.rawBytes).toBeUndefined();expect(evidence.sha256).toMatch(/^[a-f0-9]{64}$/);
    await expect(fetchSource('https://unregistered.example/news/item1',{maxBytes:2*1024*1024})).rejects.toThrow('daily_source_destination_rejected');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(createPreparationSourceFetch({sources,fetchImpl})('https://source.example/news/item1',{maxBytes:Infinity}))
      .rejects.toThrow('daily_source_response_too_large');
    await expect(createPreparationSourceFetch({sources:approved,fetchImpl})('https://source.example/news/',{includeBytes:true,maxBytes:Infinity}))
      .rejects.toThrow('daily_source_response_too_large');
    const untrustedCaller={includeBytes:false};Object.defineProperty(untrustedCaller,'maxBytes',{get(){throw Error('caller_limit_read');}});
    expect((await fetchSource('https://source.example/news/item2',untrustedCaller)).bytes).toBe(size);
    await expect(fetchSource('https://source.example/news/item3')).rejects.toThrow('daily_source_request_budget');
  });
  it('uses the two measured magazine/library exceptions from the actual frozen registry',async()=>{
    for(const id of ['asymptote','landesbibliothek-li']){
      const source=LITERARY_NEWS_SOURCES.find(item=>item.id===id),size=1_600_000;
      expect(Object.isFrozen(source)).toBe(true);expect(source.detailMaxBytes).toBe(2*1024*1024);
      const input=source.exampleArticleUrls[0],fetchImpl=vi.fn(async()=>new Response(new Uint8Array(size),{headers:{'content-type':'text/html'}}));
      const evidence=await createPreparationSourceFetch({fetchImpl})(input);
      expect(evidence.bytes).toBe(size);expect(evidence.rawBytes).toBeUndefined();expect(fetchImpl).toHaveBeenCalledTimes(1);
      const signal=fetchImpl.mock.calls[0][1].signal;expect(signal).toBeInstanceOf(AbortSignal);
    }
  });
  it.each([false,true])('enforces the exact 2 MiB cap for approved detail/listing overrides, including streamed bytes (%s)',async includeBytes=>{
    const cap=2*1024*1024,approved=[Object.freeze({...sources[0],listingMaxBytes:cap,detailMaxBytes:cap})];
    const input=includeBytes?'https://source.example/news/':'https://source.example/news/item1';
    const exact=vi.fn(async()=>new Response(new Uint8Array(cap),{headers:{'content-type':'text/html'}}));
    expect((await createPreparationSourceFetch({sources:approved,fetchImpl:exact})(input,{includeBytes})).bytes).toBe(cap);
    const cancelled=vi.fn(),stream=()=>new ReadableStream({start(controller){controller.enqueue(new Uint8Array(cap+1));},cancel:cancelled});
    const excess=vi.fn(async()=>new Response(stream(),{headers:{'content-type':'text/html'}}));
    await expect(createPreparationSourceFetch({sources:approved,fetchImpl:excess})(input,{includeBytes,maxBytes:cap*10}))
      .rejects.toThrow('daily_source_response_too_large');
    expect(cancelled).toHaveBeenCalledTimes(1);
    const oversizedHeader=vi.fn(async()=>new Response(stream(),{headers:{'content-type':'text/html','content-length':String(cap+1)}}));
    await expect(createPreparationSourceFetch({sources:approved,fetchImpl:oversizedHeader})(input,{includeBytes}))
      .rejects.toThrow('daily_source_response_too_large');
    expect(cancelled).toHaveBeenCalledTimes(2);
  });
  it('rejects malformed, inherited, accessor and mutable profile overrides before any fetch',async()=>{
    const fetchImpl=vi.fn();
    for(const field of ['listingMaxBytes','detailMaxBytes'])for(const value of [undefined,null,0,-1,1.5,'2097152',NaN,Infinity,2*1024*1024+1,Number.MAX_SAFE_INTEGER]){
      const approved=[Object.freeze({...sources[0],[field]:value})];
      await expect(createPreparationSourceFetch({sources:approved,fetchImpl})('https://source.example/news/item1'))
        .rejects.toThrow('daily_source_byte_limit_invalid');
    }
    const inherited=Object.freeze(Object.assign(Object.create({detailMaxBytes:2*1024*1024}),sources[0]));
    const getter=vi.fn(()=>2*1024*1024),accessor={...sources[0]};Object.defineProperty(accessor,'detailMaxBytes',{get:getter});Object.freeze(accessor);
    for(const source of [inherited,accessor,{...sources[0],detailMaxBytes:2*1024*1024}])
      await expect(createPreparationSourceFetch({sources:[source],fetchImpl})('https://source.example/news/item1'))
        .rejects.toThrow('daily_source_byte_limit_invalid');
    expect(fetchImpl).not.toHaveBeenCalled();expect(getter).not.toHaveBeenCalled();
  });
  it('uses the matched destination profile after a same-origin redirect and retains deadline enforcement',async()=>{
    const approved=[Object.freeze({...sources[0],detailMaxBytes:2*1024*1024}),
      Object.freeze({...sources[0],id:'small-fixture',url:'https://source.example/short/',linkPattern:/^\/short\/[^/]+$/})];
    const cancelled=vi.fn(),redirectBody=new ReadableStream({start(controller){controller.enqueue(new Uint8Array(1));},cancel:cancelled});
    const fetchImpl=vi.fn(async url=>url.includes('/news/')?new Response(redirectBody,{status:302,headers:{location:'/short/item1'}}):
      new Response(new Uint8Array(512*1024+1),{headers:{'content-type':'text/html'}}));
    await expect(createPreparationSourceFetch({sources:approved,fetchImpl})('https://source.example/news/item1'))
      .rejects.toThrow('daily_source_response_too_large');
    expect(fetchImpl).toHaveBeenCalledTimes(2);expect(cancelled).toHaveBeenCalledTimes(1);
    const noNetwork=vi.fn();
    await expect(createPreparationSourceFetch({sources:approved,fetchImpl:noNetwork,current:()=>current,deadline:current.getTime()})
      ('https://source.example/news/item1')).rejects.toThrow('daily_preparation_deadline');
    expect(noNetwork).not.toHaveBeenCalled();
  });
  it('fits the free-plan external fetch allowance, counts redirects and closes discarded response bodies',async()=>{
    expect(()=>createPreparationSourceFetch({maxRequests:49})).toThrow('daily_source_request_budget_invalid');
    const cancelled=vi.fn(),redirectBody=()=>new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('redirect'));},cancel:cancelled});
    const redirect=vi.fn(async()=>new Response(redirectBody(),{status:302,headers:{location:'https://source.example/news/item2'}}));
    await expect(createPreparationSourceFetch({sources,fetchImpl:redirect,maxRequests:1})('https://source.example/news/item1')).rejects.toThrow('daily_source_request_budget');
    expect(redirect).toHaveBeenCalledTimes(1);expect(cancelled).toHaveBeenCalledTimes(1);
  });
  it('uses the shared AI protocol and latches quota 4006/429 without another request',async()=>{
    const binding={run:vi.fn(async()=>({response:'{"status":"held"}'}))},ai=createPreparationBindingAi(binding);
    expect(await ai.request({phase:'review',messages:[]})).toEqual({status:'held'});expect(binding.run.mock.calls[0][0]).toMatch(/^@cf\//);
    expect(binding.run.mock.calls[0][2].signal).toBeInstanceOf(AbortSignal);
    for(const [result,reason,providerCode] of [
      [{errors:[{code:4006}]},'ai_quota_exceeded',4006],
      [{status:402},'ai_quota_exceeded',402],
      [{status:429,errors:[{code:3040},{code:3036}]},'ai_quota_exceeded',3036],
      [{status:429,errors:[{code:[3040]}]},'ai_http_429'],
      [{status:429,errors:[{code:429}]},'ai_http_429'],
    ]){
      const provider={run:vi.fn(async()=>result)},limited=createPreparationBindingAi(provider);
      const error=await limited.request({phase:'draft',messages:[]}).catch(error=>error);
      expect(error.message).toBe(reason);expect(error.providerCode).toBe(providerCode);
      await expect(limited.request({phase:'draft',messages:[]})).rejects.toThrow(reason);expect(provider.run).toHaveBeenCalledTimes(1);
    }
  });
  it.each([
    async()=>({status:429,errors:[{code:'3040'}]}),
    async()=>{throw Object.assign(Error('capacity temporarily exceeded'),{code:3040,status:429});},
  ])('normalizes an explicit binding capacity code while latching the current run',async run=>{
    const provider={run:vi.fn(run)},ai=createPreparationBindingAi(provider);
    for(const phase of ['draft','review'])
      await expect(ai.request({phase,messages:[]})).rejects.toMatchObject({message:'ai_http_429',httpStatus:429,providerCode:3040});
    expect(provider.run).toHaveBeenCalledOnce();
  });
  it('scheduled quota reports stop retries and keep all public routes closed',async()=>{
    const controller={noRetry:vi.fn()},log=vi.spyOn(console,'log').mockImplementation(()=>{});
    try{await worker.scheduled(controller,{NEWS_AUTOMATION_ENABLED:'true',PREPARATION_COORDINATOR:{idFromName:()=>1,
      get:()=>({fetch:async()=>Response.json({status:'provider_degraded',stoppedReason:'ai_quota_exceeded',minimumDeficit:10})})}});
      expect(controller.noRetry).toHaveBeenCalledTimes(1);expect(log).toHaveBeenCalled();}finally{log.mockRestore();}
  });
});
