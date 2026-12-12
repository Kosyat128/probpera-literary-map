import { describe,expect,it } from 'vitest';
import { automaticReservePublishedRecords,mergeAutomaticNewsReserve,validateAutomaticNewsReserve,
  validateAutomaticReservePublishedItem } from './literary-news-automatic-reserve.mjs';
import { publicNewsItem } from './literary-news-publication.mjs';

const now = new Date('2026-12-11T12:00:00Z');
const later = new Date('2026-12-12T12:00:00Z');
const fact = (input={}) => ({sourceId:'standard-ebooks',canonicalUrl:'https://standardebooks.org/ebooks/sutton-e-griggs/overshadowed',
  title:'Overshadowed',author:'Sutton E. Griggs',publishedAt:'2026-12-10T20:47:44Z',...input});
const batch = (records, sourceId='standard-ebooks') => ({sourceId,sourceSha256:'a'.repeat(64),records});

describe('automatically verified new digital editions',()=>{
  it('creates a checked bilingual edition with immutable source dates and canonical identity',async()=>{
    const result = await mergeAutomaticNewsReserve({batches:[batch([fact()])],current:now});
    expect(result).toMatchObject({newRows:1,changed:true});
    const [item] = await automaticReservePublishedRecords(result.payload,now);
    expect(item).toMatchObject({eventDate:'2026-12-10',publishedAt:'2026-12-10T20:47:44Z',
      title:{ru:'Standard Ebooks выпустил электронное издание «Overshadowed»',
        en:'Standard Ebooks released a digital edition of Overshadowed'},
      summary:{en:"The work is by Sutton E. Griggs. The edition is available on the project's website."},
      category:'releases',kind:'news',verification:'confirmed'});
    const publicItem = publicNewsItem(item);
    await expect(validateAutomaticReservePublishedItem(publicItem,now)).resolves.toEqual(publicItem);
    await expect(validateAutomaticReservePublishedItem({...publicItem,summary:{...publicItem.summary,ru:'Неверная аннотация'}},now)).rejects.toThrow();
    const next = await mergeAutomaticNewsReserve({previous:result.payload,batches:[batch([fact({title:'Different title'})])],current:later});
    expect(next).toEqual({payload:result.payload,newRows:0,changed:false});
  });
  it('holds unsafe sources, false dates, excluded topics, and conflicting new metadata',async()=>{
    const otherUrl='https://standardebooks.org/ebooks/example/new-book';
    const records=[fact({canonicalUrl:'https://example.com/ebooks/foo/bar'}),
      fact({canonicalUrl:'https://standardebooks.org/ebooks/user/book?slot=1'}),
      fact({canonicalUrl:'https://standardebooks.org/ebooks/user/another',title:'Contemporary Ukrainian Writers'}),
      fact({canonicalUrl:'https://standardebooks.org/ebooks/user/another',publishedAt:'2026-12-12'}),
      fact({canonicalUrl:'https://standardebooks.org/ebooks/user/another',publishedAt:'2026-12-03'}),
      fact({canonicalUrl:otherUrl,title:'First book'}),fact({canonicalUrl:otherUrl,title:'Second book'})];
    const result=await mergeAutomaticNewsReserve({batches:[batch(records)],current:now});
    expect(result.payload.rows).toEqual([]);
  });
  it('rejects invalid proof without rewriting the previous profile',async()=>{
    const {payload}=await mergeAutomaticNewsReserve({batches:[batch([fact()])],current:now});
    const invalid=structuredClone(payload);
    invalid.rows[0].facts.title='Forged';
    await expect(validateAutomaticNewsReserve(invalid,now)).rejects.toThrow();
    await expect(mergeAutomaticNewsReserve({previous:invalid,batches:[],current:later})).rejects.toThrow();
  });
  it('bounds one source per day and supplies multiple independent sources',async()=>{
    const sourceFacts=Array.from({length:8},(_,index)=>fact({canonicalUrl:`https://standardebooks.org/ebooks/example/story-${index}`}));
    const audio=fact({sourceId:'librivox',canonicalUrl:'https://librivox.org/poems-by-example/',title:'Poems',author:'Example Poet'});
    const result=await mergeAutomaticNewsReserve({batches:[batch(sourceFacts),batch([audio],'librivox')],current:now});
    expect(result.newRows).toBe(5);
    const publicRows=await automaticReservePublishedRecords(result.payload,now);
    expect(publicRows.find(item=>item.source.name==='LibriVox').title.ru).toBe('На LibriVox появилась аудиокнига «Poems»');
    const pruned=await mergeAutomaticNewsReserve({previous:result.payload,batches:[],current:new Date('2027-01-15T12:00:00Z')});
    expect(pruned).toMatchObject({newRows:0,changed:true,payload:{rows:[]}});
  });
});
