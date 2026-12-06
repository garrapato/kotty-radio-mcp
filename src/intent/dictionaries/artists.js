// @ts-check
import { normalizeText } from '../text.js';

/**
 * Small, extensible seed: artist -> genres (radio-browser tags), country,
 * languages and decade. Never required: an unknown artist simply adds nothing
 * and the agent's hints take over.
 *
 * @typedef {{ name: string, aliases?: string[], genres: string[], country?: string, languages?: string[], decade?: string }} Artist
 * @type {Artist[]}
 */
const RAW = [
  // Rock en español
  {
    name: 'Soda Stereo',
    genres: ['rock en español', 'rock'],
    country: 'AR',
    languages: ['spanish'],
    decade: '80s',
  },
  {
    name: 'Gustavo Cerati',
    aliases: ['cerati'],
    genres: ['rock en español', 'rock'],
    country: 'AR',
    languages: ['spanish'],
    decade: '90s',
  },
  {
    name: 'Charly García',
    aliases: ['charly garcia'],
    genres: ['rock argentino', 'rock en español'],
    country: 'AR',
    languages: ['spanish'],
    decade: '80s',
  },
  {
    name: 'Los Fabulosos Cadillacs',
    aliases: ['fabulosos cadillacs'],
    genres: ['ska', 'rock en español'],
    country: 'AR',
    languages: ['spanish'],
    decade: '90s',
  },
  {
    name: 'Caifanes',
    genres: ['rock en español', 'rock'],
    country: 'MX',
    languages: ['spanish'],
    decade: '90s',
  },
  {
    name: 'Café Tacvba',
    aliases: ['cafe tacuba'],
    genres: ['rock en español', 'alternative'],
    country: 'MX',
    languages: ['spanish'],
    decade: '90s',
  },
  {
    name: 'Maná',
    genres: ['rock en español', 'pop rock'],
    country: 'MX',
    languages: ['spanish'],
    decade: '90s',
  },
  {
    name: 'Héroes del Silencio',
    aliases: ['heroes del silencio'],
    genres: ['rock en español', 'rock'],
    country: 'ES',
    languages: ['spanish'],
    decade: '80s',
  },
  {
    name: 'Mecano',
    genres: ['pop', 'latin pop'],
    country: 'ES',
    languages: ['spanish'],
    decade: '80s',
  },
  // Latin pop / urbano / regional
  {
    name: 'Shakira',
    genres: ['latin pop', 'pop'],
    country: 'CO',
    languages: ['spanish'],
    decade: '2000s',
  },
  {
    name: 'Juanes',
    genres: ['latin pop', 'rock en español'],
    country: 'CO',
    languages: ['spanish'],
    decade: '2000s',
  },
  {
    name: 'Bad Bunny',
    genres: ['reggaeton', 'latin trap'],
    country: 'PR',
    languages: ['spanish'],
    decade: '2010s',
  },
  {
    name: 'Daddy Yankee',
    genres: ['reggaeton'],
    country: 'PR',
    languages: ['spanish'],
    decade: '2000s',
  },
  {
    name: 'Rosalía',
    aliases: ['rosalia'],
    genres: ['flamenco', 'latin pop'],
    country: 'ES',
    languages: ['spanish'],
    decade: '2010s',
  },
  {
    name: 'Alejandro Sanz',
    genres: ['latin pop', 'pop'],
    country: 'ES',
    languages: ['spanish'],
    decade: '90s',
  },
  {
    name: 'Luis Miguel',
    genres: ['boleros', 'latin pop'],
    country: 'MX',
    languages: ['spanish'],
    decade: '90s',
  },
  {
    name: 'Vicente Fernández',
    aliases: ['vicente fernandez', 'chente'],
    genres: ['ranchera', 'regional mexicano'],
    country: 'MX',
    languages: ['spanish'],
  },
  {
    name: 'Selena',
    genres: ['tejano', 'cumbia'],
    country: 'US',
    languages: ['spanish'],
    decade: '90s',
  },
  { name: 'Celia Cruz', genres: ['salsa'], country: 'CU', languages: ['spanish'] },
  {
    name: 'Buena Vista Social Club',
    genres: ['son cubano', 'cuban'],
    country: 'CU',
    languages: ['spanish'],
    decade: '90s',
  },
  {
    name: 'Carlos Gardel',
    aliases: ['gardel'],
    genres: ['tango'],
    country: 'AR',
    languages: ['spanish'],
  },
  // English-language
  {
    name: 'The Beatles',
    aliases: ['beatles', 'los beatles'],
    genres: ['rock', 'pop', 'oldies'],
    country: 'GB',
    languages: ['english'],
    decade: '60s',
  },
  {
    name: 'Queen',
    genres: ['classic rock', 'rock'],
    country: 'GB',
    languages: ['english'],
    decade: '70s',
  },
  {
    name: 'Led Zeppelin',
    genres: ['classic rock', 'hard rock'],
    country: 'GB',
    languages: ['english'],
    decade: '70s',
  },
  {
    name: 'Pink Floyd',
    genres: ['progressive rock', 'classic rock'],
    country: 'GB',
    languages: ['english'],
    decade: '70s',
  },
  {
    name: 'Radiohead',
    genres: ['alternative', 'indie'],
    country: 'GB',
    languages: ['english'],
    decade: '90s',
  },
  {
    name: 'Coldplay',
    genres: ['pop rock', 'alternative'],
    country: 'GB',
    languages: ['english'],
    decade: '2000s',
  },
  {
    name: 'AC/DC',
    aliases: ['acdc'],
    genres: ['hard rock', 'rock'],
    country: 'AU',
    languages: ['english'],
    decade: '80s',
  },
  {
    name: 'Nirvana',
    genres: ['grunge', 'alternative'],
    country: 'US',
    languages: ['english'],
    decade: '90s',
  },
  {
    name: 'Metallica',
    genres: ['metal', 'heavy metal'],
    country: 'US',
    languages: ['english'],
    decade: '80s',
  },
  {
    name: 'Michael Jackson',
    genres: ['pop', 'rnb'],
    country: 'US',
    languages: ['english'],
    decade: '80s',
  },
  {
    name: 'Madonna',
    genres: ['pop', 'dance'],
    country: 'US',
    languages: ['english'],
    decade: '80s',
  },
  { name: 'Taylor Swift', genres: ['pop'], country: 'US', languages: ['english'], decade: '2010s' },
  {
    name: 'Elvis Presley',
    aliases: ['elvis'],
    genres: ['rock n roll', 'oldies'],
    country: 'US',
    languages: ['english'],
    decade: '50s',
  },
  {
    name: 'Frank Sinatra',
    aliases: ['sinatra'],
    genres: ['swing', 'jazz', 'oldies'],
    country: 'US',
    languages: ['english'],
    decade: '50s',
  },
  { name: 'Miles Davis', genres: ['jazz'], country: 'US', decade: '50s' },
  { name: 'John Coltrane', aliases: ['coltrane'], genres: ['jazz'], country: 'US', decade: '60s' },
  {
    name: 'Bob Marley',
    aliases: ['marley'],
    genres: ['reggae'],
    country: 'JM',
    languages: ['english'],
    decade: '70s',
  },
  // Other
  { name: 'Daft Punk', genres: ['house', 'electronic'], country: 'FR', decade: '2000s' },
  {
    name: 'Édith Piaf',
    aliases: ['edith piaf', 'piaf'],
    genres: ['chanson'],
    country: 'FR',
    languages: ['french'],
    decade: '50s',
  },
  { name: 'BTS', genres: ['k-pop'], country: 'KR', languages: ['korean'], decade: '2010s' },
  { name: 'Mozart', genres: ['classical'] },
  { name: 'Beethoven', genres: ['classical'] },
  { name: 'Bach', genres: ['classical'] },
];

/**
 * @typedef {Artist & { keys: string[] }} PreparedArtist
 */

/** @type {PreparedArtist[]} */
export const ARTISTS = RAW.map((a) => ({
  ...a,
  keys: [...new Set([a.name, ...(a.aliases ?? [])].map(normalizeText).filter(Boolean))],
}));

/** @type {Map<string, PreparedArtist>} */
const BY_KEY = new Map();
for (const a of ARTISTS) for (const k of a.keys) BY_KEY.set(k, a);

/**
 * @param {string} name
 * @returns {PreparedArtist | undefined}
 */
export function lookupArtist(name) {
  return BY_KEY.get(normalizeText(name));
}
