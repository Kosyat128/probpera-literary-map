import {describe,expect,it,vi} from 'vitest';
import {syncAutomaticNewsReserve} from './lib/literary-news-automatic-reserve-sync.mjs';
import {AUTOMATIC_NEWS_RESERVE_KEY} from './lib/literary-news-automatic-reserve.mjs';
import {createNewsStorageClient} from './lib/literary-news-kv-sync.mjs';
import {handleNewsRequest} from './workers/literary-news-worker.mjs';
import {verifyPublishedNewsSnapshot} from './lib/literary-news-publication.mjs';
import {validateAutomaticReservePublishedItem} from './lib/literary-news-automatic-reserve.mjs';

const current = new Date('2026-12-11T12:00:00Z');
const facts = {sourceId:'standard-ebooks',canonicalUrl:'https://standardebooks.org/ebooks/sutton-e-griggs/overshadowed',
  title:'Overshadowed',author:'Sutton E. Griggs',publishedAt:'2026-12-10T20:47:44Z'};
const source = {sourceId:'standard-ebooks',read:async()=>({sourceSha256:'c'.repeat(64),records:[facts]})};
const failed = {sourceId:'gutenberg',read:async()=>{throw Error('temporarily unavailable');}};

describe('isolated automatic reserve publication',()=>{
  it('hydrates a new verified edition while one source is unavailable and exposes one exact projection',async()=>{
    const storage = {readAutomaticNewsReserve:vi.fn(async()=>null),writeAutomaticNewsReserve:vi.fn(async()=>{})};
    await expect(syncAutomaticNewsReserve({storage,sources:[source,failed],current})).resolves.toMatchObject({
      status:'partial',written:true,newRows:1,failed:['gutenberg']});
    expect(storage.readAutomaticNewsReserve).toHaveBeenCalledTimes(2);
    expect(storage.writeAutomaticNewsReserve).toHaveBeenCalledOnce();
    const payload = storage.writeAutomaticNewsReserve.mock.calls[0][0];
    const get=vi.fn(async key=>key===AUTOMATIC_NEWS_RESERVE_KEY ? Response.json(payload).body : null);
    const response=await handleNewsRequest(new Request('https://news.probpera.ru/api/literary-news/feed?contract=2&timeZone=Europe%2FMoscow'),
      {NEWS_STATE:{get},NEWS_RELEASE_SHA:'a'.repeat(40)},current);
    expect(response.status).toBe(200);
    const feed=await verifyPublishedNewsSnapshot(await response.json());
    const extra=feed.items.find(item=>item.id.startsWith('reserve-standard-ebooks-'));
    expect(extra).toBeDefined();
    await expect(validateAutomaticReservePublishedItem(extra,current)).resolves.toEqual(extra);
  });
  it('does not replace the prior snapshot if all sources fail or if a competing writer moves it',async()=>{
    const storage={readAutomaticNewsReserve:vi.fn(async()=>null),writeAutomaticNewsReserve:vi.fn(async()=>{})};
    await expect(syncAutomaticNewsReserve({storage,sources:[failed],current})).resolves.toMatchObject({written:false});
    expect(storage.writeAutomaticNewsReserve).not.toHaveBeenCalled();
    storage.readAutomaticNewsReserve.mockResolvedValueOnce(null).mockResolvedValueOnce('{}');
    await expect(syncAutomaticNewsReserve({storage,sources:[source],current})).rejects.toThrow('automatic_news_reserve_changed');
    expect(storage.writeAutomaticNewsReserve).not.toHaveBeenCalled();
  });
  it('limits the storage client to read-only fixed-key access to the automatic reserve',async()=>{
    const mock=vi.fn(async()=>Response.json({success:false,errors:[{code:10009}]},{status:404}));
    const storage=createNewsStorageClient({accountId:'2'.repeat(32),apiToken:'fixture-token',fetchImpl:mock});
    await expect(storage.read('unexpected-key')).rejects.toThrow('Unexpected news storage key');
    await expect(storage.readAutomaticNewsReserve()).resolves.toBeNull();
    expect(storage.writeAutomaticNewsReserve).toBeUndefined();
    expect(mock).toHaveBeenCalledTimes(1);
    for (const [url,options] of mock.mock.calls) {
      expect(url.origin).toBe('https://api.cloudflare.com');
      expect(decodeURIComponent(url.pathname)).toMatch(new RegExp(`/values/${AUTOMATIC_NEWS_RESERVE_KEY}$`));
      expect(options.redirect).toBe('manual');
    }
  });
});
