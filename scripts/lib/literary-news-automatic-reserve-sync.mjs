import { mergeAutomaticNewsReserve } from './literary-news-automatic-reserve.mjs';

/**
 * Collect independently, then validate one immutable publication profile.
 * The caller owns the single-writer boundary.
 */
export async function syncAutomaticNewsReserve({ storage, sources, current = new Date() }) {
  const raw = await storage.readAutomaticNewsReserve();
  const previous = raw === null ? null : JSON.parse(raw);
  const projections = await Promise.allSettled(sources.map(async ({sourceId,read}) => {
    const result = await read({current});
    return {sourceId,sourceSha256:result.sourceSha256,records:result.records};
  }));
  const batches = projections.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  const failed = sources.filter((_,index)=>projections[index].status === 'rejected').map(row=>row.sourceId);
  if (!batches.length) return {status:'sources_unavailable',checkedAt:current.toISOString(),failed,written:false,newRows:0};
  const {payload,newRows,changed} = await mergeAutomaticNewsReserve({previous,batches,current});
  const written = changed && (previous !== null || payload.rows.length > 0);
  if (written) {
    if (await storage.readAutomaticNewsReserve() !== raw) throw Error('automatic_news_reserve_changed');
    await storage.writeAutomaticNewsReserve(payload);
  }
  return {status:failed.length ? 'partial' : 'ok',checkedAt:current.toISOString(),written,newRows,
    retained:payload.rows.length,failed,sources:batches.map(batch=>({id:batch.sourceId,eligible:batch.records.length}))};
}
