import { readFile } from 'node:fs/promises';
import { describe,expect,it,vi } from 'vitest';
import worker,{AUTOMATIC_NEWS_RESERVE_CRON,AUTOMATIC_NEWS_RESERVE_COORDINATOR,AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY,AUTOMATIC_NEWS_RESERVE_REFILL_URL,
  AUTOMATIC_NEWS_RESERVE_STATE_KEY,LiteraryNewsAutomaticReserveCoordinator,scheduleAutomaticNewsReserve}
  from './literary-news-automatic-reserve-worker.mjs';
import {AUTOMATIC_NEWS_RESERVE_KEY} from '../lib/literary-news-automatic-reserve.mjs';

const request = (url=AUTOMATIC_NEWS_RESERVE_REFILL_URL,method='POST') => new Request(url,{method});
const source = {sourceId:'standard-ebooks',read:async()=>({sourceSha256:'c'.repeat(64),records:[
  {sourceId:'standard-ebooks',canonicalUrl:'https://standardebooks.org/ebooks/sutton-e-griggs/overshadowed',
    title:'Overshadowed',author:'Sutton E. Griggs',publishedAt:'2026-12-10T20:47:44Z'},
]})};

function fixture({time='2026-12-12T03:11:00Z',enabled='true',synchronize,sources=[source],kv=new Map()}={}) {
  const control = new Map(), storage = {
    get:vi.fn(async key=>control.get(key)),
    put:vi.fn(async (key,value)=>{control.set(key,value);}),
  };
  const binding = {
    get:vi.fn(async key=>kv.get(key)??null),
    put:vi.fn(async (key,value)=>{kv.set(key,value);}),
  };
  const env = {NEWS_AUTOMATIC_RESERVE_ENABLED:enabled,NEWS_STATE:binding};
  const options = {now:()=>new Date(time),synchronize,sources};
  const coordinator = new LiteraryNewsAutomaticReserveCoordinator({storage},env,options);
  return {coordinator,storage,binding,kv,control,env,setTime:value=>{time=value;},
    reconstruct:()=>new LiteraryNewsAutomaticReserveCoordinator({storage},env,options)};
}

describe('independent automatic reserve scheduler',()=>{
  it('uses the deployed Cron and forbids public ingress',async()=>{
    const config=JSON.parse(await readFile(new URL('../wrangler.literary-news-automatic-reserve.jsonc',import.meta.url),'utf8'));
    expect(config.triggers.crons).toEqual([AUTOMATIC_NEWS_RESERVE_CRON]);
    expect(config.workers_dev).toBe(false);expect(config.preview_urls).toBe(false);
    expect(config.ai).toBeUndefined();expect(config.services).toBeUndefined();
    expect(config.vars).toEqual({NEWS_AUTOMATIC_RESERVE_ENABLED:'false'});
    expect((await worker.fetch(request())).status).toBe(404);
    const f=fixture(),disabled=fixture({enabled:'false'});
    expect((await disabled.coordinator.fetch(request())).status).toBe(404);
    expect((await f.coordinator.fetch(request('https://elsewhere.invalid/refill'))).status).toBe(404);
    expect((await f.coordinator.fetch(request(AUTOMATIC_NEWS_RESERVE_REFILL_URL,'GET'))).status).toBe(404);
    expect(f.storage.get).not.toHaveBeenCalled();expect(disabled.binding.get).not.toHaveBeenCalled();
  });
  it('replenishes at first activation and keeps the original durable record through a second window',async()=>{
    const f=fixture();
    expect(await (await f.coordinator.fetch(request())).json()).toEqual({status:'ok',newRows:1,retained:1,written:true});
    expect(f.binding.get.mock.calls).toEqual([[AUTOMATIC_NEWS_RESERVE_KEY,'text'],[AUTOMATIC_NEWS_RESERVE_KEY,'text']]);
    expect(f.binding.put).toHaveBeenCalledTimes(2);
    const prior=f.kv.get(AUTOMATIC_NEWS_RESERVE_KEY);
    expect(JSON.parse(f.kv.get(AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY))).toEqual({
      schemaVersion:1,checkedAt:'2026-12-12T03:11:00.000Z',slot:Math.floor(Date.parse('2026-12-12')/21600000),
      status:'ok',newRows:1,retained:1,written:true});
    expect(await (await f.reconstruct().fetch(request())).json()).toEqual({status:'not_due'});
    f.setTime('2026-12-12T06:11:00Z');
    expect(await (await f.reconstruct().fetch(request())).json()).toEqual({status:'ok',newRows:0,retained:1,written:false});
    expect(f.binding.put.mock.calls.filter(([key])=>key===AUTOMATIC_NEWS_RESERVE_KEY)).toHaveLength(1);
    expect(f.kv.get(AUTOMATIC_NEWS_RESERVE_KEY)).toBe(prior);
  });
  it('shares in-flight work and treats partial source success as a completed slot',async()=>{
    const sync=vi.fn(async()=>({status:'partial',newRows:3,retained:5,written:true}));
    const f=fixture({synchronize:sync});
    const response=await Promise.all([f.coordinator.fetch(request()),f.coordinator.fetch(request())]);
    expect(await Promise.all(response.map(x=>x.json()))).toEqual(Array(2).fill({status:'partial',newRows:3,retained:5,written:true}));
    expect(sync).toHaveBeenCalledOnce();
    expect(await (await f.reconstruct().fetch(request())).json()).toEqual({status:'not_due'});
  });
  it('records an interrupted attempt and retries only after thirty minutes',async()=>{
    const sync=vi.fn().mockResolvedValueOnce({status:'sources_unavailable'}).mockRejectedValueOnce(Error('private source text'))
      .mockResolvedValueOnce({status:'ok',newRows:0,retained:0,written:false});
    const f=fixture({synchronize:sync});
    expect((await f.coordinator.fetch(request())).status).toBe(503);
    expect(f.control.get(AUTOMATIC_NEWS_RESERVE_STATE_KEY).completed).toBe(false);
    expect(JSON.parse(f.kv.get(AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY))).toMatchObject({status:'sources_unavailable'});
    f.setTime('2026-12-12T03:26:00Z');
    expect(await (await f.reconstruct().fetch(request())).json()).toEqual({status:'retry_deferred'});
    f.setTime('2026-12-12T03:41:00Z');
    expect(await (await f.reconstruct().fetch(request())).json()).toEqual({status:'automatic_news_reserve_sync_failed'});
    expect(JSON.parse(f.kv.get(AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY))).toMatchObject({status:'automatic_news_reserve_sync_failed'});
    f.setTime('2026-12-12T04:11:00Z');
    expect(await (await f.reconstruct().fetch(request())).json()).toMatchObject({status:'ok',newRows:0});
    expect(sync).toHaveBeenCalledTimes(3);
  });
  it('does not disturb a completed refill or retry if the statistics key fails to write',async()=>{
    const f=fixture();
    f.binding.put.mockImplementation(async (key,value)=>{
      if (key===AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY) throw Error('private storage diagnostic');
      f.kv.set(key,value);
    });
    expect(await (await f.coordinator.fetch(request())).json()).toEqual({status:'ok',newRows:1,retained:1,written:true});
    expect(f.kv.has(AUTOMATIC_NEWS_RESERVE_KEY)).toBe(true);
    expect(f.kv.has(AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY)).toBe(false);
    expect(await (await f.reconstruct().fetch(request())).json()).toEqual({status:'not_due'});
  });
  it('only invokes the private singleton from the exact enabled schedule and logs allowlisted fields',async()=>{
    const fetch=vi.fn(async()=>Response.json({status:'ok',newRows:2,retained:6,written:true,raw:'never log'}));
    const coordinator={idFromName:vi.fn(()=>5),get:vi.fn(()=>({fetch}))}, log=vi.fn();
    const env={RESERVE_COORDINATOR:coordinator,NEWS_AUTOMATIC_RESERVE_ENABLED:'true'};
    await scheduleAutomaticNewsReserve({cron:'0 * * * *'},env,{log});
    await scheduleAutomaticNewsReserve({cron:AUTOMATIC_NEWS_RESERVE_CRON},{...env,NEWS_AUTOMATIC_RESERVE_ENABLED:'false'},{log});
    expect(fetch).not.toHaveBeenCalled();
    await expect(scheduleAutomaticNewsReserve({cron:AUTOMATIC_NEWS_RESERVE_CRON},env,{log})).resolves.toBe('ok');
    expect(coordinator.idFromName).toHaveBeenCalledExactlyOnceWith(AUTOMATIC_NEWS_RESERVE_COORDINATOR);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(AUTOMATIC_NEWS_RESERVE_REFILL_URL,{method:'POST'});
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({component:'literary-news-automatic-reserve',status:'ok',newRows:2,retained:6,written:true}));
    fetch.mockResolvedValueOnce(Response.json({status:'sources_unavailable'},{status:503}));
    await expect(scheduleAutomaticNewsReserve({cron:AUTOMATIC_NEWS_RESERVE_CRON},env,{log})).rejects.toThrow('automatic_news_reserve_sync_failed');
  });
});
