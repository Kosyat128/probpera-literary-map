import { collectStandardEbooksReserve } from './literary-news-reserve-standard-ebooks.mjs';
import { collectLibriVoxReserve } from './literary-news-reserve-librivox.mjs';
import { collectGutenbergReserve } from './literary-news-reserve-gutenberg.mjs';

export const automaticReserveSourceReaders = Object.freeze([
  Object.freeze({sourceId:'standard-ebooks',read:collectStandardEbooksReserve}),
  Object.freeze({sourceId:'librivox',read:collectLibriVoxReserve}),
  Object.freeze({sourceId:'gutenberg',read:collectGutenbergReserve}),
]);
