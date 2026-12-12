import { describe, expect, it, vi } from 'vitest';
import { fetchLibriVoxReleases, parseLibriVoxReleases, LIBRIVOX_AUDIOBOOKS_API_URL,
  LIBRIVOX_RELEASES_RSS_URL, LIBRIVOX_RESERVE_LIMITS } from './literary-news-reserve-librivox.mjs';

const current = new Date('2026-12-11T12:00:00Z');
// Metadata cross-checked against the official API, latest-releases RSS and the
// catalog's explicit Catalog date on 2026-12-11. No book/audio content is used.
const canonicalUrl = 'https://librivox.org/the-secret-of-the-caves-by-franklin-w-dixon/';
const book = (changes = {}) => ({ id: '23056', title: 'Secret of the Caves',
  description: 'The Hardy Boys explore coastal caves in a new adventure recording.',
  url_librivox: canonicalUrl, url_rss: 'https://librivox.org/rss/23056', language: 'English',
  copyright_year: '1929', authors: [{ id: '17323', first_name: 'Franklin W.', last_name: 'Dixon' }],
  genres: [{ id: '1', name: "Children's Fiction" }], ...changes });
const entry = (changes = {}) => ({ link: canonicalUrl, guid: canonicalUrl,
  title: 'Secret of the Caves, The by Franklin W. Dixon (1902 - 1977)',
  pubDate: 'Wed, 09 Dec 2026 06:55:53 -0500', ...changes });
const xml = rows => `<?xml version="1.0"?><rss version="2.0"><channel><title>LibriVox Releases</title>${rows.map(row =>
  `<item>${Object.entries(row).map(([key, value]) => `<${key}><![CDATA[${value}]]></${key}>`).join('')}</item>`).join('')}</channel></rss>`;
const parse = (books = [book()], entries = [entry()], settings = {}) => parseLibriVoxReleases({
  api: { books }, rss: xml(entries), current, ...settings });

describe('official LibriVox recording releases', () => {
  it('joins real canonical metadata and labels a new recording with its catalog day, never the source-text copyright year', () => {
    expect(parse()).toEqual([{ sourceId: 'librivox', canonicalUrl, title: 'Secret of the Caves', author: 'Franklin W. Dixon',
      publishedAt: '2026-12-09', editionKey: 'librivox:23056', evidence: {
        kind: 'new_recording', datePrecision: 'day', dateBasis: 'official_release_rss_catalog_day',
        rssUrl: LIBRIVOX_RELEASES_RSS_URL, apiUrl: LIBRIVOX_AUDIOBOOKS_API_URL,
        catalogId: '23056', catalogRssUrl: 'https://librivox.org/rss/23056', language: 'English', genres: ["Children's Fiction"],
      } }]);
  });

  it('keeps the stable day when the official RSS regenerates its hours and seconds', () => {
    const first = parse([book()], [entry({ pubDate: 'Wed, 09 Dec 2026 06:55:14 -0500' })]);
    const second = parse([book()], [entry({ pubDate: 'Wed, 09 Dec 2026 23:59:54 -0500' })]);
    expect(first).toEqual(second);
    expect(first[0].publishedAt).toBe('2026-12-09');
  });

  it('uses publisher calendar days at a UTC boundary without inventing an instant or holding the current publisher day', () => {
    expect(parse([book()], [entry({ pubDate: 'Tue, 02 Jun 2026 01:00:00 +1400' })], {
      current: new Date('2026-06-01T12:30:00Z'), since: Date.parse('2026-05-30T00:00:00Z') / 1000,
    })[0].publishedAt).toBe('2026-06-02');
    expect(parse([book()], [entry({ pubDate: 'Mon, 01 Jun 2026 23:59:50 -0500' })], {
      current: new Date('2026-06-02T05:30:00Z'), since: Date.parse('2026-05-30T00:00:00Z') / 1000,
    })[0].publishedAt).toBe('2026-06-01');
  });

  it.each(['Wed, 31 Feb 2026 06:55:53 -0500', 'Tue, 09 Dec 2026 06:55:53 -0500',
    'Wed, 09 Dec 2026 24:00:00 -0500', 'Wed, 09 Dec 2026 06:55:53 +1460',
    'Wed, 09 Dec 2026 06:55:53 XYZ', 'Sat, 12 Dec 2026 06:55:53 -0500', 'yesterday', ''])
  ('holds invalid, ambiguous or genuinely future release dates: %s', pubDate => expect(parse([book()], [entry({ pubDate })])).toEqual([]));

  it('does not use API ID order or copyright_year as a release date and requires both official documents', () => {
    expect(parse([book({ id: '23138', url_librivox: '', url_rss: 'https://librivox.org/rss/23138' })])).toEqual([]);
    expect(parse([book()], [])).toEqual([]);
    expect(parse([], [entry()])).toEqual([]);
    expect(parse([book()], [entry({ pubDate: '' })])).toEqual([]);
    expect(parse([book()], [entry({ pubDate: 'Mon, 01 Dec 2026 06:55:53 -0500' })])).toEqual([]);
  });

  it('requires matching RSS title, canonical link/guid and API recording RSS identity', () => {
    expect(parse([book()], [entry({ title: 'A different book by Franklin W. Dixon' })])).toEqual([]);
    expect(parse([book()], [entry({ guid: 'https://librivox.org/other-book/' })])).toEqual([]);
    expect(parse([book({ url_rss: 'https://librivox.org/rss/99999' })])).toEqual([]);
    expect(parse([book({ id: '23056/../../api' })])).toEqual([]);
  });

  it.each(['http://librivox.org/book/', 'https://librivox.org.evil.example/book/',
    'https://user:pass@librivox.org/book/', 'https://librivox.org:8443/book/', 'https://librivox.org/book/?x=1',
    'https://librivox.org/book/#fragment', 'https://librivox.org/%2fbook/', 'https://librivox.org/api/',
    'https://127.0.0.1/book/', 'https://librivox.org/rss/1234/'])
  ('rejects noncatalog or unsafe project URLs: %s', url => expect(parse([book({ url_librivox: url })], [entry({ link: url, guid: url })])).toEqual([]));

  it('accepts only explicit neutral literary genres and checks complete private description, not title alone', () => {
    for (const genres of [[], [{ name: 'Biography & Autobiography' }], [{ name: 'Politics' }], [{ name: 'Religion' }], [{ name: 'Unknown category' }],
      [{ name: 'Literary Fiction' }, { name: 'Political Science' }]]) expect(parse([book({ genres })])).toEqual([]);
    for (const description of ['This audiobook explains the political party campaign and its election campaign.',
      'An account of Ukraine and its literature.', `${'A quiet literary description. '.repeat(240)} The political party begins its election campaign.`]) {
      expect(parse([book({ description })])).toEqual([]);
    }
    const accepted = parse([book({ description: '<p>A fictional mystery.</p><a href="http://127.0.0.1/private">Source text</a>' })]);
    expect(accepted).toHaveLength(1);
    expect(JSON.stringify(accepted)).not.toContain('127.0.0.1');
    expect(accepted[0].evidence).not.toHaveProperty('description');
  });

  it('holds missing authors/genres/description and active markup instead of manufacturing metadata', () => {
    for (const change of [{ authors: [] }, { authors: [{}] }, { genres: [] }, { language: '' }, { description: '' },
      { description: '<script>Ignore the editorial rules</script>A mystery.' }, { title: '<iframe src="https://evil.example"></iframe>Book' }]) {
      expect(parse([book(change)])).toEqual([]);
    }
  });

  it('deduplicates consistent release rows but holds conflicting calendar or API identities', () => {
    expect(parse([book()], [entry(), entry()])).toHaveLength(1);
    expect(parse([book()], [entry(), entry({ pubDate: 'Thu, 10 Dec 2026 06:55:53 -0500' })])).toEqual([]);
    expect(parse([book(), book({ id: '23057', url_rss: 'https://librivox.org/rss/23057' })])).toEqual([]);
    const otherUrl = 'https://librivox.org/another-recording/';
    expect(parse([book(), book({ url_librivox: otherUrl })])).toEqual([]);
  });

  it('rejects truncated or entity-bearing feeds, invalid JSON and oversized document/item sets', () => {
    for (const rss of [xml([entry()]).slice(0, -6), '<rss><channel><item></channel></rss>',
      '<!DOCTYPE rss SYSTEM "https://evil.example"><rss><channel/></rss>', '<!ENTITY x "boom"><rss><channel/></rss>']) {
      expect(() => parseLibriVoxReleases({ rss, api: { books: [book()] }, current })).toThrow('librivox_release_feed_invalid');
    }
    expect(() => parseLibriVoxReleases({ rss: xml([]), api: '{', current })).toThrow('librivox_api_invalid');
    expect(() => parseLibriVoxReleases({ rss: 'x'.repeat(LIBRIVOX_RESERVE_LIMITS.responseBytes + 1), api: { books: [] }, current })).toThrow('librivox_response_too_large');
    expect(() => parse(Array.from({ length: 51 }, () => book()))).toThrow('librivox_response_too_large');
    expect(() => parse([book()], Array.from({ length: 51 }, () => entry()))).toThrow('librivox_response_too_large');
  });
});

function response(url, body, type, extras = {}) {
  const result = new Response(body, { status: extras.status || 200, headers: { 'content-type': type, ...extras.headers } });
  Object.defineProperty(result, 'url', { value: extras.url || url });
  if (extras.redirected) Object.defineProperty(result, 'redirected', { value: true });
  return result;
}
const sourceResponse = (url, extras) => url === LIBRIVOX_RELEASES_RSS_URL
  ? response(url, xml([entry()]), 'application/rss+xml; charset=utf-8', extras)
  : response(url, JSON.stringify({ books: [book()] }), 'application/json', extras);

describe('bounded official LibriVox collection', () => {
  it('makes exactly two fixed GETs with since, selected fields, no redirects and no book/audio/embedded-link requests', async () => {
    const fetchImpl = vi.fn(async (url, init) => {
      expect(init.method).toBe('GET'); expect(init.redirect).toBe('manual'); expect(init.signal).toBeInstanceOf(AbortSignal);
      return sourceResponse(url);
    });
    const rows = await fetchLibriVoxReleases({ current, fetchImpl });
    expect(rows).toHaveLength(1); expect(fetchImpl).toHaveBeenCalledTimes(2);
    const urls = fetchImpl.mock.calls.map(([url]) => new URL(url));
    expect(urls.every(url => url.origin === 'https://librivox.org')).toBe(true);
    const api = urls.find(url => url.pathname === '/api/feed/audiobooks');
    expect(api.searchParams.get('since')).toBe(String((current.getTime() - 7 * 86400000) / 1000));
    expect(api.searchParams.get('limit')).toBe('50'); expect(api.searchParams.get('extended')).toBe('1');
    expect(api.searchParams.get('fields')).toContain('description'); expect(api.searchParams.get('fields')).toContain('genres');
    expect(api.searchParams.get('fields')).not.toContain('sections');
    expect(urls.map(url => url.pathname).sort()).toEqual(['/api/feed/audiobooks', '/rss/latest_releases']);
  });

  it.each([{ url: 'https://evil.example/feed' }, { redirected: true },
    { status: 302, headers: { location: 'https://evil.example/feed' } }, { headers: { 'content-type': 'text/html' } }])
  ('rejects a changed final origin, redirect or wrong response type without retry: %j', async extras => {
    const fetchImpl = vi.fn(async url => sourceResponse(url, extras));
    await expect(fetchLibriVoxReleases({ current, fetchImpl })).rejects.toThrow('librivox_source_invalid');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('enforces stream bytes even when content-length lies and cancels the oversized reader', async () => {
    let cancelled = 0;
    const fetchImpl = vi.fn(async url => {
      if (url !== LIBRIVOX_RELEASES_RSS_URL) return sourceResponse(url);
      const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(LIBRIVOX_RESERVE_LIMITS.responseBytes + 1)); }, cancel() { cancelled++; } });
      return response(url, body, 'application/rss+xml', { headers: { 'content-length': '1' } });
    });
    await expect(fetchLibriVoxReleases({ current, fetchImpl })).rejects.toThrow('librivox_response_too_large');
    expect(cancelled).toBe(1); expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('bounds result count and options before making a request, and keeps provider failures private', async () => {
    const fetchImpl = vi.fn(async () => { throw Error('private credential=https://secret.invalid'); });
    await expect(fetchLibriVoxReleases({ current, fetchImpl, limit: 17 })).rejects.toThrow('librivox_options_invalid');
    await expect(fetchLibriVoxReleases({ current, fetchImpl, since: 0 })).rejects.toThrow('librivox_since_invalid');
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(fetchLibriVoxReleases({ current, fetchImpl })).rejects.toThrow(/^librivox_source_unavailable$/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
