import {describe,expect,it,vi} from 'vitest';
import {captureChangedNativeNews,checkedNewsCaptureProgress,planNewsCapture,completedNewsCaptureProgress,NEWS_CAPTURE_PROGRESS_KEY} from '../lib/literary-news-capture-progress.mjs';
import {scheduleNativeNewsDelivery,scheduleNextNativeNewsAlarm,LiteraryNewsDeliveryCoordinator} from './literary-news-delivery-worker.mjs';
const current=new Date('2026-10-09T13:25:00Z');
const item=id=>({id,kind:'news',eventDate:'2026-10-09',publishedAt:current.toISOString(),verifiedAt:current.toISOString(),
  title:{ru:id,en:id},summary:{ru:'Описание',en:'Description'},source:{name:'Fixture',url:'https://fixture.example/'+id,language:'en'}});

describe('durable changed-item admission cursor',()=>{
  it('does not let four invalid newest records starve valid tail records and retries failed records later',async()=>{
    const feed={items:Array.from({length:8},(_,i)=>item('record-'+i))};
    const first=await planNewsCapture(feed,current);
    const progress=completedNewsCaptureProgress(first,[],current,first.ids);
    const at=new Date(current.getTime()+300000),second=await planNewsCapture(feed,at,progress);
    expect(second.ids).toEqual(['record-4','record-5','record-6','record-7']);
    const done=completedNewsCaptureProgress(second,second.ids,at);
    expect((await planNewsCapture(feed,new Date(current.getTime()+600000),done)).ids).toEqual([]);
    expect((await planNewsCapture(feed,new Date(current.getTime()+1800000),done)).ids).toEqual(first.ids);
    feed.items[0].summary.ru='Исправлено';
    expect((await planNewsCapture(feed,new Date(current.getTime()+600000),done)).ids).toEqual(['record-0']);
  });
  it('does not trust a future captured timestamp to hide an eligible current item',async()=>{
    const feed={items:[item('first')]},plan=await planNewsCapture(feed,current);
    const progress=completedNewsCaptureProgress(plan,plan.ids,new Date(current.getTime()+86400000));
    expect((await planNewsCapture(feed,current,progress)).ids).toEqual(['first']);
  });
  it('captures all 24 within six five-minute ticks and gives fresh arrivals priority immediately',async()=>{
    const feed={items:Array.from({length:24},(_,i)=>item('old-'+i))};let progress;
    const captured=new Set();
    for(let tick=0;tick<6;tick++){
      const at=new Date(current.getTime()+tick*300000),plan=await planNewsCapture(feed,at,progress);
      expect(plan.ids).toHaveLength(4);plan.ids.forEach(id=>captured.add(id));
      progress=completedNewsCaptureProgress(plan,plan.ids,at);
    }
    expect(captured.size).toBe(24);
    expect((await planNewsCapture(feed,new Date(current.getTime()+30*60000),progress)).ids).toEqual([]);
    feed.items.unshift({...item('brand-new'),publishedAt:new Date(current.getTime()+31*60000).toISOString()});
    const next=await planNewsCapture(feed,new Date(current.getTime()+32*60000),progress);
    expect(next.ids).toEqual(['brand-new']);
    expect(completedNewsCaptureProgress(next,next.ids,current).entries).toHaveLength(24);
  });
  it('captures a real correction, renewed verification and photo changes rather than every regenerated feed',async()=>{
    const feed={items:[item('first')]};const plan=await planNewsCapture(feed,current);
    const progress=completedNewsCaptureProgress(plan,plan.ids,current);
    expect((await planNewsCapture({...feed,generatedAt:new Date(current.getTime()+300000).toISOString()},current,progress)).ids).toEqual([]);
    for(const change of [{summary:{ru:'Уточнение',en:'Correction'}},{verifiedAt:'2026-10-09T13:26:00Z'},{thumbnail:{id:'photo'}}])
      expect((await planNewsCapture({items:[{...feed.items[0],...change}]},new Date(current.getTime()+300000),progress)).ids).toEqual(['first']);
  });
  it('refreshes oldest captured items after an hour and never advances on unsuccessful capture',async()=>{
    const feed={items:[item('first')]},plan=await planNewsCapture(feed,current);
    const progress=completedNewsCaptureProgress(plan,plan.ids,current);
    expect((await planNewsCapture(feed,new Date(current.getTime()+3600000),progress)).ids).toEqual(['first']);
    const storage={get:vi.fn(async()=>progress),put:vi.fn()},capture=vi.fn(async()=>({status:'blocked'}));
    expect(await captureChangedNativeNews({storage,capture})).toEqual({status:'blocked'});
    expect(storage.put).not.toHaveBeenCalled();
    const options=capture.mock.calls[0][0];await options.saveCaptureProgress(progress);
    expect(storage.put).toHaveBeenCalledExactlyOnceWith(NEWS_CAPTURE_PROGRESS_KEY,progress);
  });
  it('preserves all six normal batches before using two spare batches for a finite fresh tail reserve',async()=>{
    const feed={items:Array.from({length:40},(_,index)=>({...item('pool-'+index),
      publishedAt:new Date(current.getTime()-index*3600000).toISOString()}))};
    let progress;
    for(let tick=0;tick<6;tick++){
      const at=new Date(current.getTime()+tick*300000),plan=await planNewsCapture(feed,at,progress);
      expect(plan.ids).toEqual(Array.from({length:4},(_,offset)=>'pool-'+(tick*4+offset)));
      progress=completedNewsCaptureProgress(plan,plan.ids,at);
      expect(progress.entries).toHaveLength((tick+1)*4);expect(progress.reserveEntries).toEqual([]);
    }
    for(let tick=6;tick<8;tick++){
      const at=new Date(current.getTime()+tick*300000),plan=await planNewsCapture(feed,at,progress);
      expect(plan.ids).toEqual(Array.from({length:4},(_,offset)=>'pool-'+(39-(tick-6)*4-offset)));
      progress=completedNewsCaptureProgress(plan,plan.ids,at);
      expect(progress.entries).toHaveLength(24);expect(progress.reserveEntries).toHaveLength((tick-5)*4);
    }
    expect(checkedNewsCaptureProgress(progress)).toBe(progress);
    expect((await planNewsCapture(feed,new Date(current.getTime()+40*60000),progress)).ids).toEqual([]);
    const at=new Date(current.getTime()+120*60000),normal=await planNewsCapture({items:feed.items.slice(0,24)},at,progress);
    const combined=await planNewsCapture(feed,at,progress);
    expect(combined.ids).toEqual(normal.ids);expect(combined.ids).toEqual(['pool-0','pool-1','pool-2','pool-3']);
  });
  it('fills only spare slots after new normal arrivals and reuses the original current-feed proof',async()=>{
    const feed={items:Array.from({length:33},(_,index)=>({...item('pool-'+index),
      publishedAt:new Date(current.getTime()-index*3600000).toISOString()}))};
    let progress;
    for(let tick=0;tick<6;tick++){
      const at=new Date(current.getTime()+tick*300000),plan=await planNewsCapture(feed,at,progress);
      progress=completedNewsCaptureProgress(plan,plan.ids,at);
    }
    const arrival=new Date(current.getTime()+31*60000);
    feed.items.unshift(...Array.from({length:3},(_,i)=>({...item('new-'+i),publishedAt:arrival.toISOString()})));
    const original=structuredClone(feed),plan=await planNewsCapture(feed,new Date(current.getTime()+32*60000),progress);
    expect(plan.ids).toEqual(['new-0','new-1','new-2','pool-32']);
    expect(plan.liveIds).toHaveLength(24);expect(plan.liveReserveIds).toHaveLength(8);expect(feed).toEqual(original);
  });
  it('retains reserve retry backoff and promotes a captured reserve identity without treating it as new',async()=>{
    const feed={items:Array.from({length:25},(_,index)=>({...item('pool-'+index),
      publishedAt:new Date(current.getTime()-index*3600000).toISOString()}))};
    let progress;
    for(let tick=0;tick<6;tick++){
      const plan=await planNewsCapture(feed,current,progress);progress=completedNewsCaptureProgress(plan,plan.ids,current);
    }
    const tail=await planNewsCapture(feed,new Date(current.getTime()+60000),progress);
    expect(tail.ids).toEqual(['pool-24']);
    progress=completedNewsCaptureProgress(tail,[],new Date(current.getTime()+60000),tail.ids);
    expect((await planNewsCapture(feed,new Date(current.getTime()+2*60000),progress)).ids).toEqual([]);
    const retry=await planNewsCapture(feed,new Date(current.getTime()+31*60000),progress);
    expect(retry.ids).toEqual(['pool-24']);progress=completedNewsCaptureProgress(retry,retry.ids,new Date(current.getTime()+31*60000));
    const promoted=await planNewsCapture({...feed,withdrawals:[{id:'pool-0'}]},new Date(current.getTime()+32*60000),progress);
    expect(promoted.ids).toEqual([]);expect(promoted.liveReserveIds).toEqual([]);
    const updated=completedNewsCaptureProgress(promoted,[],new Date(current.getTime()+32*60000));
    expect(updated.entries.some(row=>row.id==='pool-24')).toBe(true);expect(updated.reserveEntries).toBeUndefined();
  });
  it('rejects malformed, oversized or duplicate reserve cursor lanes while accepting legacy checkpoints',()=>{
    const entry={id:'first',revision:'a'.repeat(64),capturedAt:current.toISOString()};
    expect(checkedNewsCaptureProgress({schemaVersion:1,entries:[entry]})).toEqual({schemaVersion:1,entries:[entry]});
    for(const value of [{schemaVersion:1,entries:[entry],reserveEntries:[entry]},
      {schemaVersion:1,entries:[],reserveEntries:{}},
      {schemaVersion:1,entries:[],reserveEntries:[{...entry,revision:'invalid'}]},
      {schemaVersion:1,entries:[],reserveEntries:Array.from({length:9},(_,index)=>({...entry,id:'tail-'+index}))}])
      expect(()=>checkedNewsCaptureProgress(value)).toThrow('delivery_capture_progress_invalid');
  });
  it.each([{schemaVersion:2,entries:[]},{schemaVersion:1,entries:[{id:'a',revision:'bad',capturedAt:current.toISOString()}]}])
    ('rebuilds malformed optimization cursor through the original guarded capture',async progress=>{
      const capture=vi.fn(async()=>({status:'admissions_captured'}));
      expect(await captureChangedNativeNews({storage:{get:async()=>progress},capture})).toEqual({status:'admissions_captured'});
      expect(capture.mock.calls[0][0].captureProgress).toEqual({schemaVersion:1,entries:[]});
    });
});

describe('durable timer supplements Cron through the same dispatch fence',()=>{
  const env={NEWS_DELIVERY_ENABLED:'true'};
  const storage=()=>({setAlarm:vi.fn(),deleteAlarm:vi.fn()});
  it('uses the advised next receipt eligibility to avoid rounding to another Cron tick',async()=>{
    const s=storage(),next='2026-10-09T15:10:29.592Z';
    await scheduleNextNativeNewsAlarm(s,env,{status:'daily_target_deficit',nextDispatchAt:next},current);
    expect(s.setAlarm).toHaveBeenCalledExactlyOnceWith(Date.parse(next));
  });
  it('backs off failed reads by five minutes and rolls closed hours to the next Moscow opening',async()=>{
    const s=storage();await scheduleNextNativeNewsAlarm(s,env,{status:'blocked'},current);
    expect(s.setAlarm).toHaveBeenLastCalledWith(current.getTime()+300000);
    await scheduleNextNativeNewsAlarm(s,env,{status:'daily_target_deficit',nextDispatchAt:'2026-10-09T20:05:00Z'},current);
    expect(s.setAlarm).toHaveBeenLastCalledWith(Date.parse('2026-10-10T05:00:00Z'));
    await scheduleNextNativeNewsAlarm(s,env,{status:'outside_publication_hours'},new Date('2026-10-09T21:00:00Z'));
    expect(s.setAlarm).toHaveBeenLastCalledWith(Date.parse('2026-10-10T05:00:00Z'));
  });
  it.each(['disabled','outside_authorized_window','destination_not_enabled_or_history_gap','dispatch_reconciliation_required'])
    ('does not arm automatic dispatch for %s',async status=>{
      const s=storage();await scheduleNextNativeNewsAlarm(s,env,{status},current);
      expect(s.setAlarm).not.toHaveBeenCalled();expect(s.deleteAlarm).toHaveBeenCalledOnce();
    });
  it('stops the alarm on quota and restores it after the next healthy Cron dispatch',async()=>{
    const s=storage(),next='2026-10-09T15:10:29.592Z';
    const healthy={status:'daily_minimum_reached',nextDispatchAt:next};
    const runTick=vi.fn().mockResolvedValueOnce({status:'blocked',code:'runtime_quota_exceeded'})
      .mockResolvedValueOnce(healthy);
    const coordinator=new LiteraryNewsDeliveryCoordinator({storage:s},env,{runTick,now:()=>current});
    await coordinator.alarm();
    expect(s.deleteAlarm).toHaveBeenCalledOnce();
    expect(s.setAlarm).not.toHaveBeenCalled();

    const fetch=vi.fn((url,init)=>url.endsWith('/capture')
      ?Response.json({status:'capture_not_due'}):coordinator.fetch(new Request(url,init)));
    const controller={noRetry:vi.fn()};
    const cronEnv={...env,DELIVERY_COORDINATOR:{idFromName:()=>1,get:()=>({fetch})}};
    expect(await scheduleNativeNewsDelivery(controller,cronEnv,{now:()=>current,log:vi.fn()})).toEqual(healthy);
    expect(runTick).toHaveBeenCalledTimes(2);
    expect(controller.noRetry).not.toHaveBeenCalled();
    expect(s.setAlarm).toHaveBeenCalledExactlyOnceWith(Date.parse(next));
  });
  it('clears an outstanding alarm when Cron capture observes quota before dispatch',async()=>{
    const s={...storage(),get:async()=>undefined},runTick=vi.fn();
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(current);
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({code:'402'},{status:402})));
    try{
      const coordinator=new LiteraryNewsDeliveryCoordinator({storage:s},{...env,
        SUPABASE_URL:'https://worker-fixture.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'fixture',TELEGRAM_BOT_TOKEN:'fixture'},
      {runTick,now:()=>current});
      const response=await coordinator.fetch(new Request('https://coordinator.internal/capture',{method:'POST'}));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({status:'blocked',code:'runtime_quota_exceeded'});
      expect(s.deleteAlarm).toHaveBeenCalledOnce();
      expect(s.setAlarm).not.toHaveBeenCalled();
      expect(runTick).not.toHaveBeenCalled();
    }finally{vi.unstubAllGlobals();vi.useRealTimers();}
  });
  it('routes an alarm through the exact private dispatch method without any public dispatch capability',async()=>{
    const coordinator=new LiteraryNewsDeliveryCoordinator({storage:storage()},{});
    coordinator.dispatch=vi.fn(async()=>({status:'disabled'}));await coordinator.alarm({retryCount:3});
    expect(coordinator.dispatch).toHaveBeenCalledOnce();
    expect((await coordinator.fetch(new Request('https://internal/alarm',{method:'POST'}))).status).toBe(404);
  });
  it('coalesces concurrent Cron and alarm dispatch until timer persistence finishes',async()=>{
    let finish;
    const gate=new Promise(resolve=>{finish=resolve;});
    const s={setAlarm:vi.fn(),deleteAlarm:vi.fn(async()=>gate)};
    const coordinator=new LiteraryNewsDeliveryCoordinator({storage:s},{});
    const first=coordinator.dispatch(),second=coordinator.dispatch();
    await vi.waitFor(()=>expect(s.deleteAlarm).toHaveBeenCalledOnce());
    finish();expect(await first).toMatchObject({status:'disabled'});expect(await second).toMatchObject({status:'disabled'});
    expect(s.deleteAlarm).toHaveBeenCalledOnce();
    await coordinator.dispatch();expect(s.deleteAlarm).toHaveBeenCalledTimes(2);
  });
  it('exposes a safe retry when alarm persistence fails, retaining the same provider receipt guard on retry',async()=>{
    const coordinator=new LiteraryNewsDeliveryCoordinator({storage:storage()},{});
    coordinator.dispatch=vi.fn(async()=>{throw Error('PRIVATE storage diagnostic');});
    await expect(coordinator.alarm()).rejects.toThrow('delivery_alarm_retry_required');
    expect(coordinator.dispatch).toHaveBeenCalledOnce();
  });
});
