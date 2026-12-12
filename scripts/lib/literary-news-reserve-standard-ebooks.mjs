import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { load } from 'cheerio/slim';
import { validTimestamp } from './literary-news-reviewed.mjs';
import { newsEditorialExclusion } from './literary-news-editorial-scope.mjs';

export const STANDARD_EBOOKS_RELEASES_URL = 'https://standardebooks.org/feeds/atom/new-releases';
const SUBJECTS = 'https://standardebooks.org/vocab/subjects';
const LITERARY_SUBJECTS = new Set([
  'Adventure', 'Children’s', "Children's", 'Comedy', 'Drama', 'Fantasy', 'Fiction', 'Historical Fiction',
  'Horror', 'Mystery', 'Poetry', 'Romance', 'Science Fiction', 'Shorts', 'Tragedy',
]);
const MAX_FEED_BYTES = 128 * 1024;
const MAX_ENTRIES = 20;
const FRESH_MS = 7 * 86400000;
const fail = code => { throw Error(code); };

function displayText(input, limit) {
  const text = input.normalize('NFC').replace(/\s+/gu, ' ').trim();
  return text.length <= limit && /\p{L}/u.test(text) && !/[<>\p{Cf}\p{Cc}]/u.test(text) ? text : null;
}

function releaseUrl(input) {
  if (typeof input !== 'string' || input.length > 220) return null;
  try {
    const url = new URL(input);
    if (url.href === input && url.origin === 'https://standardebooks.org' && !url.search && !url.hash
      && !url.username && !url.password && /^\/ebooks\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?$/u.test(url.pathname)) {
      return url.href;
    }
  } catch { /* Unsupported origin or invalid path. */ }
  return null;
}

/** Match only official Atom edition releases. Edits do not advance release dates. */
export function parseStandardEbooksReleases(xml, current = new Date()) {
  if (typeof xml !== 'string' || Buffer.byteLength(xml) > MAX_FEED_BYTES || !Number.isFinite(current.getTime())
    || /<!DOCTYPE|<!ENTITY/iu.test(xml) || !/<\/feed>\s*$/u.test(xml)) fail('standard_ebooks_feed_invalid');
  const $ = load(xml, { xmlMode: true });
  const roots = $.root().children().filter((_, node) => node.type === 'tag');
  const feed = roots.first();
  const entries = feed.children('entry');
  if (roots.length !== 1 || feed[0].name !== 'feed' || feed.attr('xmlns') !== 'http://www.w3.org/2005/Atom'
    || feed.children('id').length !== 1 || feed.children('id').text() !== STANDARD_EBOOKS_RELEASES_URL
    || feed.children('link[rel="self"]').length !== 1 || feed.children('link[rel="self"]').attr('href') !== STANDARD_EBOOKS_RELEASES_URL
    || entries.length > MAX_ENTRIES || $('entry').length !== entries.length
    || (xml.match(/<entry(?:\s|>)/gu) || []).length !== (xml.match(/<\/entry>/gu) || []).length) {
    fail('standard_ebooks_feed_invalid');
  }
  const available = new Map(), conflicts = new Set();
  for (const node of entries.toArray()) {
    const entry = $(node);
    const direct = (name, selection = entry) => {
      const field = selection.children(name);
      return field.length === 1 && field.children().length === 0 ? field.text() : '';
    };
    const links = entry.children('link[rel="alternate"]');
    const canonicalUrl = releaseUrl(direct('id'));
    const publishedAt = direct('published'), updated = direct('updated');
    const publishedTime = Date.parse(publishedAt);
    if (!canonicalUrl || links.length !== 1 || links.attr('href') !== canonicalUrl
      || !validTimestamp(publishedAt) || !validTimestamp(updated) || Date.parse(updated) < publishedTime
      || publishedTime > current.getTime() || current.getTime() - publishedTime > FRESH_MS) continue;

    const title = displayText(direct('title'), 190), authors = entry.children('author');
    const names = authors.toArray().map(node => displayText(direct('name', $(node)), 140));
    const author = names.every(Boolean) && names.join(', ');
    const summary = direct('summary'), wireContent = direct('content');
    const categories = entry.children('category').toArray();
    const topics = categories.map(node => $(node).attr('term') || '');
    const subjects = categories.filter(node => $(node).attr('scheme') === SUBJECTS).map(node => $(node).attr('term'));
    if (!title || !author || author.length > 140 || authors.length > 4 || !summary || summary.length > 4000
      || !wireContent || wireContent.length > 12000 || topics.length > 32 || topics.some(term => !term || term.length > 256)
      || !subjects.length || subjects.some(term => !LITERARY_SUBJECTS.has(term))) continue;
    // Atom publishes its longer description as escaped HTML. Parse that text
    // locally for scope decisions without requesting or projecting any markup.
    const description = load(wireContent).root().text();
    const texts = [author, summary, ...topics];
    for (let offset = 0; offset < description.length; offset += 3000) texts.push(description.slice(offset, offset + 4000));
    if (texts.some(summary => newsEditorialExclusion({title,summary,source:{url:canonicalUrl}}))) continue;

    const record = {sourceId:'standard-ebooks',canonicalUrl,title,author,publishedAt};
    const existing = available.get(canonicalUrl);
    if (existing && JSON.stringify(existing) !== JSON.stringify(record)) conflicts.add(canonicalUrl);
    else available.set(canonicalUrl, record);
  }
  return [...available.values()].filter(row => !conflicts.has(row.canonicalUrl))
    .sort((left,right) => Date.parse(right.publishedAt)-Date.parse(left.publishedAt) || left.canonicalUrl.localeCompare(right.canonicalUrl));
}

export async function collectStandardEbooksReserve({current = new Date(), fetchImpl = fetch} = {}) {
  const response = await fetchImpl(STANDARD_EBOOKS_RELEASES_URL, {
    redirect:'manual', signal:AbortSignal.timeout(15000), headers:{Accept:'application/atom+xml, application/xml'},
  });
  if (response.status !== 200 || response.redirected || response.url !== STANDARD_EBOOKS_RELEASES_URL || !response.body
    || !/^(?:application\/(?:atom\+xml|xml)|text\/xml)(?:\s*;|$)/iu.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel().catch(() => {});
    fail('standard_ebooks_source_unavailable');
  }
  const reader = response.body.getReader(), chunks = [], hash = createHash('sha256');
  let total = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FEED_BYTES) fail('standard_ebooks_feed_too_large');
      hash.update(value);
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const xml = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,total));
  return { records:parseStandardEbooksReleases(xml,current), sourceSha256:hash.digest('hex') };
}
