// A deterministic first pass for the editorial scope. The independent content
// reviewer still decides ambiguous cases; a person's name never implies origin.
const WORD = '[\\p{L}\\p{M}\\p{N}_]';
const phrase = expression => new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}_])(?:${expression})(?!${WORD})`, 'u');
const letters = String.raw`[\p{L}\p{M}]*`;
const UKRAINE = phrase(String.raw`ukraine|ukrainians?|ukrainian|укра[їи]н${letters}`);
const UNAMBIGUOUS_PLACE = phrase(String.raw`kyiv|kiev|kyivan|lviv|odesa|kharkiv|kharkov|uzhhorod|uzhgorod|zhytomyr|chernihiv|chernivtsi|ivano[ -]frankivsk|киев(?:а|е|у|ом)?|київ|києв(?:а|і|у|ом)|киевск${letters}|київськ${letters}|львів|львівськ${letters}|харьков(?:а|е|у|ом)?|харків|харков(?:а|і|у|ом)|одеса|одесі|одесу|ужгород(?:а|е|і|у|ом)?|житомир(?:а|е|і|у|ом)?`);
const AMBIGUOUS_PLACE = phrase(String.raw`(?:in|from|at|в|во|из|зі|у|до)\s+(?:the\s+city\s+of\s+|городе\s+|місті\s+)?(?:odessa|lvov|львов(?:е|а|і|у|ом)?|одесс(?:а|е|у|ы|ой))`);
const OTHER_ODESSA = phrase(String.raw`odessa\s*(?:,\s*|in\s+)?(?:texas|tx|washington|missouri|ontario)|одесс${letters}\s*[,(-]?\s*(?:техас${letters}|техаськ${letters})`);

const POLITICS = [
  String.raw`(?:presidential|parliamentary|general|federal|national|midterm|local)\s+elections?`,
  String.raw`(?:election|electoral|presidential)\s+campaigns?|political\s+(?:part(?:y|ies)|campaigns?|protests?|prisoners?|repression|sanctions?|debates?)`,
  String.raw`(?:foreign|domestic)\s+policy`,
  String.raw`(?:government|parliament|congress|senate)\s+(?:has\s+)?(?:pass(?:es|ed)?|approv(?:es|ed)|reject(?:s|ed)?|adopt(?:s|ed)?|vot(?:es|ed)|impos(?:es|ed))\s+(?:(?:a|an|the|new)\s+){0,2}(?:law|bill|sanctions?|ban|resolution)`,
  String.raw`(?:government|state)\s+censorship|(?:economic|international|government)\s+sanctions|(?:military|armed)\s+invasion|anti[ -]government\s+protests?`,
  String.raw`election\s+(?:manifesto|proposals?)|book[ -]market(?:\s+protection)?\s+bill|(?:first|new)\s+legislative\s+step`,
  String.raw`(?:authorities|government|city\s+council)\s+(?:dropped|rejected|approved|proposed|announced)\s+(?:[\p{L}]+\s+){0,4}(?:tax\s+increase|sanctions|draft\s+law)|government['’]s\s+decision\s+to\s+(?:permanently\s+)?(?:raise|increase|cut)`,
  String.raw`(?:призвал${letters}|призыва${letters}|требу${letters}|заклика${letters}|вимага${letters})\s+(?:раскрыть|розкрити|освободить|звільнити)\s+(?:их\s+|їхню\s+)?(?:судьб${letters}|дол${letters}|задержан${letters}|заключ${letters}|затриман${letters}|ув['’ʼ]?язнен${letters})`,
  String.raw`(?:президентск${letters}|президентськ${letters}|парламентск${letters}|парламентськ${letters}|муниципальн${letters}|федеральн${letters})\s+(?:выбор${letters}|вибор${letters})`,
  String.raw`(?:предвыборн${letters}|передвиборч${letters}|избирательн${letters}|виборч${letters})\s+(?:кампан${letters}|предложен${letters}|пропозиц${letters}|манифест${letters}|маніфест${letters})|начало\s+законодательной\s+процедуры`,
  String.raw`(?:политическ${letters}|політичн${letters})\s+(?:парт${letters}|кампан${letters}|протест${letters}|заключ${letters}|в['’ʼ]?язн${letters}|репресс${letters}|репрес${letters}|санкц${letters}|дебат${letters}|агитац${letters}|агітац${letters})`,
  String.raw`(?:внешн${letters}|внутренн${letters}|зовнішн${letters}|внутрішн${letters})\s+(?:политик${letters}|політик${letters})`,
  String.raw`(?:парламент|правительство|уряд|госдума|верховна\s+рада|верховная\s+рада)\s+(?:принял${letters}|ухвал${letters}|одобр${letters}|схвал${letters}|вв[её]л${letters}|запровад${letters})\s+(?:(?:нов${letters})\s+)?(?:закон${letters}|санкц${letters}|запрет${letters}|заборон${letters})`,
  String.raw`(?:государственн${letters}|державн${letters})\s+цензур${letters}|(?:экономическ${letters}|економічн${letters}|международн${letters}|міжнародн${letters})\s+санкц${letters}|(?:военн${letters}|військов${letters}|вооруж[её]нн${letters}|збройн${letters})\s+(?:вторжен${letters}|вторгнен${letters})`,
].map(phrase);
const BOOK_CONTEXT = phrase(String.raw`books?|audiobooks?|книг${letters}|аудиокниг${letters}|аудіокниг${letters}`);
const RELEASE_ACTION = phrase(String.raw`(?:has\s+)?scheduled|(?:will\s+)?publish(?:es|ed)?|announc(?:es|ed)\s+(?:the\s+)?(?:release|publication)|(?:назнач${letters}|заплан${letters})\s+(?:выход|вихід)|анонс${letters}\s+(?:выход|вихід|видання|издание)|выпуска${letters}|вида${letters}`);
const CURRENT_ADVOCACY = phrase(String.raw`(?:calls?|calling)\s+(?:for|on|to)|demands?|demanding|urges?|urging|protests?|protesting|campaigns?|campaigning|rall(?:y|ies)|призыва${letters}|призива${letters}|требу${letters}|вимага${letters}|заклика${letters}|мітинг${letters}|митинг${letters}`);
const PRISONER_DESCRIPTOR = phrase(String.raw`political\s+prisoners?|(?:политическ${letters}|політичн${letters})\s+(?:заключ${letters}|в['’ʼ]?язн${letters})`);
const DESCRIPTIVE_SUBTITLE = /^(?:\s*)(?:(?:(?:a|an|the)\s+)?(?:portraits?|stories|voices|letters|lives|histor(?:y|ies)|memories|memoirs|tales|essays|accounts|chronicles)\s+(?:of|from|by|about|on)\s+|(?:портреты|портрети|истории|історії|письма|листи|голоса|голоси)\s+)/u;
const SUBTITLE_CLAUSE = phrase(String.raw`is|are|was|were|has|have|must|will|should|today|tomorrow|arrested|detained|freed|released|gather|сегодня|завтра|сьогодні|был${letters}|буд${letters}|долж${letters}|повин${letters}|арест${letters}|заарешт${letters}|затрим${letters}`);

function politicalProse(text) {
  if (!BOOK_CONTEXT.test(text)) return text;
  // A release announcement can contain a descriptive book subtitle. Remove
  // only this weak descriptor there, never an event headline or a strong
  // political signal elsewhere. Current advocacy remains topical evidence.
  return text.replace(/([^.!?\n:]{1,240}):([^.!?\n:]{1,200})/gu, (whole, before, subtitle) => {
    if (!RELEASE_ACTION.test(before) || CURRENT_ADVOCACY.test(whole)
      || !DESCRIPTIVE_SUBTITLE.test(subtitle) || SUBTITLE_CLAUSE.test(subtitle)) return whole;
    return `${before}:${subtitle.replace(new RegExp(PRISONER_DESCRIPTOR.source, 'gu'), ' ')}`;
  });
}

function normalized(value, maximum) {
  if (typeof value !== 'string') return '';
  return value.slice(0, maximum).normalize('NFKC').toLowerCase()
    .replace(/[\u200b-\u200d\ufeff]/gu, '').replace(/\u00a0/gu, ' ');
}

function localized(value, maximum) {
  if (typeof value === 'string') return [normalized(value, maximum)];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return ['ru', 'en', 'uk'].map(language => normalized(value[language], maximum));
}

function concernsUkraine(text) {
  return UKRAINE.test(text) || UNAMBIGUOUS_PLACE.test(text)
    || AMBIGUOUS_PLACE.test(text.replace(new RegExp(OTHER_ODESSA.source, 'gu'), ' '));
}

function sourceJurisdiction(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  if (Array.isArray(source.countryCodes) && source.countryCodes.slice(0, 16).includes('UA')) return true;
  if (typeof source.url !== 'string' || source.url.length > 2048) return false;
  try {
    const url = new URL(source.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return false;
    if (url.hostname.toLowerCase().replace(/\.$/u, '').endsWith('.ua')) return true;
    // Slugs are explicit subject hints. Tracking queries, fragments, language
    // routes (/uk/) and a publisher's name are not evidence of article scope.
    const path = normalized(decodeURIComponent(url.pathname), 2048).replace(/[-_/]+/gu, ' ');
    return concernsUkraine(path);
  } catch { return false; }
}

function articleLead(value) {
  let text = normalized(value, 24000);
  // Only the article/main region of HTML is eligible; discard common shared
  // page chrome before looking at the limited lead of already extracted text.
  const region = text.match(/<(?:article|main)\b[^>]*>([\s\S]*?)<\/(?:article|main)>/u);
  if (region) text = region[1];
  text = text.replace(/<(?:script|style|nav|footer)\b[^>]*>[\s\S]*?<\/(?:script|style|nav|footer)>/gu, '\n')
    .replace(/<\/?(?:p|div|h[1-6]|section|br)\b[^>]*>/gu, '\n').replace(/<[^>]*>/gu, ' ')
    .replace(/&(?:nbsp|amp|quot|apos);/gu, ' ');
  const lines = text.slice(0, 6000).split(/\r?\n/u).slice(0, 48);
  const lead = [];
  for (const line of lines) {
    const clean = line.trim();
    if (/^(?:related (?:articles|news|stories)|read also|you may also like|more (?:articles|news)|privacy policy|cookie policy|all rights reserved|читайте также|читайте також|похожие (?:новости|статьи)|схожі (?:новини|статті)|политика конфиденциальности|політика конфіденційності)(?:\s|:|$)/u.test(clean)) break;
    // Standalone navigation labels and short menu lists are not article claims.
    if (!clean || /[|›]/u.test(clean) || (clean.match(/[\p{L}\p{M}]+/gu) || []).length < 3) continue;
    lead.push(clean);
    if (lead.length === 8) break;
  }
  return lead;
}

/**
 * Bounded, Worker-compatible topical filter. title/summary may be strings or
 * {ru,en,uk}; source is the registered source with its article URL. sourceText
 * is extracted article text (HTML is tolerated). No I/O, mutation or name-based
 * inference. A null result is not a substitute for independent content review.
 */
export function newsEditorialExclusion(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { title, summary, source, sourceText } = input;
  const headlines = localized(title, 1024);
  const prose = [...localized(summary, 4096), ...articleLead(sourceText)];
  const content = [...headlines, ...prose];
  if (sourceJurisdiction(source) || content.some(concernsUkraine)) return 'ukraine_topic';
  if ([...headlines, ...prose.map(politicalProse)].some(text => POLITICS.some(pattern => pattern.test(text)))) return 'politics_topic';
  return null;
}
