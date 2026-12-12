import { pathToFileURL } from 'node:url';
import { createNewsStorageClient } from './lib/literary-news-kv-sync.mjs';
import { automaticReservePublishedRecords,validateAutomaticReserveHeartbeat } from './lib/literary-news-automatic-reserve.mjs';

const worker = 'probpera-literary-news-automatic-reserve';
const cron = '11,26,41,56 * * * *';
const fail = code => { throw Error(code); };

export async function verifyAutomaticReserveDeployment({accountId,apiToken,fetchImpl = fetch,current = new Date()} = {}) {
  if (!/^[a-f0-9]{32}$/iu.test(accountId || '') || !/^[A-Za-z0-9_-]{1,512}$/u.test(apiToken || ''))
    fail('automatic_reserve_verification_credentials_missing');
  const fetchSettings = async suffix => {
    const url = new URL('https://api.cloudflare.com');
    url.pathname = `/client/v4/accounts/${accountId}/workers/scripts/${worker}/${suffix}`;
    const response = await fetchImpl(url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Accept:'application/json',Authorization:`Bearer ${apiToken}`}});
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(()=>{});
      fail('automatic_reserve_verification_unavailable');
    }
    const reader = response.body.getReader(), chunks=[];
    let bytes=0;
    try {
      for (;;) {
        const {value,done}=await reader.read();
        if (done) break;
        bytes+=value.byteLength;
        if (bytes>128*1024) fail('automatic_reserve_verification_response_invalid');
        chunks.push(value);
      }
      const payload=JSON.parse(Buffer.concat(chunks,bytes));
      if (payload?.success !== true || !payload.result || typeof payload.result !== 'object')
        fail('automatic_reserve_verification_response_invalid');
      return payload.result;
    } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
  };
  const [settings,schedules] = await Promise.all([fetchSettings('settings'),fetchSettings('schedules')]);
  const bindings = settings.bindings;
  const known = row => ['NEWS_AUTOMATIC_RESERVE_ENABLED','NEWS_STATE','RESERVE_COORDINATOR'].includes(row?.name);
  if (!Array.isArray(bindings) || bindings.length !== 3 || !bindings.every(known)
    || !bindings.some(row=>row.type==='plain_text' && row.name==='NEWS_AUTOMATIC_RESERVE_ENABLED' && row.text==='true')
    || !bindings.some(row=>row.type==='kv_namespace' && row.name==='NEWS_STATE' && row.namespace_id==='f3ae59fd55ee4c0cac8ff1613db81680')
    || !bindings.some(row=>row.type==='durable_object_namespace' && row.name==='RESERVE_COORDINATOR'
      && row.class_name==='LiteraryNewsAutomaticReserveCoordinator')
    || !Array.isArray(schedules.schedules) || schedules.schedules.length!==1 || schedules.schedules[0].cron!==cron)
    fail('automatic_reserve_verification_settings_mismatch');
  const storage=createNewsStorageClient({accountId,apiToken,fetchImpl});
  const [raw,heartbeatRaw]=await Promise.all([storage.readAutomaticNewsReserve(),storage.readAutomaticNewsReserveHeartbeat()]);
  const profile=raw === null ? null : JSON.parse(raw);
  const records = profile===null ? [] : await automaticReservePublishedRecords(profile,current);
  const heartbeat=heartbeatRaw===null ? null : validateAutomaticReserveHeartbeat(JSON.parse(heartbeatRaw),current);
  return {installed:true,worker,cronUtc:cron,providerRequests:4,checkedAt:current.toISOString(),
    profileUpdatedAt:profile?.updatedAt??null,retainedProfileCount:records.length,heartbeat};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const status=await verifyAutomaticReserveDeployment({accountId:process.env.CLOUDFLARE_ACCOUNT_ID,apiToken:process.env.CLOUDFLARE_API_TOKEN});
    console.log(JSON.stringify(status));
  } catch (error) {
    console.error(JSON.stringify({code:/^automatic_reserve_verification_[a-z_]+$/u.test(error?.message||'')
      ? error.message : 'automatic_reserve_verification_failed'}));
    process.exitCode=1;
  }
}
