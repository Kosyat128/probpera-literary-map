import {describe,expect,it,vi} from 'vitest';
import {collectGutenbergReserve, GUTENBERG_LATEST_OPDS_URL, GUTENBERG_LATEST_RSS_URL,
  parseGutenbergDiscovery,parseGutenbergRecord} from './literary-news-reserve-gutenberg.mjs';

const now = new Date('2026-12-12T09:00:00Z');
const origin = 'https://www.gutenberg.org';
const record = ({id='12345',date='2026-12-11',title='An Unexpected Journey',author='Example, Jane',
  label='Friendship -- Fiction',description='A short novel about old friends.',language='en',type='Text'}={}) =>
  `<?xml version="1.0" encoding="utf-8"?>
<rdf:RDF xmlns:dcterms="http://purl.org/dc/terms/" xmlns:pgterms="http://www.gutenberg.org/2009/pgterms/"
 xmlns:dcam="http://purl.org/dc/dcam/" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
 <pgterms:ebook rdf:about="ebooks/${id}">
  <dcterms:publisher>Project Gutenberg</dcterms:publisher>
  <dcterms:issued rdf:datatype="http://www.w3.org/2001/XMLSchema#date">${date}</dcterms:issued>
  <dcterms:modified>2026-12-12</dcterms:modified>
  <dcterms:creator><pgterms:agent><pgterms:name>${author}</pgterms:name></pgterms:agent></dcterms:creator>
  <dcterms:title>${title}</dcterms:title>
  <pgterms:marc260>1951</pgterms:marc260>
  <dcterms:description>${description}</dcterms:description>
  <dcterms:subject><rdf:Description><dcam:memberOf rdf:resource="http://purl.org/dc/terms/LCSH"/>
   <rdf:value>${label}</rdf:value></rdf:Description></dcterms:subject>
  <dcterms:language><rdf:Description><rdf:value>${language}</rdf:value></rdf:Description></dcterms:language>
  <dcterms:type><rdf:Description><rdf:value>${type}</rdf:value></rdf:Description></dcterms:type>
 </pgterms:ebook>
</rdf:RDF>`;
const rss = (links=[]) => `<?xml version="1.0"?><rss version="0.91"><channel><title>Recent updates</title>${links
  .map(link=>`<item><link>${link}</link><pubDate>Sat, 12 Dec 2026 10:00:00 +0000</pubDate></item>`).join('')}</channel></rss>`;
const opds=(entries=[])=>`<feed xmlns="http://www.w3.org/2005/Atom">${entries.map(([id,link])=>
  `<entry><id>${id}</id><updated>2026-12-12T09:00:00Z</updated><link rel="subsection" href="${link}"/></entry>`).join('')}</feed>`;

function response(url,body,type) {
  const result = new Response(body,{status:200,headers:{'content-type':type}});
  Object.defineProperty(result,'url',{value:url});
  return result;
}

describe('Project Gutenberg reserve',()=>{
  it('uses the edition identifier, verified literary metadata, and the original digital issue day',()=>{
    expect(parseGutenbergRecord(record(),'12345',now)).toEqual({sourceId:'gutenberg',
      canonicalUrl:`${origin}/ebooks/12345`, title:'An Unexpected Journey', author:'Jane Example',publishedAt:'2026-12-11'});
  });
  it.each([{id:'54321'},{date:'2026-12-03'},{date:'2026-12-13'},{date:'2026-02-31'},{date:''},
    {label:'Bird observation'},{label:'Political propaganda -- Fiction'},{type:'Sound'},{language:'uk'},
    {title:'Modern Ukrainian writers'},{description:'The book describes contemporary elections in Ukraine.'}])
  ('withholds unsupported books or editions: %j',options=>{
    expect(parseGutenbergRecord(record(options),'12345',now)).toBeNull();
  });
  it('accepts only canonical catalog identifiers and never fetches discovered paths',()=>{
    const metadata = opds([
      [`${origin}/ebooks/12345.opds`,'/ebooks/12345.opds'],
      [`${origin}/ebooks/54321.opds`,'https://evil.example/ebooks/54321.opds'],
      ['https://evil.example/ebooks/54321.opds','/ebooks/54321.opds'],
      [`${origin}/ebooks/90123.opds`,'/ebooks/12345.opds'],
    ]);
    expect(parseGutenbergDiscovery(metadata,'opds')).toEqual(['12345']);
    expect(parseGutenbergDiscovery(rss([`${origin}/ebooks/12345`,`${origin}/ebooks/12345`,
      'http://www.gutenberg.org/ebooks/54321','https://evil.example/ebooks/12345']),'rss')).toEqual(['12345','54321']);
  });
  it('rejects entity declarations and structural errors',()=>{
    expect(()=>parseGutenbergRecord('<!DOCTYPE foo>'+record(),'12345',now)).toThrow('gutenberg_xml_invalid');
    expect(()=>parseGutenbergDiscovery('<feed/>','opds')).toThrow('gutenberg_xml_invalid');
    expect(()=>parseGutenbergRecord(record(),'12/34',now)).toThrow('gutenberg_options_invalid');
  });
  it('keeps using the current RSS and per-item RDF when XML OPDS is unavailable',async()=>{
    const rdf = `${origin}/cache/epub/12345/pg12345.rdf`;
    const fetchImpl = vi.fn(async url=>{
      if (url === GUTENBERG_LATEST_RSS_URL) return response(url,rss([`${origin}/ebooks/12345`]),'application/rss+xml');
      if (url === rdf) return response(url,record(),'application/rdf+xml');
      throw Error('unavailable');
    });
    const result = await collectGutenbergReserve({current:now,fetchImpl});
    expect(result.records).toHaveLength(1);
    expect(result.sourceSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(fetchImpl.mock.calls.map(([url])=>url)).toEqual([GUTENBERG_LATEST_RSS_URL,GUTENBERG_LATEST_OPDS_URL,rdf]);
    expect(fetchImpl.mock.calls.every(([,options])=>options.redirect==='manual')).toBe(true);
  });
  it('rejects a redirect without requesting its location',async()=>{
    const fetchImpl = vi.fn(async url=>{
      const result = new Response(null,{status:302,headers:{location:'https://elsewhere.example/'}});
      Object.defineProperty(result,'url',{value:url});
      return result;
    });
    await expect(collectGutenbergReserve({current:now,fetchImpl})).rejects.toThrow('gutenberg_discovery_unavailable');
    expect(fetchImpl.mock.calls.map(([url])=>url)).toEqual([GUTENBERG_LATEST_RSS_URL,GUTENBERG_LATEST_OPDS_URL]);
  });
  it('fails safely on complete source failure and accepts an empty official listing',async()=>{
    const fetchImpl = vi.fn(async url=>response('https://elsewhere.example/',rss(),'application/rss+xml'));
    await expect(collectGutenbergReserve({current:now,fetchImpl})).rejects.toThrow('gutenberg_discovery_unavailable');
    fetchImpl.mockImplementation(async url=>response(url,
      url===GUTENBERG_LATEST_RSS_URL?rss():opds(),url===GUTENBERG_LATEST_RSS_URL?'application/rss+xml':'application/atom+xml'));
    await expect(collectGutenbergReserve({current:now,fetchImpl})).resolves.toMatchObject({records:[]});
  });
  it('reserves catalog reads for newly indexed editions during a burst of RSS updates',async()=>{
    const updated = Array.from({length:10},(_,i)=>`${origin}/ebooks/${10000+i}`);
    const recent = Array.from({length:10},(_,i)=>[
      `${origin}/ebooks/${20000+i}.opds`,`/ebooks/${20000+i}.opds`,
    ]);
    const fetchImpl = vi.fn(async url=>{
      if (url === GUTENBERG_LATEST_RSS_URL) return response(url,rss(updated),'application/rss+xml');
      if (url === GUTENBERG_LATEST_OPDS_URL) return response(url,opds(recent),'application/atom+xml');
      const id=url.match(/pg(\d+)\.rdf$/u)[1];
      return response(url,record({id,date:id[0] === '2' ? '2026-12-11' : '2026-01-01'}),'application/rdf+xml');
    });
    const result = await collectGutenbergReserve({current:now,fetchImpl});
    expect(result.records).toHaveLength(6);
    expect(fetchImpl).toHaveBeenCalledTimes(10);
  });
});
