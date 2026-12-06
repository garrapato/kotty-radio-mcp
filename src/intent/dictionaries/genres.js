// @ts-check
import { normalizeText } from '../text.js';

/**
 * Genre synonyms (ES/EN) -> radio-browser tags, most specific tag first.
 * Tags are literal radio-browser values (lowercase, accents kept); synonyms
 * are normalised on load, so write them naturally.
 *
 * @typedef {{ id: string, tags: string[], synonyms: string[] }} Genre
 * @type {Genre[]}
 */
const RAW = [
  // Rock family
  { id: 'rock', tags: ['rock'], synonyms: ['rock', 'rockera', 'rockero', 'rock music'] },
  {
    id: 'rock en español',
    tags: ['rock en español', 'rock'],
    synonyms: [
      'rock en español',
      'rock en castellano',
      'rock latino',
      'spanish rock',
      'latin rock',
    ],
  },
  {
    id: 'rock argentino',
    tags: ['rock argentino', 'rock nacional', 'rock en español'],
    synonyms: ['rock argentino', 'rock nacional', 'argentine rock'],
  },
  {
    id: 'classic rock',
    tags: ['classic rock', 'rock'],
    synonyms: ['classic rock', 'rock clásico', 'rock clasico de siempre'],
  },
  { id: 'hard rock', tags: ['hard rock', 'rock'], synonyms: ['hard rock', 'rock duro'] },
  { id: 'soft rock', tags: ['soft rock'], synonyms: ['soft rock', 'rock suave'] },
  {
    id: 'progressive rock',
    tags: ['progressive rock', 'prog rock'],
    synonyms: ['rock progresivo', 'progressive rock', 'prog rock', 'prog'],
  },
  {
    id: 'rock n roll',
    tags: ['rock n roll', 'rock and roll', 'oldies'],
    synonyms: ['rock and roll', 'rock n roll', 'rocknroll', "rock'n'roll", 'rockabilly'],
  },
  {
    id: 'metal',
    tags: ['metal', 'heavy metal'],
    synonyms: ['metal', 'heavy metal', 'heavy', 'metalero'],
  },
  { id: 'punk', tags: ['punk', 'punk rock'], synonyms: ['punk', 'punk rock', 'punkrock', 'punki'] },
  { id: 'grunge', tags: ['grunge'], synonyms: ['grunge'] },
  {
    id: 'indie',
    tags: ['indie', 'indie rock'],
    synonyms: ['indie', 'indie rock', 'independiente'],
  },
  {
    id: 'alternative',
    tags: ['alternative', 'alternative rock'],
    synonyms: ['alternative', 'alternativo', 'alternativa', 'alt rock', 'rock alternativo'],
  },
  { id: 'ska', tags: ['ska'], synonyms: ['ska'] },

  // Pop & mainstream
  { id: 'pop', tags: ['pop'], synonyms: ['pop', 'pop music', 'musica pop'] },
  {
    id: 'latin pop',
    tags: ['latin pop', 'pop latino'],
    synonyms: ['pop latino', 'latin pop', 'pop en español'],
  },
  { id: 'pop rock', tags: ['pop rock'], synonyms: ['pop rock', 'pop-rock'] },
  { id: 'kpop', tags: ['k-pop', 'kpop'], synonyms: ['kpop', 'k-pop', 'k pop'] },
  { id: 'jpop', tags: ['j-pop', 'jpop', 'anime'], synonyms: ['jpop', 'j-pop', 'anime', 'j pop'] },
  {
    id: 'hits',
    tags: ['hits', 'top 40'],
    synonyms: ['hits', 'exitos', 'éxitos', 'top 40', 'top40', 'charts'],
  },
  {
    id: 'oldies',
    tags: ['oldies', 'classic hits'],
    synonyms: [
      'oldies',
      'clásicos',
      'clasicos de siempre',
      'classic hits',
      'viejitas',
      'del recuerdo',
    ],
  },

  // Electronic
  {
    id: 'electronic',
    tags: ['electronic', 'house', 'techno'],
    synonyms: [
      'electrónica',
      'electronica',
      'electrónico',
      'electronic',
      'electro',
      'musica electronica',
    ],
  },
  { id: 'edm', tags: ['edm', 'electronic', 'dance'], synonyms: ['edm'] },
  { id: 'house', tags: ['house', 'deep house'], synonyms: ['house', 'deep house'] },
  { id: 'techno', tags: ['techno'], synonyms: ['techno', 'tecno'] },
  { id: 'trance', tags: ['trance'], synonyms: ['trance'] },
  {
    id: 'drum and bass',
    tags: ['drum and bass', 'dnb'],
    synonyms: ['drum and bass', 'drum n bass', 'dnb', 'd&b', 'jungle'],
  },
  { id: 'dubstep', tags: ['dubstep'], synonyms: ['dubstep'] },
  { id: 'ambient', tags: ['ambient'], synonyms: ['ambient', 'ambiental'] },
  {
    id: 'chillout',
    tags: ['chillout', 'chill'],
    synonyms: ['chillout', 'chill out', 'chill-out'],
  },
  { id: 'lounge', tags: ['lounge'], synonyms: ['lounge'] },
  {
    id: 'lofi',
    tags: ['lofi', 'lo-fi', 'chillhop'],
    synonyms: ['lofi', 'lo-fi', 'lo fi', 'chillhop', 'lofi hip hop'],
  },
  { id: 'dance', tags: ['dance'], synonyms: ['dance', 'musica dance'] },
  { id: 'disco', tags: ['disco'], synonyms: ['disco', 'música disco'] },
  {
    id: 'synthwave',
    tags: ['synthwave', 'retrowave'],
    synonyms: ['synthwave', 'retrowave', 'synthpop', 'synth pop'],
  },

  // Jazz, blues, soul
  { id: 'jazz', tags: ['jazz'], synonyms: ['jazz', 'jazzy'] },
  { id: 'smooth jazz', tags: ['smooth jazz', 'jazz'], synonyms: ['smooth jazz', 'jazz suave'] },
  { id: 'swing', tags: ['swing', 'big band'], synonyms: ['swing', 'big band'] },
  { id: 'blues', tags: ['blues'], synonyms: ['blues'] },
  { id: 'soul', tags: ['soul'], synonyms: ['soul', 'neo soul'] },
  { id: 'funk', tags: ['funk'], synonyms: ['funk', 'funky'] },
  {
    id: 'rnb',
    tags: ['rnb', 'r&b'],
    synonyms: ['rnb', 'r&b', 'r and b', 'r n b', 'rhythm and blues'],
  },
  {
    id: 'gospel',
    tags: ['gospel', 'christian'],
    synonyms: ['gospel', 'cristiana', 'cristiano', 'christian', 'religiosa', 'alabanza'],
  },

  // Hip hop
  { id: 'hip hop', tags: ['hip hop', 'rap'], synonyms: ['hip hop', 'hip-hop', 'hiphop', 'rap'] },
  { id: 'trap', tags: ['trap', 'latin trap'], synonyms: ['trap', 'trap latino', 'latin trap'] },

  // Latin
  {
    id: 'latin',
    tags: ['latin', 'latino'],
    synonyms: ['latina', 'latino', 'latin', 'musica latina', 'latin music'],
  },
  {
    id: 'reggaeton',
    tags: ['reggaeton', 'urbano'],
    synonyms: ['reggaeton', 'regueton', 'reguetón', 'perreo', 'urbano', 'musica urbana'],
  },
  { id: 'salsa', tags: ['salsa'], synonyms: ['salsa', 'salsera'] },
  { id: 'cumbia', tags: ['cumbia'], synonyms: ['cumbia', 'cumbias', 'cumbiera'] },
  { id: 'bachata', tags: ['bachata'], synonyms: ['bachata'] },
  { id: 'merengue', tags: ['merengue'], synonyms: ['merengue'] },
  { id: 'tango', tags: ['tango'], synonyms: ['tango', 'tangos'] },
  {
    id: 'folklore',
    tags: ['folklore', 'folclore'],
    synonyms: ['folklore', 'folclore', 'folclórica', 'chacarera', 'zamba'],
  },
  { id: 'flamenco', tags: ['flamenco'], synonyms: ['flamenco', 'flamenca', 'rumba flamenca'] },
  {
    id: 'regional mexicano',
    tags: ['regional mexicano', 'ranchera', 'grupera'],
    synonyms: [
      'regional mexicano',
      'ranchera',
      'rancheras',
      'mariachi',
      'grupera',
      'banda',
      'norteño',
      'norteña',
      'corridos',
    ],
  },
  { id: 'bolero', tags: ['boleros', 'bolero'], synonyms: ['bolero', 'boleros'] },
  { id: 'vallenato', tags: ['vallenato'], synonyms: ['vallenato', 'vallenatos'] },
  { id: 'bossa nova', tags: ['bossa nova', 'mpb'], synonyms: ['bossa nova', 'bossa'] },
  { id: 'samba', tags: ['samba'], synonyms: ['samba'] },
  { id: 'mpb', tags: ['mpb'], synonyms: ['mpb', 'musica popular brasileira'] },
  {
    id: 'son cubano',
    tags: ['son cubano', 'cuban'],
    synonyms: ['son cubano', 'trova', 'trova cubana'],
  },
  { id: 'tejano', tags: ['tejano'], synonyms: ['tejano', 'tex mex'] },
  { id: 'reggae', tags: ['reggae'], synonyms: ['reggae', 'dub', 'dancehall'] },

  // Classical & instrumental
  {
    id: 'classical',
    tags: ['classical'],
    synonyms: [
      'música clásica',
      'clásica',
      'clasico',
      'classical',
      'classical music',
      'orquesta',
      'sinfonica',
      'barroca',
      'baroque',
    ],
  },
  { id: 'opera', tags: ['opera', 'classical'], synonyms: ['opera', 'ópera'] },
  { id: 'instrumental', tags: ['instrumental'], synonyms: ['instrumental'] },
  { id: 'piano', tags: ['piano'], synonyms: ['piano'] },
  {
    id: 'soundtrack',
    tags: ['soundtrack', 'film music'],
    synonyms: [
      'soundtrack',
      'soundtracks',
      'banda sonora',
      'bandas sonoras',
      'musica de peliculas',
      'movie music',
    ],
  },

  // Folk / world
  { id: 'folk', tags: ['folk'], synonyms: ['folk', 'folk music', 'acustica', 'acoustic'] },
  { id: 'country', tags: ['country'], synonyms: ['country', 'country music', 'musica country'] },
  { id: 'celtic', tags: ['celtic'], synonyms: ['celtic', 'celta', 'celtica'] },
  {
    id: 'chanson',
    tags: ['chanson', 'chanson française'],
    synonyms: ['chanson', 'chanson francaise'],
  },
  { id: 'schlager', tags: ['schlager'], synonyms: ['schlager'] },
  {
    id: 'world',
    tags: ['world music', 'world'],
    synonyms: ['world music', 'musica del mundo', 'world'],
  },
  {
    id: 'children',
    tags: ['children', 'kids'],
    synonyms: ['infantil', 'para niños', 'niños', 'kids', 'children'],
  },

  // Spoken word
  { id: 'news', tags: ['news'], synonyms: ['noticias', 'news', 'informativos', 'noticiero'] },
  {
    id: 'talk',
    tags: ['talk', 'talk radio'],
    synonyms: ['talk', 'talk radio', 'tertulia', 'tertulias', 'entrevistas', 'podcast'],
  },
  {
    id: 'sports',
    tags: ['sports', 'deportes'],
    synonyms: ['deportes', 'deportiva', 'sports', 'futbol', 'football', 'soccer'],
  },
];

/**
 * @typedef {Genre & { keys: string[] }} PreparedGenre
 */

/** @type {PreparedGenre[]} */
export const GENRES = RAW.map((g) => ({
  ...g,
  keys: [...new Set(g.synonyms.map(normalizeText).filter(Boolean))],
}));

/** @type {Map<string, PreparedGenre>} */
const BY_KEY = new Map();
for (const g of GENRES) for (const k of g.keys) BY_KEY.set(k, g);
// Canonical ids win over another genre's synonym.
for (const g of GENRES) BY_KEY.set(normalizeText(g.id), g);

/**
 * Exact lookup of a single genre name/synonym (used for agent hints).
 *
 * @param {string} name
 * @returns {PreparedGenre | undefined}
 */
export function lookupGenre(name) {
  return BY_KEY.get(normalizeText(name));
}
