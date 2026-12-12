import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { load } from 'cheerio/slim';
import { newsEditorialExclusion } from './literary-news-editorial-scope.mjs';

// Official documentation: https://librivox.org/api/info and
// https://librivox.org/pages/librivox-feeds/ . The API's `since` concerns
// catalogued recording projects. `copyright_year` concerns the source text.
export const LIBRIVOX_RELEASES_RSS_URL = 'https://librivox.org/rss/latest_releases';
export const LIBRIVOX_AUDIOBOOKS_API_URL = 'https://librivox.org/api/feed/audiobooks';
export const LIBRIVOX_RESERVE_LIMITS = Object.freeze({
  responseBytes: 512 * 1024, apiRecords: 50, rssItems: 50, releases: 16,
  lookbackDays: 31, defaultLookbackDays: 7, timeoutMs: 15000,
});

// An explicit literary recording lane. Unknown/nonfiction/religious/political
// genres do not acquire a release authorization merely by appearing in RSS.
const literaryGenres = new Set([
  "Children's Fiction", "Children's Poetry", 'Action & Adventure', 'Crime & Mystery Fiction',
  'Detective Fiction', 'Dramatic Readings', 'Epistolary Fiction', 'Fables', 'Fairy Tales',
  'Fantastic Fiction', 'Fantasy Fiction', 'General Fiction', 'Gothic Fiction', 'Historical Fiction',
  'Humorous Fiction', 'Literary Fiction', 'Plays', 'Poetry', 'Poetry (Multi-voice)',
  'Multi-version (Weekly and Fortnightly poetry)', 'Romance', 'Romance Fiction',
  'Science Fiction', 'Short Stories', 'Tragedy', 'Comedy',
].map(value => value.toLowerCase()));
const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const fail = code => { throw Error(code); };
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function options({ current = new Date(), since, limit = LIBRIVOX_RESERVE_LIMITS.releases } = {}) {
  if (!(current instanceof Date) || !Number.isFinite(current.getTime()) || !Number.isSafeInteger(limit)
    || limit < 1 || limit > LIBRIVOX_RESERVE_LIMITS.releases) fail('librivox_options_invalid');
  const earliest = current.getTime() - LIBRIVOX_RESERVE_LIMITS.lookbackDays * 86400000;
  const start = since === undefined ? Math.floor((current.getTime() - LIBRIVOX_RESERVE_LIMITS.defaultLookbackDays * 86400000) / 1000) : since;
  if (!Number.isSafeInteger(start) || start * 1000 < earliest - 1000 || start * 1000 > current.getTime()) fail('librivox_since_invalid');
  return { current, since: start, limit };
}

function text(value, maximum) {
  if (typeof value !== 'string' || value.length > maximum * 4 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
    || /<\s*(?:script|style|iframe|object|svg|form)\b/iu.test(value)) return null;
  // Cheerio only parses text; it never loads images, links or external entities.
  const plain = load(value).root().text().normalize('NFC').replace(/\s+/gu, ' ').trim();
  return plain && plain.length <= maximum && !/[<>]/u.test(plain) ? plain : null;
}

function officialUrl(value, path) {
  if (typeof value !== 'string' || value.length > 700 || /[\u0000-\u0020\u007f\\%]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== 'https://librivox.org' || url.username || url.password
      || url.search || url.hash || !path.test(url.pathname)) return null;
    return url.href;
  } catch { return null; }
}

function catalogUrl(value) {
  const url = officialUrl(value, /^\/[a-z0-9]+(?:-[a-z0-9]+)*\/$/u);
  return url && !/^https:\/\/librivox\.org\/(?:api|rss|pages|search|author|reader|genre|language|login|logout|contact|about|feed)\/$/u.test(url) ? url : null;
}

function catalogDay(value, current) {
  if (typeof value !== 'string' || value.length > 100) return null;
  const match = /^(?:(Sun|Mon|Tue|Wed|Thu|Fri|Sat),\s*)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+([+-]\d{4}|GMT|UTC)$/iu.exec(value.trim());
  if (!match) return null;
  const month = months.indexOf(match[3].toLowerCase()), day = Number(match[2]), year = Number(match[4]);
  const date = new Date(Date.UTC(year, month, day));
  if (year < 2005 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day
    || match[1] && weekdays[date.getUTCDay()] !== match[1].toLowerCase()
    || Number(match[5]) > 23 || Number(match[6]) > 59 || Number(match[7]) > 59) return null;
  const zone = match[8], hours = /^[+-]/u.test(zone) ? Number(zone.slice(1, 3)) : 0;
  const minutes = /^[+-]/u.test(zone) ? Number(zone.slice(3, 5)) : 0;
  if (hours > 14 || minutes > 59 || hours === 14 && minutes !== 0) return null;
  const offset = (zone.startsWith('-') ? -1 : 1) * (hours * 60 + minutes);
  const publisherToday = new Date(current.getTime() + offset * 60000).toISOString().slice(0, 10);
  const result = date.toISOString().slice(0, 10);
  // The live latest-releases RSS regenerates its time-of-day on every request.
  // Its stable calendar day matches the catalog's explicit "Catalog date".
  // Keep that publisher day, including at a UTC boundary, never its false time.
  return result <= publisherToday ? result : null;
}

function comparableTitle(value) {
  return value.normalize('NFKC').toLowerCase().replace(/,\s*(?:the|an|a)$/u, '').replace(/^(?:the|an|a)\s+/u, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

function topical(title, description, genres, canonicalUrl) {
  for (const value of [title, genres.join('; '), description]) {
    // Cover the complete bounded description, including overlapping boundaries.
    for (let position = 0; position < value.length; position += 3000) {
      if (newsEditorialExclusion({ title, summary: value.slice(position, position + 4000), source: { url: canonicalUrl } })) return false;
    }
  }
  return true;
}

function apiBooks(api) {
  if (typeof api === 'string') {
    if (Buffer.byteLength(api, 'utf8') > LIBRIVOX_RESERVE_LIMITS.responseBytes) fail('librivox_response_too_large');
    try { api = JSON.parse(api); } catch { fail('librivox_api_invalid'); }
  }
  if (!object(api) || !Array.isArray(api.books)) fail('librivox_api_invalid');
  if (api.books.length > LIBRIVOX_RESERVE_LIMITS.apiRecords) fail('librivox_response_too_large');
  const rows = [], ids = new Map(), urls = new Map(), ambiguous = new Set();
  for (const book of api.books) {
    if (!object(book) || typeof book.id !== 'string' || !/^[1-9][0-9]{0,8}$/u.test(book.id)) continue;
    const canonicalUrl = catalogUrl(book.url_librivox), title = text(book.title, 350), language = text(book.language, 60);
    const catalogRssUrl = officialUrl(book.url_rss, new RegExp(`^/rss/${book.id}/?$`, 'u'));
    if (!canonicalUrl || !catalogRssUrl || !title || !language || !Array.isArray(book.authors) || !book.authors.length
      || book.authors.length > 8 || !Array.isArray(book.genres) || !book.genres.length || book.genres.length > 16) continue;
    const authors = book.authors.map(author => object(author) && text([author.first_name, author.last_name]
      .filter(value => typeof value === 'string' && value.trim()).join(' '), 160));
    const genres = book.genres.map(genre => object(genre) && text(genre.name, 100));
    const description = text(book.description, 12000);
    if (authors.some(author => !author) || genres.some(genre => !genre || !literaryGenres.has(genre.toLowerCase()))
      || !description || authors.join(', ').length > 800 || !topical(title, description, genres, canonicalUrl)) continue;
    const row = { id: book.id, canonicalUrl, title, author: authors.join(', '), language, genres, catalogRssUrl };
    if (ids.has(row.id)) { ambiguous.add(ids.get(row.id).canonicalUrl); ambiguous.add(canonicalUrl); }
    if (urls.has(canonicalUrl)) ambiguous.add(canonicalUrl);
    ids.set(row.id, row); urls.set(canonicalUrl, row); rows.push(row);
  }
  return new Map(rows.filter(row => !ambiguous.has(row.canonicalUrl)).map(row => [row.canonicalUrl, row]));
}

/** Join two official documents; no URL from their contents is ever fetched.
 * Output describes a newly catalogued RECORDING, never a new original book. */
export function parseLibriVoxReleases({ rss, api, ...settings } = {}) {
  const { current, since, limit } = options(settings);
  if (typeof rss !== 'string' || Buffer.byteLength(rss, 'utf8') > LIBRIVOX_RESERVE_LIMITS.responseBytes) fail('librivox_response_too_large');
  if (/<!DOCTYPE|<!ENTITY/iu.test(rss) || !/<\/rss>\s*$/u.test(rss)) fail('librivox_release_feed_invalid');
  const $ = load(rss, { xmlMode: true }), root = $.root().children().filter((_, node) => node.type === 'tag');
  if (root.length !== 1 || root[0].name !== 'rss' || root.children('channel').length !== 1) fail('librivox_release_feed_invalid');
  const entries = root.children('channel').children('item');
  if (entries.length > LIBRIVOX_RESERVE_LIMITS.rssItems) fail('librivox_response_too_large');
  if ($('item').length !== entries.length || (rss.match(/<item(?:\s|>)/gu) || []).length !== (rss.match(/<\/item>/gu) || []).length) fail('librivox_release_feed_invalid');
  const books = apiBooks(api), joined = new Map(), ambiguous = new Set(), firstDay = new Date(since * 1000).toISOString().slice(0, 10);
  for (const node of entries.toArray()) {
    const entry = $(node), field = name => entry.children(name).length === 1 ? entry.children(name).text() : null;
    const canonicalUrl = catalogUrl(field('link')), guid = catalogUrl(field('guid'));
    const publishedAt = catalogDay(field('pubDate'), current), headline = text(field('title'), 800);
    if (!canonicalUrl || guid !== canonicalUrl || !publishedAt || publishedAt < firstDay || !headline) continue;
    const book = books.get(canonicalUrl);
    const by = headline.toLowerCase().lastIndexOf(' by ');
    if (!book || by < 1 || comparableTitle(headline.slice(0, by)) !== comparableTitle(book.title)) continue;
    if (joined.has(canonicalUrl)) {
      if (joined.get(canonicalUrl).publishedAt !== publishedAt) ambiguous.add(canonicalUrl);
      continue;
    }
    joined.set(canonicalUrl, {
      sourceId: 'librivox', canonicalUrl, title: book.title, author: book.author, publishedAt,
      editionKey: `librivox:${book.id}`,
      evidence: { kind: 'new_recording', datePrecision: 'day', dateBasis: 'official_release_rss_catalog_day',
        rssUrl: LIBRIVOX_RELEASES_RSS_URL, apiUrl: LIBRIVOX_AUDIOBOOKS_API_URL,
        catalogId: book.id, catalogRssUrl: book.catalogRssUrl, language: book.language, genres: [...book.genres] },
    });
  }
  return [...joined.values()].filter(row => !ambiguous.has(row.canonicalUrl))
    .sort((left, right) => right.publishedAt.localeCompare(left.publishedAt) || left.canonicalUrl.localeCompare(right.canonicalUrl)).slice(0, limit);
}

async function officialDocument(url, kind, fetchImpl) {
  let response;
  try { response = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(LIBRIVOX_RESERVE_LIMITS.timeoutMs),
    headers: { Accept: kind === 'api' ? 'application/json' : 'application/rss+xml, application/xml' } }); }
  catch { fail('librivox_source_unavailable'); }
  const expectedType = kind === 'api' ? /^application\/json(?:\s*;|$)/iu : /^(?:application\/(?:rss\+xml|xml)|text\/xml)(?:\s*;|$)/iu;
  if (!response || response.url !== url || response.redirected || response.status !== 200 || !response.body
    || !expectedType.test(response.headers.get('content-type') || '')) {
    await response?.body?.cancel().catch(() => {}); fail('librivox_source_invalid');
  }
  if (Number(response.headers.get('content-length')) > LIBRIVOX_RESERVE_LIMITS.responseBytes) {
    await response.body.cancel().catch(() => {}); fail('librivox_response_too_large');
  }
  const reader = response.body.getReader(), chunks = []; let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      bytes += value.byteLength; if (bytes > LIBRIVOX_RESERVE_LIMITS.responseBytes) fail('librivox_response_too_large');
      chunks.push(value);
    }
    if (!bytes) fail('librivox_source_invalid');
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
  } catch (error) {
    await reader.cancel().catch(() => {});
    fail(error.message === 'librivox_response_too_large' ? error.message : 'librivox_source_unavailable');
  } finally { reader.releaseLock(); }
}

/** Exactly two bounded requests to fixed official endpoints, with no retries,
 * pagination, credential access, audio downloads or remote-link following. */
export async function collectLibriVoxReserve({ fetchImpl = fetch, ...settings } = {}) {
  const checked = options(settings), apiUrl = new URL(LIBRIVOX_AUDIOBOOKS_API_URL);
  apiUrl.search = new URLSearchParams({ format: 'json', extended: '1', since: String(checked.since),
    limit: String(LIBRIVOX_RESERVE_LIMITS.apiRecords), sort_order: 'desc',
    fields: '{id,title,description,authors,genres,url_rss,url_librivox,language}' }).toString();
  const [api, rss] = await Promise.all([
    officialDocument(apiUrl.href, 'api', fetchImpl), officialDocument(LIBRIVOX_RELEASES_RSS_URL, 'rss', fetchImpl),
  ]);
  const sourceSha256 = createHash('sha256').update(JSON.stringify([rss,api])).digest('hex');
  return { records:parseLibriVoxReleases({ rss, api, ...checked }),sourceSha256 };
}

export async function fetchLibriVoxReleases(settings) {
  return (await collectLibriVoxReserve(settings)).records;
}
