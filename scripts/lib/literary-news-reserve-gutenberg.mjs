import { createHash } from 'node:crypto';
import { load } from 'cheerio/slim';
import { newsEditorialExclusion } from './literary-news-editorial-scope.mjs';
import { validDate } from './literary-news-reviewed.mjs';

const origin = 'https://www.gutenberg.org';
export const GUTENBERG_LATEST_RSS_URL = `${origin}/cache/epub/feeds/today.rss`;
export const GUTENBERG_LATEST_OPDS_URL = `${origin}/ebooks/search.opds/?sort_order=release_date`;
const maximumDocumentBytes = 256 * 1024;
const maximumCandidates = 8;
const freshMs = 7 * 86_400_000;
const idPattern = /^[1-9]\d{0,7}$/u;
const genres = /(?:^|\s|--)(?:fiction|poetry|drama|fables|fairy tales|short stories|love stories|novels|plays|folk tales)$/iu;
const outOfScope = /\b(?:political science|party politics|political propaganda|military history|foreign relations|government and politics|propaganda)\b/iu;
const recognizedRoot = Object.freeze({rss:'rss',opds:'feed',rdf:'rdf:RDF'});
const mime = Object.freeze({rss:/^application\/(?:rss\+xml|xml)(?:\s*;|$)/iu,
  opds:/^application\/(?:atom\+xml|xml)(?:\s*;|$)/iu,rdf:/^application\/(?:rdf\+xml|xml)(?:\s*;|$)/iu});
const digest = value => createHash('sha256').update(value).digest('hex');

function document(xml, kind) {
  const expected = recognizedRoot[kind];
  if (typeof xml !== 'string' || Buffer.byteLength(xml,'utf8') > maximumDocumentBytes
    || /<!DOCTYPE|<!ENTITY/iu.test(xml) || !xml.trimEnd().endsWith(`</${expected}>`))
    throw Error('gutenberg_xml_invalid');
  const $ = load(xml,{xmlMode:true});
  const roots = $.root().children().toArray();
  if (roots.length !== 1 || roots[0].name !== expected) throw Error('gutenberg_xml_invalid');
  return {$,root:$(roots[0])};
}

function compact(value, maximum) {
  const text = value.normalize('NFC').replace(/\s+/gu,' ').trim();
  return text && text.length <= maximum && !/[<>\p{Cc}\p{Cf}]/u.test(text) ? text : null;
}

function field(root, selector, maximum) {
  const nodes = root.children(selector);
  return nodes.length === 1 && !nodes.children().length ? compact(nodes.text(),maximum) : null;
}

function displayAuthor(value) {
  const parts = value?.split(', ');
  return parts?.length === 2 && parts.every(Boolean) ? `${parts[1]} ${parts[0]}` : value;
}

function ebookId(input, suffix) {
  if (typeof input !== 'string' || input.length > 130) return null;
  for (const prefix of [`${origin}/ebooks/`,'http://www.gutenberg.org/ebooks/','/ebooks/']) {
    if (!input.startsWith(prefix) || !input.endsWith(suffix)) continue;
    const raw = input.slice(prefix.length,suffix ? -suffix.length : undefined);
    if (idPattern.test(raw)) return raw;
  }
  return null;
}

/** Both official catalogs are discovery only. Their regenerated dates are not edition dates. */
export function parseGutenbergDiscovery(xml, kind) {
  if (kind !== 'rss' && kind !== 'opds') throw Error('gutenberg_format_invalid');
  const {$,root} = document(xml,kind);
  if (kind === 'opds' && root.attr('xmlns') !== 'http://www.w3.org/2005/Atom') throw Error('gutenberg_xml_invalid');
  const channel = root.children('channel');
  if (kind === 'rss' && channel.length !== 1) throw Error('gutenberg_xml_invalid');
  const entries = kind === 'rss' ? channel.children('item') : root.children('entry');
  if (entries.length > 80) throw Error('gutenberg_xml_invalid');
  const ids = entries.toArray().map(node => {
    const entry = $(node);
    if (kind === 'rss') return ebookId(field(entry,'link',130),'');
    const id = ebookId(field(entry,'id',130),'.opds');
    const links = entry.children('link').toArray().filter(link=>$(link).attr('rel') === 'subsection');
    return links.length === 1 && id === ebookId($(links[0]).attr('href'),'.opds') ? id : null;
  });
  return [...new Set(ids.filter(Boolean))];
}

function literatureLabels($, book) {
  return book.children('dcterms\\:subject, pgterms\\:bookshelf').toArray().flatMap(node => {
    const description = $(node).children('rdf\\:Description');
    if (description.length !== 1) return [];
    const member = description.children('dcam\\:memberOf').attr('rdf:resource');
    if (member !== 'http://purl.org/dc/terms/LCSH' && member !== '2009/pgterms/Bookshelf') return [];
    const label = field(description,'rdf\\:value',260);
    return label ? [label] : [];
  });
}

/** Gutenberg identifies the electronic release date separately from print dates and updates. */
export function parseGutenbergRecord(xml, id, current = new Date()) {
  if (typeof id !== 'string' || !idPattern.test(id) || !(current instanceof Date) || !Number.isFinite(current.getTime()))
    throw Error('gutenberg_options_invalid');
  const {$,root} = document(xml,'rdf');
  if (root.attr('xmlns:dcterms') !== 'http://purl.org/dc/terms/'
    || root.attr('xmlns:pgterms') !== 'http://www.gutenberg.org/2009/pgterms/'
    || root.attr('xmlns:rdf') !== 'http://www.w3.org/1999/02/22-rdf-syntax-ns#')
    throw Error('gutenberg_xml_invalid');
  const book = root.children('pgterms\\:ebook');
  if (book.length !== 1 || book.attr('rdf:about') !== `ebooks/${id}`
    || field(book,'dcterms\\:publisher',80) !== 'Project Gutenberg') return null;
  const publishedAt = field(book,'dcterms\\:issued',10);
  if (!validDate(publishedAt)) return null;
  const age = current.getTime() - Date.parse(`${publishedAt}T00:00:00+03:00`);
  if (age < 0 || age > freshMs) return null;

  const title = field(book,'dcterms\\:title',175);
  const creators = book.children('dcterms\\:creator').toArray();
  const author = creators.length === 1
    ? displayAuthor(field($(creators[0]).children('pgterms\\:agent'),'pgterms\\:name',140)) : null;
  const language = field(book.children('dcterms\\:language').children('rdf\\:Description'),'rdf\\:value',12);
  const type = field(book.children('dcterms\\:type').children('rdf\\:Description'),'rdf\\:value',30);
  const labels = literatureLabels($,book);
  if (!title || !author || !language || language === 'uk' || !/^[a-z]{2,3}$/u.test(language)
    || type !== 'Text' || labels.length > 50 || !labels.some(label=>genres.test(label))
    || labels.some(label=>outOfScope.test(label))) return null;
  const canonicalUrl = `${origin}/ebooks/${id}`;
  const topical = [author,...labels,...book.children('dcterms\\:description, pgterms\\:marc520')
    .toArray().map(node=>$(node).text())];
  for (const text of topical) {
    if (text.length > 12000) return null;
    for (let start=0; start < text.length; start+=3000)
      if (newsEditorialExclusion({title,summary:text.slice(start,start+4000),source:{url:canonicalUrl}})) return null;
  }
  return {sourceId:'gutenberg',canonicalUrl,title,author,publishedAt};
}

async function fetchXml(url,kind,fetchImpl) {
  const response = await fetchImpl(url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(12000),
    headers:{Accept:'application/atom+xml, application/rss+xml, application/rdf+xml, application/xml'}});
  if (response.status !== 200 || response.redirected || response.url !== url || !response.body
    || !mime[kind].test(response.headers.get('content-type') || '')
    || Number(response.headers.get('content-length')) > maximumDocumentBytes) {
    await response.body?.cancel().catch(()=>{});
    throw Error('gutenberg_source_invalid');
  }
  const reader = response.body.getReader(), chunks=[];
  let total=0;
  try {
    for (;;) {
      const {value,done}=await reader.read();
      if (done) break;
      total+=value.byteLength;
      if (total > maximumDocumentBytes) throw Error('gutenberg_source_too_large');
      chunks.push(value);
    }
    const bytes=Buffer.concat(chunks,total);
    return {xml:new TextDecoder('utf-8',{fatal:true}).decode(bytes),sha256:digest(bytes)};
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
}

/** Uses only official machine interfaces. The RSS remains usable after XML OPDS is retired. */
export async function collectGutenbergReserve({current=new Date(),fetchImpl=fetch}={}) {
  if (!(current instanceof Date) || !Number.isFinite(current.getTime())) throw Error('gutenberg_options_invalid');
  const discovery = await Promise.allSettled([[GUTENBERG_LATEST_RSS_URL,'rss'],[GUTENBERG_LATEST_OPDS_URL,'opds']]
    .map(async ([url,kind])=>{
      const {xml,sha256}=await fetchXml(url,kind,fetchImpl);
      return {kind,ids:parseGutenbergDiscovery(xml,kind),sha256};
    }));
  const available=discovery.flatMap(result=>result.status==='fulfilled'?[result.value]:[]);
  if (!available.length) throw Error('gutenberg_discovery_unavailable');
  const latest = available.find(row=>row.kind==='opds')?.ids || [];
  const updates = available.find(row=>row.kind==='rss')?.ids || [];
  // RSS also lists updates to old books. Leave room for genuinely new OPDS
  // entries without losing the RSS path while OPDS is unavailable.
  const ids=[...new Set([...latest.slice(0,6),...updates.slice(0,2),...latest,...updates])].slice(0,maximumCandidates);
  const records=[], evidence=available.map(row=>row.sha256);
  let checked=0;
  for (let start=0; start<ids.length; start+=4) {
    const group=await Promise.allSettled(ids.slice(start,start+4).map(async id=>{
      const {xml,sha256}=await fetchXml(`${origin}/cache/epub/${id}/pg${id}.rdf`,'rdf',fetchImpl);
      return {record:parseGutenbergRecord(xml,id,current),sha256};
    }));
    for (const result of group) {
      if (result.status!=='fulfilled') continue;
      checked++;
      evidence.push(result.value.sha256);
      if (result.value.record) records.push(result.value.record);
    }
  }
  if (ids.length && !checked) throw Error('gutenberg_records_unavailable');
  return {records,sourceSha256:digest(JSON.stringify(evidence))};
}
