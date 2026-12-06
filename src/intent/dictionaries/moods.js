// @ts-check
import { normalizeText } from '../text.js';

/**
 * Moods / activities -> tags. `refine` maps a detected genre id to a more
 * specific tag for that mood (e.g. relaxing + jazz -> smooth jazz).
 *
 * @typedef {{ id: string, tags: string[], synonyms: string[], refine?: Record<string, string> }} Mood
 * @type {Mood[]}
 */
const RAW = [
  {
    id: 'relaxing',
    tags: ['chillout', 'ambient', 'lounge'],
    refine: { jazz: 'smooth jazz', rock: 'soft rock', pop: 'soft pop', classical: 'relaxing' },
    synonyms: [
      'relaxing',
      'relax',
      'relaxed',
      'calm',
      'calming',
      'mellow',
      'soft',
      'peaceful',
      'chilled',
      'chill',
      'relajante',
      'relajada',
      'relajado',
      'relajarme',
      'relajarse',
      'para relajarse',
      'tranquila',
      'tranquilo',
      'tranquilas',
      'tranquilos',
      'calma',
      'calmada',
      'suave',
      'suavecito',
      'sereno',
      'serena',
      'paz',
    ],
  },
  {
    id: 'study',
    tags: ['lofi', 'ambient', 'chillout'],
    refine: { classical: 'classical', jazz: 'smooth jazz' },
    synonyms: [
      'study',
      'studying',
      'focus',
      'concentration',
      'concentrate',
      'for work',
      'working',
      'coding',
      'para estudiar',
      'estudiar',
      'estudio',
      'concentrarme',
      'concentrarse',
      'concentracion',
      'para trabajar',
      'trabajar',
      'programar',
      'leer',
      'para leer',
    ],
  },
  {
    id: 'sleep',
    tags: ['ambient', 'sleep', 'relax'],
    synonyms: [
      'sleep',
      'sleeping',
      'to sleep',
      'para dormir',
      'dormir',
      'meditar',
      'meditacion',
      'meditation',
    ],
  },
  {
    id: 'workout',
    tags: ['dance', 'edm', 'workout'],
    refine: { rock: 'hard rock', 'hip hop': 'rap' },
    synonyms: [
      'workout',
      'gym',
      'running',
      'run',
      'training',
      'exercise',
      'cardio',
      'para correr',
      'correr',
      'gimnasio',
      'entrenar',
      'entrenamiento',
      'ejercicio',
      'hacer ejercicio',
    ],
  },
  {
    id: 'party',
    tags: ['dance', 'party', 'hits'],
    refine: { latin: 'reggaeton', rock: 'rock' },
    synonyms: [
      'party',
      'fiesta',
      'fiestera',
      'para bailar',
      'bailar',
      'bailable',
      'bailables',
      'parranda',
      'rumba',
      'carrete',
    ],
  },
  {
    id: 'energetic',
    tags: ['dance', 'edm', 'upbeat'],
    refine: { rock: 'hard rock', electronic: 'techno' },
    synonyms: [
      'energetic',
      'energy',
      'upbeat',
      'hype',
      'energia',
      'energetica',
      'energico',
      'energica',
      'animada',
      'animado',
      'movida',
      'canera',
      'caña',
      'potente',
    ],
  },
  {
    id: 'romantic',
    tags: ['romantic', 'love songs', 'ballads'],
    refine: { latin: 'romantica', pop: 'ballads' },
    synonyms: [
      'romantic',
      'love songs',
      'love',
      'romantica',
      'romantico',
      'romanticas',
      'amor',
      'baladas',
      'balada',
      'ballads',
      'para enamorados',
    ],
  },
  {
    id: 'melancholic',
    tags: ['blues', 'ballads', 'sad'],
    synonyms: [
      'sad',
      'melancholic',
      'melancholy',
      'triste',
      'tristes',
      'melancolica',
      'melancolico',
      'nostalgica',
      'nostalgico',
    ],
  },
  {
    id: 'happy',
    tags: ['feel good', 'happy', 'pop'],
    synonyms: [
      'happy',
      'feel good',
      'cheerful',
      'alegre',
      'alegres',
      'feliz',
      'positiva',
      'buen rollo',
      'buena onda',
    ],
  },
];

/**
 * @typedef {Mood & { keys: string[] }} PreparedMood
 */

/** @type {PreparedMood[]} */
export const MOODS = RAW.map((m) => ({
  ...m,
  keys: [...new Set([m.id, ...m.synonyms].map(normalizeText).filter(Boolean))],
}));

/** @type {Map<string, PreparedMood>} */
const BY_KEY = new Map();
for (const m of MOODS) for (const k of m.keys) BY_KEY.set(k, m);

/**
 * @param {string} name
 * @returns {PreparedMood | undefined}
 */
export function lookupMood(name) {
  return BY_KEY.get(normalizeText(name));
}
