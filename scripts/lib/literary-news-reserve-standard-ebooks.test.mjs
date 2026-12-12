import { createHash } from 'node:crypto';
import { describe,expect,it,vi } from 'vitest';
import { collectStandardEbooksReserve,parseStandardEbooksReleases,STANDARD_EBOOKS_RELEASES_URL } from './literary-news-reserve-standard-ebooks.mjs';

const current = new Date('2026-12-11T12:00:00Z');
const canonicalUrl = 'https://standardebooks.org/ebooks/sutton-e-griggs/overshadowed';
const publishedAt = '2026-12-10T20:47:44Z';
const updated = '2026-12-10T20:47:45Z';
const feed = entries => `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom"><id>${STANDARD_EBOOKS_RELEASES_URL}</id>
<link rel="self" href="${STANDARD_EBOOKS_RELEASES_URL}"/>${entries}</feed>`;
function entry({id=canonicalUrl,href=id,title='Overshadowed',author='Sutton E. Griggs',published=publishedAt,updatedAt=updated,
  summary='A novel set in Reconstruction Era Virginia.',content='&lt;p&gt;An American novel.&lt;/p&gt;',
  category='Fiction',aux='African Americans--Fiction'} = {}) {
  return `<entry><id>${id}</id><title>${title}</title><author><name>${author}</name></author>
    ${published === null ? '' : `<published>${published}</published>`}<updated>${updatedAt}</updated>
    <summary type="text">${summary}</summary><content type="html">${content}</content>
    <category scheme="https://standardebooks.org/vocab/subjects" term="${category}"/>
    <category scheme="http://purl.org/dc/terms/LCSH" term="${aux}"/>
    <link href="${href}" rel="alternate"/><link href="https://example.net/file.epub" rel="enclosure"/></entry>`;
}
const good = {sourceId:'standard-ebooks',canonicalUrl,title:'Overshadowed',author:'Sutton E. Griggs',publishedAt};
const reply = (body, options = {}) => {
  const {url=STANDARD_EBOOKS_RELEASES_URL,type='application/atom+xml; charset=utf-8',status=200,headers} = options;
  const response = new Response(body,{status,headers:{'content-type':type,...headers}});
  Object.defineProperty(response,'url',{value:url});
  return response;
};

describe('Standard Ebooks official release profile',()=>{
  it('uses the original digital-edition release date rather than an update',()=>{
    expect(parseStandardEbooksReleases(feed(entry()),current)).toEqual([good]);
    expect(parseStandardEbooksReleases(feed(entry({published:'2026-12-01T22:15:35Z'})),current)).toEqual([]);
    expect(parseStandardEbooksReleases(feed(entry({published:null})),current)).toEqual([]);
    expect(parseStandardEbooksReleases(feed(entry({published:'2026-12-11T13:00:00Z',updatedAt:'2026-12-11T13:00:00Z'})),current)).toEqual([]);
    expect(parseStandardEbooksReleases(feed(entry({updatedAt:'2026-12-09T20:47:45Z'})),current)).toEqual([]);
  });
  it.each([
    {href:'https://example.net/ebooks/sutton-e-griggs/overshadowed'},
    {id:'https://standardebooks.org/ebooks/sutton-e-griggs/overshadowed?track=1'},
    {id:'https://standardebooks.org/ebooks/sutton-e-griggs/overshadowed/downloads/book.epub'},
    {category:'Nonfiction'},
    {title:'Modern Ukrainian Writers'},
    {author:'Ukrainian writer'},
    {aux:'Ukraine--Fiction'},
    {content:'&lt;p&gt;Discussion of a Ukrainian author.&lt;/p&gt;'},
  ])('holds unsafe, nonliterary, or excluded metadata (%j)', input=>{
    expect(parseStandardEbooksReleases(feed(entry(input)),current)).toEqual([]);
  });
  it('rejects invalid and unbounded feed envelopes, and holds conflicting edition metadata', () => {
    expect(parseStandardEbooksReleases(feed(entry()+entry()),current)).toEqual([good]);
    expect(parseStandardEbooksReleases(feed(entry()+entry({title:'Different Title'})),current)).toEqual([]);
    expect(() => parseStandardEbooksReleases(feed(entry()).replace('</entry>',''),current)).toThrow('standard_ebooks_feed_invalid');
    expect(() => parseStandardEbooksReleases(feed(entry()).replace('http://www.w3.org/2005/Atom','https://example.net'),current)).toThrow('standard_ebooks_feed_invalid');
    expect(() => parseStandardEbooksReleases(feed(entry()).replace('<?xml version="1.0"?>','<!DOCTYPE feed>'),current)).toThrow('standard_ebooks_feed_invalid');
    expect(() => parseStandardEbooksReleases(feed(entry().repeat(21)),current)).toThrow('standard_ebooks_feed_invalid');
  });
  it('reads one fixed official source, hashes the original bytes, and never fetches enclosure links',async()=>{
    const raw = feed(entry()), fetchImpl=vi.fn(async()=>reply(raw));
    await expect(collectStandardEbooksReserve({current,fetchImpl})).resolves.toEqual({
      records:[good],sourceSha256:createHash('sha256').update(raw).digest('hex'),
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(STANDARD_EBOOKS_RELEASES_URL,expect.objectContaining({redirect:'manual'}));
  });
  it('rejects a redirected, non-XML or oversized response',async()=>{
    for (const options of [{url:'https://example.net/'},{status:302,headers:{location:'https://example.net/'}},{type:'text/html'},{status:503}]) {
      await expect(collectStandardEbooksReserve({current,fetchImpl:async()=>reply(feed(entry()),options)}))
        .rejects.toThrow('standard_ebooks_source_unavailable');
    }
    await expect(collectStandardEbooksReserve({current,fetchImpl:async()=>reply('a'.repeat(129*1024))}))
      .rejects.toThrow('standard_ebooks_feed_too_large');
  });
});
