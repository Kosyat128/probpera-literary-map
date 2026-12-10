import { describe, expect, test } from 'vitest';
import { newsEditorialExclusion } from './literary-news-editorial-scope.mjs';

describe('literary news editorial scope', () => {
  test.each([
    'Украинская писательница представила новый роман',
    'Перевод произведений украинцев получил премию',
    'Нове видання українською мовою',
    'Ukraine’s book market grows',
    'A Ukrainian-language edition launches',
    'Book festivals in Kyiv, Kiev and Lviv',
    'The Odesa book festival opens',
    'Книжный форум во Львове открылся',
    'Фестиваль у Львові оголосив програму',
    'В Киеве объявили литературную премию',
    'Новий книжковий фестиваль у Києві',
    'Ｕｋｒａｉｎｅ book festival announces programme',
    'A new Ukrai\u200bnian translation',
    'A festival in Lvov joins a bookshop in Odessa, Texas',
  ])('excludes explicit Ukraine topics: %s', title => {
    expect(newsEditorialExclusion({ title })).toBe('ukraine_topic');
  });

  test.each([
    'A book about the presidential election campaign',
    'A novelist joins a political party',
    'Parliament approved a new law on book censorship',
    'Government imposes sanctions on publishers',
    'A study of foreign policy wins an award',
    'Writers protest against state censorship',
    'Романист обсуждает президентские выборы',
    'Предвыборная кампания стала темой книги',
    'Политическая партия представила свою программу',
    'Парламент принял закон о цензуре',
    'Уряд запровадив санкції проти видавництва',
    'Президентські вибори стали темою дискусії',
    'Книга про політичних в’язнів',
    'Автор досліджує зовнішню політику',
    'New Zealand’s book sector presents its election manifesto',
    'Книжный сектор Новой Зеландии представил предвыборные предложения',
    'Poland announces a first formal step for its book-market bill',
    'Это начало законодательной процедуры, а не уже действующий закон.',
    'Bogotá’s authorities dropped a proposed ICA tax increase for publishing companies.',
    'The ACP welcomed the Canadian government’s decision to permanently raise the Canada Book Fund.',
    'Более 180 авторов призвали раскрыть судьбу исчезнувших писателей Эритреи',
  ])('excludes explicit political subject matter: %s', title => {
    expect(newsEditorialExclusion({ title })).toBe('politics_topic');
  });

  test.each([
    '«Война и мир»: новое иллюстрированное издание',
    'War and Peace returns to the stage',
    'A new edition of The Republic',
    'Election: a novel returns to print',
    'Polity Press announces its autumn books',
    'Penguin Random House president announces a new imprint',
    'A book launch party for the prize winner',
    'The Booker Prize and Nobel Prize in Literature announce winners',
    'Президента литературного фонда наградили премией',
    'Министр культуры вручил литературную премию',
    'Издательская политика: новые правила работы с авторами',
    'Privacy policy and copyright policy for publishers',
    'Лев Львов выпустил роман',
    'Роман Льва Львова получил литературную премию',
    'The Odessa novel gets a new edition',
    'A bookshop opens in Odessa, Texas',
    'Andrey Kurkov and Serhiy Zhadan: new books',
    'Notukrainian and microkyiv are imaginary words',
  ])('does not infer forbidden topics from ambiguous words or names: %s', title => {
    expect(newsEditorialExclusion({ title })).toBeNull();
  });

  test('checks each translation and gives Ukraine a stable priority', () => {
    expect(newsEditorialExclusion({ title: { ru: 'Новая книга', en: 'Ukrainian books' } })).toBe('ukraine_topic');
    expect(newsEditorialExclusion({ summary: { uk: 'Дискусія про парламентські вибори' } })).toBe('politics_topic');
    expect(newsEditorialExclusion({ title: 'Political party publishes manifesto', summary: 'Books from Ukraine' })).toBe('ukraine_topic');
    expect(newsEditorialExclusion({ title: 'political', summary: 'party celebrates a novel' })).toBeNull();
  });

  test.each([
    { countryCodes: ['UA'] },
    { url: 'https://publisher.com.ua/books/new' },
    { url: 'https://publisher.ua./books/new' },
    { url: 'https://example.org/news/ukrainian-literature' },
    { url: 'https://example.org/news/%D0%A3%D0%BA%D1%80%D0%B0%D1%97%D0%BD%D0%B0' },
    { url: 'https://example.org/news/kyiv-book-festival' },
  ])('uses explicit source jurisdiction and article path: %j', source => {
    expect(newsEditorialExclusion({ title: 'New books announced', source })).toBe('ukraine_topic');
  });

  test.each([
    { language: 'uk', coverageCountryCodes: ['UA'], countryCodes: ['GB'] },
    { name: 'Ukrainian author surname', id: 'ukraine', countryCodes: ['GB'] },
    { url: 'https://example.ua.evil.com/news' },
    { url: 'https://example.org/uk/books?ref=ukraine#kyiv' },
    { url: 'https://example.org/news/microkyiv' },
    { url: 'https://example.org/news/%XX' },
    { url: 'https://publisher.ua@evil.com/news' },
    { url: 'javascript:ukraine' },
  ])('does not broaden source scope from unrelated metadata: %j', source => {
    expect(newsEditorialExclusion({ title: 'New books announced', source })).toBeNull();
  });

  test('uses a topical article lead but ignores shared navigation and footers', () => {
    expect(newsEditorialExclusion({ title: 'An author interview', sourceText: 'The novelist discusses a presidential election campaign.' })).toBe('politics_topic');
    expect(newsEditorialExclusion({ sourceText: 'The publisher presents new Ukrainian translations.' })).toBe('ukraine_topic');
    expect(newsEditorialExclusion({ sourceText: 'В новом издании «Стихи» представлены произведения украинских авторов.' })).toBe('ukraine_topic');
    expect(newsEditorialExclusion({ sourceText: 'В книге «События» автор описывает президентские выборы.' })).toBe('politics_topic');
    const neutral = 'The publisher announced a new poetry collection for young readers.';
    expect(newsEditorialExclusion({ title: 'New poetry collection', sourceText: `${neutral}\nRelated articles\nUkrainian literature and political parties` })).toBeNull();
    expect(newsEditorialExclusion({ sourceText: `<nav>Ukraine and foreign policy</nav><main><p>${neutral}</p></main><footer>Ukraine and political parties</footer>` })).toBeNull();
    expect(newsEditorialExclusion({ sourceText: `${neutral}\nPolitics | Ukraine | Privacy\nUkraine\nPolitics` })).toBeNull();
    expect(newsEditorialExclusion({ sourceText: `<article><p>A study of government censorship is discussed.</p><footer>Ukraine news</footer></article>` })).toBe('politics_topic');
  });

  test('is bounded, deterministic and does not mutate inputs', () => {
    const source = Object.freeze({ countryCodes: Object.freeze(['GB']), url: 'https://example.org/new-books' });
    const input = Object.freeze({ title: Object.freeze({ ru: 'Новые книги', en: 'New books' }), source });
    expect(newsEditorialExclusion(input)).toBeNull();
    expect(newsEditorialExclusion(input)).toBeNull();
    expect(newsEditorialExclusion({ title: 'x'.repeat(1024) + ' Ukraine' })).toBeNull();
    expect(newsEditorialExclusion({ summary: 'x'.repeat(4096) + ' presidential election' })).toBeNull();
    expect(newsEditorialExclusion({ sourceText: 'A neutral literary sentence. '.repeat(900) + ' Ukraine' })).toBeNull();
    expect(newsEditorialExclusion({ title: 3, summary: ['Ukraine'], sourceText: { text: 'Ukraine' } })).toBeNull();
    expect(newsEditorialExclusion()).toBeNull();
  });

  test.each([null, undefined, 0, false, 'Ukraine', [], ['Ukraine']])('leaves malformed record validation to its caller: %j', input => {
    expect(newsEditorialExclusion(input)).toBeNull();
  });

  test.each([
    {
      title: {
        ru: '30‑я годовщина смерти Артура Междужецкого, бывшего председателя Польского PEN‑клуба',
        en: '30th anniversary of the death of Artur Międzyrzecki, former president of the Polish PEN Club',
      },
      summary: {
        ru: 'С 1991 по 1996 год он возглавлял Польский PEN‑клуб. Его деятельность охватывала как литературные встречи, так и общественно‑политическое действие.',
        en: 'He led the Polish PEN Club from 1991 to 1996 and received its award in 1972 for translating French poetry. His work spanned literary meetings and social‑political activism.',
      },
    },
    {
      title: {
        ru: 'Книга «Bridging The Gulf» Навдипа Сури вышла у HarperCollins India',
        en: "Navdeep Suri's book Bridging The Gulf released by HarperCollins India",
      },
      summary: {
        ru: 'В книге исследуется развитие индийско‑эмиратских отношений, в том числе торговля, миграция и геополитика. Сурион делится дипломатическим опытом, собранным в период его назначения в Абу‑Даби (2016‑2019).',
        en: 'The book examines the evolution of India‑UAE ties, including trade, migration and geopolitics. Suri draws on his diplomatic experience from his posting in Abu Dhabi (2016‑2019).',
      },
    },
    {
      title: {
        ru: 'Crown анонсировало The Call of Freedom Джорджа Буша',
        en: 'Crown announces George W. Bush’s The Call of Freedom',
      },
      summary: {
        ru: 'Crown назначило выход The Call of Freedom: Portraits of Political Prisoners and Dissidents на 9 марта 2027 года. Книга Джорджа Буша объединяет рассказы о героях издания и 44 их портрета; предисловие написал Натан Щаранский.',
        en: 'Crown has scheduled The Call of Freedom: Portraits of Political Prisoners and Dissidents for March 9, 2027. George W. Bush’s book combines accounts of its subjects with 44 portraits and a foreword by Natan Sharansky.',
      },
    },
  ])('preserves public archive literary context without a record allowlist: $title.en', input => {
    expect(newsEditorialExclusion(input)).toBeNull();
  });

  test('does not let release wording or a colon conceal political activity', () => {
    expect(newsEditorialExclusion({
      title: 'Political prisoners: authors demand their release',
      summary: 'The publisher has scheduled Portraits: Political Prisoners for March. The book has 44 portraits.',
    })).toBe('politics_topic');
    expect(newsEditorialExclusion({
      title: 'New book announced',
      summary: 'The publisher has scheduled Portraits: Political Prisoners for March. Parliament approved a new law on censorship.',
    })).toBe('politics_topic');
    expect(newsEditorialExclusion({
      summary: 'The publisher has scheduled an event for its book: authors demand freedom for political prisoners.',
    })).toBe('politics_topic');
    expect(newsEditorialExclusion({
      summary: 'The publisher has scheduled Portraits: Political Prisoners for March. The book calls for a political campaign.',
    })).toBe('politics_topic');
    expect(newsEditorialExclusion({ summary: 'A new book describes political prisoners.' })).toBe('politics_topic');
    expect(newsEditorialExclusion({ title: 'A study of geopolitics', summary: 'Government imposes sanctions on publishers.' })).toBe('politics_topic');
  });

  test.each([
    'The publisher has scheduled a protest for its book: political prisoners must be freed.',
    'The publisher has scheduled a rally for its book: supporters of political prisoners will meet tomorrow.',
    'The publisher published a new book: political prisoners were arrested this morning.',
    'The publisher published a new book: Portraits of political prisoners who were arrested this morning.',
    'The publisher has scheduled a book event: letters from political prisoners demanding their immediate release.',
    'The publisher has scheduled a book event: letters from political prisoners calling for an immediate amnesty.',
  ])('requires a descriptive subtitle rather than political prose after a colon: %s', summary => {
    expect(newsEditorialExclusion({ summary })).toBe('politics_topic');
  });

  test('recognizes descriptive release subtitles without publisher or record allowlists', () => {
    expect(newsEditorialExclusion({
      summary: 'A small publisher will publish Witnesses: Letters from Political Prisoners on March 4. The book collects historic correspondence.',
    })).toBeNull();
    expect(newsEditorialExclusion({
      summary: 'Издатель назначил выход книги «Свидетели»: Портреты политических заключенных на 4 марта. Книга содержит исторические письма.',
    })).toBeNull();
  });
});
