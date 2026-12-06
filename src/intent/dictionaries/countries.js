// @ts-check
import { normalizeText } from '../text.js';

/**
 * Country names and demonyms (ES/EN) -> ISO 3166-1 alpha-2.
 *
 * Demonyms that are also language names ("francés", "English") live in
 * languages.js, which links them back to a country: do not repeat them here.
 *
 * @typedef {{ code: string, names: string[] }} Country
 * @type {Country[]}
 */
const RAW = [
  { code: 'AR', names: ['argentina', 'argentino', 'argentinos', 'argentinas', 'argentine', 'arg'] },
  {
    code: 'MX',
    names: [
      'méxico',
      'mexico',
      'mexicana',
      'mexicano',
      'mexicanas',
      'mexicanos',
      'mexican',
      'mexa',
    ],
  },
  { code: 'ES', names: ['españa', 'spain'] },
  { code: 'FR', names: ['francia', 'france'] },
  {
    code: 'US',
    names: [
      'estados unidos',
      'eeuu',
      'ee uu',
      'usa',
      'united states',
      'estadounidense',
      'norteamericana',
      'norteamericano',
      'american',
      'americana',
      'americano',
      'gringa',
      'gringo',
    ],
  },
  {
    code: 'GB',
    names: [
      'reino unido',
      'inglaterra',
      'uk',
      'united kingdom',
      'england',
      'britain',
      'britanica',
      'britanico',
      'british',
      'londres',
      'london',
    ],
  },
  { code: 'IE', names: ['irlanda', 'ireland', 'irlandesa', 'irlandes', 'irish'] },
  { code: 'DE', names: ['alemania', 'germany'] },
  { code: 'IT', names: ['italia', 'italy'] },
  { code: 'PT', names: ['portugal'] },
  {
    code: 'BR',
    names: [
      'brasil',
      'brazil',
      'brasileña',
      'brasileño',
      'brasileñas',
      'brasileños',
      'brazilian',
      'brasilera',
      'brasilero',
    ],
  },
  { code: 'CL', names: ['chile', 'chilena', 'chileno', 'chilenas', 'chilenos', 'chilean'] },
  {
    code: 'CO',
    names: ['colombia', 'colombiana', 'colombiano', 'colombianas', 'colombianos', 'colombian'],
  },
  { code: 'PE', names: ['perú', 'peru', 'peruana', 'peruano', 'peruanas', 'peruanos', 'peruvian'] },
  { code: 'VE', names: ['venezuela', 'venezolana', 'venezolano', 'venezuelan'] },
  { code: 'UY', names: ['uruguay', 'uruguaya', 'uruguayo', 'uruguayan'] },
  { code: 'PY', names: ['paraguay', 'paraguaya', 'paraguayo', 'paraguayan'] },
  { code: 'BO', names: ['bolivia', 'boliviana', 'boliviano', 'bolivian'] },
  { code: 'EC', names: ['ecuador', 'ecuatoriana', 'ecuatoriano', 'ecuadorian'] },
  { code: 'CU', names: ['cuba', 'cubana', 'cubano', 'cubanas', 'cubanos', 'cuban'] },
  {
    code: 'DO',
    names: ['república dominicana', 'dominican republic', 'dominicana', 'dominicano', 'dominican'],
  },
  {
    code: 'PR',
    names: ['puerto rico', 'puertorriqueña', 'puertorriqueño', 'boricua', 'puerto rican'],
  },
  { code: 'CR', names: ['costa rica', 'costarricense', 'tica', 'tico'] },
  { code: 'PA', names: ['panamá', 'panama', 'panameña', 'panameño', 'panamanian'] },
  { code: 'GT', names: ['guatemala', 'guatemalteca', 'guatemalteco', 'guatemalan'] },
  { code: 'HN', names: ['honduras', 'hondureña', 'hondureño', 'honduran'] },
  { code: 'SV', names: ['el salvador', 'salvadoreña', 'salvadoreño', 'salvadoran'] },
  { code: 'NI', names: ['nicaragua', 'nicaragüense', 'nicaraguan'] },
  { code: 'CA', names: ['canadá', 'canada', 'canadiense', 'canadian'] },
  { code: 'NL', names: ['países bajos', 'holanda', 'netherlands', 'holland'] },
  { code: 'BE', names: ['bélgica', 'belgica', 'belgium', 'belga', 'belgian'] },
  { code: 'CH', names: ['suiza', 'switzerland', 'suizo', 'swiss'] },
  { code: 'AT', names: ['austria', 'austriaca', 'austriaco', 'austrian'] },
  { code: 'SE', names: ['suecia', 'sweden'] },
  { code: 'NO', names: ['noruega', 'norway', 'noruego', 'norwegian'] },
  { code: 'DK', names: ['dinamarca', 'denmark', 'danesa', 'danes', 'danish'] },
  { code: 'FI', names: ['finlandia', 'finland', 'finlandesa', 'finlandes', 'finnish'] },
  { code: 'PL', names: ['polonia', 'poland'] },
  { code: 'RU', names: ['rusia', 'russia'] },
  { code: 'UA', names: ['ucrania', 'ukraine'] },
  { code: 'GR', names: ['grecia', 'greece'] },
  { code: 'TR', names: ['turquía', 'turquia', 'turkey', 'türkiye'] },
  {
    code: 'CZ',
    names: ['república checa', 'chequia', 'czech republic', 'czechia', 'checa', 'checo', 'czech'],
  },
  { code: 'HU', names: ['hungría', 'hungria', 'hungary', 'húngara', 'húngaro', 'hungarian'] },
  { code: 'RO', names: ['rumanía', 'rumania', 'romania', 'rumana', 'rumano', 'romanian'] },
  { code: 'JP', names: ['japón', 'japon', 'japan'] },
  { code: 'KR', names: ['corea del sur', 'corea', 'south korea', 'korea'] },
  { code: 'CN', names: ['china'] },
  { code: 'IN', names: ['india', 'hindú', 'indian'] },
  { code: 'AU', names: ['australia', 'australiana', 'australiano', 'australian', 'aussie'] },
  { code: 'NZ', names: ['nueva zelanda', 'new zealand', 'neozelandesa', 'neozelandés', 'kiwi'] },
  {
    code: 'ZA',
    names: [
      'sudáfrica',
      'sudafrica',
      'south africa',
      'sudafricana',
      'sudafricano',
      'south african',
    ],
  },
  { code: 'NG', names: ['nigeria', 'nigeriana', 'nigeriano', 'nigerian'] },
  { code: 'MA', names: ['marruecos', 'morocco', 'marroquí', 'moroccan'] },
  { code: 'EG', names: ['egipto', 'egypt', 'egipcia', 'egipcio', 'egyptian'] },
  { code: 'JM', names: ['jamaica', 'jamaicana', 'jamaicano', 'jamaican'] },
  { code: 'IL', names: ['israel', 'israelí', 'israeli'] },
];

/**
 * @typedef {Country & { keys: string[] }} PreparedCountry
 */

/** @type {PreparedCountry[]} */
export const COUNTRIES = RAW.map((c) => ({
  ...c,
  keys: [...new Set(c.names.map(normalizeText).filter(Boolean))],
}));

/** @type {Map<string, PreparedCountry>} */
const BY_KEY = new Map();
for (const c of COUNTRIES) for (const k of [c.code.toLowerCase(), ...c.keys]) BY_KEY.set(k, c);

/**
 * Lookup by ISO code, country name or demonym.
 *
 * @param {string} name
 * @returns {PreparedCountry | undefined}
 */
export function lookupCountry(name) {
  return BY_KEY.get(normalizeText(name));
}
