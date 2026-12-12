import { pathToFileURL } from 'node:url';
import { createNewsStorageClient } from './lib/literary-news-kv-sync.mjs';
import { syncAutomaticNewsReserve } from './lib/literary-news-automatic-reserve-sync.mjs';
export { syncAutomaticNewsReserve };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { automaticReserveSourceReaders } = await import('./lib/literary-news-automatic-reserve-sources.mjs');
    const storage = createNewsStorageClient({accountId:process.env.CLOUDFLARE_ACCOUNT_ID,apiToken:process.env.CLOUDFLARE_API_TOKEN});
    const result = await syncAutomaticNewsReserve({sources:automaticReserveSourceReaders,
      storage:{ readAutomaticNewsReserve:()=>storage.readAutomaticNewsReserve(),writeAutomaticNewsReserve:async()=>{} }});
    result.wouldWrite = result.written;
    result.written = false;
    console.log(JSON.stringify(result));
    if (result.status === 'sources_unavailable') process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({status:'automatic_news_reserve_sync_failed'}));
    process.exitCode = 1;
  }
}
