import { validDate, validTimestamp } from './literary-news-reviewed.mjs';
import { dailyNewsDay, dailyPublicationEpoch } from './literary-news-daily-profile.mjs';
import { newsEditorialExclusion } from './literary-news-editorial-scope.mjs';
import { newsDigest, publicNewsItem } from './literary-news-publication.mjs';

export const AUTOMATIC_NEWS_RESERVE_KEY = 'literary-news:v1:approved-profile:automatic-editions';
export const AUTOMATIC_NEWS_RESERVE_HEARTBEAT_KEY = 'literary-news:v1:automatic-reserve:heartbeat';
export const AUTOMATIC_NEWS_RESERVE_MAX_BYTES = 192 * 1024;
export const AUTOMATIC_NEWS_RESERVE_MAX_ROWS = 120;
export const AUTOMATIC_NEWS_RESERVE_SOURCES = Object.freeze({
  'standard-ebooks': { name: 'Standard Ebooks', origin: 'https://standardebooks.org',
    path: /^\/ebooks\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?$/u },
  gutenberg: { name: 'Project Gutenberg', origin: 'https://www.gutenberg.org', path: /^\/ebooks\/[1-9]\d{0,7}$/u },
  librivox: { name: 'LibriVox', origin: 'https://librivox.org', path: /^\/[a-z0-9][a-z0-9-]{2,179}\/$/u },
});
const DAY = 86_400_000;
const MAX_INITIAL_AGE = 7 * DAY;
const RETENTION = 30 * DAY;
const MAX_SOURCE_DAY = 4;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const toDisplay = value => typeof value === 'string' ? value.normalize('NFC').replace(/[\s\u00a0]+/gu,' ').trim() : '';
const validDisplay = (value, limit) => typeof value === 'string' && value === toDisplay(value) && value.length <= limit
  && /\p{L}/u.test(value) && !/[<>\p{Cc}\p{Cf}]/u.test(value);
const fail = () => { throw Error('automatic_news_reserve_invalid'); };
const encode = value => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;

export function validateAutomaticReserveHeartbeat(value,current = new Date()) {
  const statuses=['ok','partial','sources_unavailable','automatic_news_reserve_sync_failed'];
  const fields=['schemaVersion','checkedAt','slot','status','newRows','retained','written'];
  if (!object(value) || Object.keys(value).some(key=>!fields.includes(key)) || value.schemaVersion!==1
    || !validTimestamp(value.checkedAt) || Date.parse(value.checkedAt)>current.getTime()
    || value.slot!==Math.floor(Date.parse(value.checkedAt)/21_600_000) || !statuses.includes(value.status)) fail();
  for (const key of ['newRows','retained']) {
    if (value[key]!==undefined && (!Number.isInteger(value[key]) || value[key]<0 || value[key]>AUTOMATIC_NEWS_RESERVE_MAX_ROWS)) fail();
  }
  if (value.written!==undefined && typeof value.written!=='boolean') fail();
  return value;
}

function sourceUrl(sourceId, input) {
  const source = Object.hasOwn(AUTOMATIC_NEWS_RESERVE_SOURCES,sourceId) && AUTOMATIC_NEWS_RESERVE_SOURCES[sourceId];
  if (!source || typeof input !== 'string' || input.length > 220) return null;
  try {
    const url = new URL(input);
    if (url.origin === source.origin && url.href === input && !url.search && !url.hash && !url.username && !url.password
      && source.path.test(url.pathname)) return url;
  } catch { /* Unsupported origin or malformed address. */ }
  return null;
}

function checkedFacts(value, current) {
  if (!object(value) || Object.keys(value).length !== 5) fail();
  const {sourceId,canonicalUrl,title,author,publishedAt} = value;
  const url = sourceUrl(sourceId, canonicalUrl), at = dailyPublicationEpoch(publishedAt);
  if (!url || !validDisplay(title,190) || !validDisplay(author,140) || !Number.isFinite(at) || at > current.getTime()
    || newsEditorialExclusion({title,summary:author,source:{url:canonicalUrl}})) fail();
  return {sourceId,canonicalUrl,title,author,publishedAt};
}

function template({sourceId,title,author}) {
  const source = AUTOMATIC_NEWS_RESERVE_SOURCES[sourceId];
  const isAudio = sourceId === 'librivox';
  return {
    title:{ru:isAudio ? `На LibriVox появилась аудиокнига «${title}»` : `${source.name} выпустил электронное издание «${title}»`,
      en:isAudio ? `LibriVox released an audiobook of ${title}` : `${source.name} released a digital edition of ${title}`},
    summary:{ru:`Автор произведения - ${author}. ${isAudio ? 'Запись можно слушать' : 'Издание можно читать'} на сайте проекта.`,
      en:`The work is by ${author}. The ${isAudio ? 'recording' : 'edition'} is available on the project's website.`},
  };
}

async function reserveId(facts) {
  return `reserve-${facts.sourceId}-${(await newsDigest(facts.canonicalUrl)).slice(0,32)}`;
}

function publishedEventDay(publishedAt) {
  return validDate(publishedAt) ? publishedAt : dailyNewsDay(new Date(publishedAt));
}

function project(row) {
  const facts = row.facts;
  return {
    id:row.id,eventKey:row.id,category:'releases',kind:'news',
    eventDate:publishedEventDay(facts.publishedAt),publishedAt:facts.publishedAt,
    verifiedAt:row.acceptedAt,verification:'confirmed',...template(facts),
    source:{name:AUTOMATIC_NEWS_RESERVE_SOURCES[facts.sourceId].name,url:facts.canonicalUrl,language:'en'},region:'global',
  };
}

export async function validateAutomaticNewsReserve(value, current = new Date()) {
  if (!Number.isFinite(current.getTime()) || !object(value) || Object.keys(value).length !== 3 || value.schemaVersion !== 1
    || !validTimestamp(value.updatedAt) || Date.parse(value.updatedAt) > current.getTime()
    || !Array.isArray(value.rows) || value.rows.length > AUTOMATIC_NEWS_RESERVE_MAX_ROWS
    || encode(value) > AUTOMATIC_NEWS_RESERVE_MAX_BYTES) fail();
  const ids = new Set(), counts = new Map();
  for (const row of value.rows) {
    if (!object(row) || Object.keys(row).length !== 5) fail();
    const facts = checkedFacts(row.facts,current), published = dailyPublicationEpoch(facts.publishedAt);
    const accepted = Date.parse(row.acceptedAt);
    if (!validTimestamp(row.acceptedAt) || accepted < published || accepted - published > MAX_INITIAL_AGE
      || accepted > Date.parse(value.updatedAt) || ids.has(row.id)
      || !hash(row.sourceSha256) || !hash(row.factsSha256)
      || row.id !== await reserveId(facts) || row.factsSha256 !== await newsDigest(facts)
      || newsEditorialExclusion(project(row))) fail();
    ids.add(row.id);
    const bucket=`${facts.sourceId}:${publishedEventDay(facts.publishedAt)}`;
    const count=(counts.get(bucket)||0)+1;
    if (count>MAX_SOURCE_DAY) fail();
    counts.set(bucket,count);
  }
  return value;
}

export async function automaticReservePublishedRecords(value, current = new Date()) {
  return (await validateAutomaticNewsReserve(value,current)).rows.map(project);
}

/** Reconstruct the exact fixed public projection. A private profile read still validates its source evidence. */
export async function validateAutomaticReservePublishedItem(item, current = new Date()) {
  if (!object(item) || !validTimestamp(item.verifiedAt) || Date.parse(item.verifiedAt) > current.getTime()) fail();
  const sourceId = Object.keys(AUTOMATIC_NEWS_RESERVE_SOURCES).find(id => sourceUrl(id,item.source?.url));
  const isAudio = sourceId === 'librivox';
  if (!sourceId) fail();
  const prefix = isAudio ? 'LibriVox released an audiobook of ' : `${AUTOMATIC_NEWS_RESERVE_SOURCES[sourceId].name} released a digital edition of `;
  const start = 'The work is by ', end = isAudio ? ". The recording is available on the project's website." : ". The edition is available on the project's website.";
  if (typeof item.title?.en !== 'string' || !item.title.en.startsWith(prefix)
    || typeof item.summary?.en !== 'string' || !item.summary.en.startsWith(start) || !item.summary.en.endsWith(end)) fail();
  const facts = checkedFacts({sourceId,canonicalUrl:item.source.url,title:item.title.en.slice(prefix.length),
    author:item.summary.en.slice(start.length,-end.length),publishedAt:item.publishedAt},current);
  const accepted = Date.parse(item.verifiedAt), issued = dailyPublicationEpoch(facts.publishedAt);
  if (accepted < issued || accepted-issued > MAX_INITIAL_AGE) fail();
  const expected = publicNewsItem(project({id:await reserveId(facts),facts,acceptedAt:item.verifiedAt}));
  if (JSON.stringify(item) !== JSON.stringify(expected) || newsEditorialExclusion(expected)) fail();
  return expected;
}

/** Retain exact first observations. Feed disappearance, stale dates and edits do not create another post. */
export async function mergeAutomaticNewsReserve({previous = null, batches, current = new Date()}) {
  if (!Number.isFinite(current.getTime()) || !Array.isArray(batches) || batches.length > Object.keys(AUTOMATIC_NEWS_RESERVE_SOURCES).length) fail();
  const before = previous === null ? [] : (await validateAutomaticNewsReserve(previous,current)).rows;
  const live = new Map(before.filter(row => current.getTime()-dailyPublicationEpoch(row.facts.publishedAt) <= RETENTION).map(row=>[row.id,row]));
  const ids = new Set(), conflicts = new Set(), available = new Map();
  for (const batch of batches) {
    if (!object(batch) || !Object.hasOwn(AUTOMATIC_NEWS_RESERVE_SOURCES,batch.sourceId) || !hash(batch.sourceSha256)
      || ids.has(batch.sourceId) || !Array.isArray(batch.records) || batch.records.length > 60) fail();
    ids.add(batch.sourceId);
    for (const record of batch.records) {
      try {
        const facts = checkedFacts({sourceId:record.sourceId,canonicalUrl:record.canonicalUrl,
          title:toDisplay(record.title),author:toDisplay(record.author),publishedAt:record.publishedAt},current);
        if (facts.sourceId !== batch.sourceId || current.getTime()-dailyPublicationEpoch(facts.publishedAt) > MAX_INITIAL_AGE) continue;
        const id = await reserveId(facts), factsSha256 = await newsDigest(facts);
        if (available.has(id) && available.get(id).factsSha256 !== factsSha256) { conflicts.add(id); continue; }
        available.set(id,{id,facts,factsSha256,sourceSha256:batch.sourceSha256,acceptedAt:current.toISOString()});
      } catch { /* An unsupported input cannot become a reviewed edition. */ }
    }
  }
  const counts = new Map();
  const bucket = row => `${row.facts.sourceId}:${publishedEventDay(row.facts.publishedAt)}`;
  for (const row of live.values()) counts.set(bucket(row),(counts.get(bucket(row)) || 0)+1);
  for (const row of [...available.values()].sort((a,b)=>dailyPublicationEpoch(b.facts.publishedAt)-dailyPublicationEpoch(a.facts.publishedAt)
    || compare(a.id,b.id))) {
    if (live.has(row.id) || conflicts.has(row.id)) continue;
    const key = bucket(row), count = counts.get(key) || 0;
    if (count >= MAX_SOURCE_DAY || newsEditorialExclusion(project(row))) continue;
    live.set(row.id,row);
    counts.set(key,count+1);
  }
  const rows = [...live.values()].sort((a,b)=>dailyPublicationEpoch(b.facts.publishedAt)-dailyPublicationEpoch(a.facts.publishedAt)
    || compare(a.id,b.id)).slice(0,AUTOMATIC_NEWS_RESERVE_MAX_ROWS);
  if (previous !== null && JSON.stringify(rows) === JSON.stringify(before)) return {payload:previous,newRows:0,changed:false};
  const beforeIds = new Set(before.map(row=>row.id));
  const newRows = rows.filter(row=>!beforeIds.has(row.id)).length;
  const payload = await validateAutomaticNewsReserve({schemaVersion:1,updatedAt:current.toISOString(),rows},current);
  return {payload,newRows,changed:true};
}
