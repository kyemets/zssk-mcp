import type { Station } from "../entities/station.js";

// Diacritics stripped so "Zilina" can match "Žilina".
export function normalizeStationQuery(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}

export type StationMatch =
  | Readonly<{ kind: "unique"; station: Station }>
  | Readonly<{ kind: "ambiguous"; candidates: ReadonlyArray<Station> }>
  | Readonly<{ kind: "none" }>;

// One word of a station name. The feed cuts some words short with a dot:
// "n." in "Nové Mesto n.Váhom" is "nad", "zast." is "zastávka".
export type NameWord = Readonly<{
  // Lower case, without diacritics and without the dot.
  text: string;
  cutShort: boolean;
}>;

// Spaces, hyphens, dots and brackets only separate the words of a name.
export const NAME_WORD = /[\p{L}\p{M}\p{N}]+\.?/gu;

// A name taken apart into words, so that "Poprad Tatry", "Poprad-Tatry"
// and "poprad tatry" are the same two words.
export function wordsOfName(name: string): NameWord[] {
  return Array.from(
    normalizeStationQuery(name).matchAll(NAME_WORD),
    ([word]) => {
      const cutShort = word.endsWith(".");
      return { text: cutShort ? word.slice(0, -1) : word, cutShort };
    },
  );
}

// A feed's station names do not change, and every lookup reads all of
// them, so each is taken apart once.
const wordsByStation = new WeakMap<Station, ReadonlyArray<NameWord>>();

export function wordsOfStation(station: Station): ReadonlyArray<NameWord> {
  const known = wordsByStation.get(station);
  if (known) return known;
  const words = wordsOfName(station.stopName);
  wordsByStation.set(station, words);
  return words;
}

// How well what was typed fits a station's name, best first.
export const NAME_FIT = {
  // Every word of the name, in order.
  wholeName: 4,
  // The words the name begins with.
  wholeWords: 3,
  // The same, with the last word still being typed.
  partlyTyped: 2,
  // Letters found somewhere inside the name.
  inside: 1,
  none: 0,
} as const;

export type NameFit = (typeof NAME_FIT)[keyof typeof NAME_FIT];

export function fitOfName(
  name: ReadonlyArray<NameWord>,
  typed: ReadonlyArray<NameWord>,
): NameFit {
  const lastTyped = typed[typed.length - 1];
  if (!lastTyped) return NAME_FIT.none;

  // Word for word from the start of the name. A word the feed cuts short
  // stands for the longer one typed in its place: "n." for "nad", "N." for
  // "Nová" as well as "Nové".
  const fitsAt = (index: number) => {
    const nameWord = name[index];
    const typedWord = typed[index];
    if (!nameWord || !typedWord) return false;
    return (
      nameWord.text === typedWord.text ||
      (nameWord.cutShort && typedWord.text.startsWith(nameWord.text))
    );
  };
  // Cut words alone prove nothing: "Strážky" is not "St. Anton". One of
  // the words has to be in the name letter for letter.
  const anyLetterForLetter = (count: number) =>
    typed
      .slice(0, count)
      .some((word, index) => name[index]?.text === word.text);

  const earlier = typed.length - 1;
  const earlierFit = typed.slice(0, earlier).every((_, index) => fitsAt(index));
  if (earlierFit && fitsAt(earlier) && anyLetterForLetter(typed.length))
    return typed.length === name.length
      ? NAME_FIT.wholeName
      : NAME_FIT.wholeWords;

  const beingTyped = name[earlier]?.text.startsWith(lastTyped.text) ?? false;
  const earlierProve = earlier === 0 || anyLetterForLetter(earlier);
  if (earlierFit && earlierProve && beingTyped) return NAME_FIT.partlyTyped;

  const spelled = (words: ReadonlyArray<NameWord>) =>
    words.map((word) => word.text).join(" ");
  return spelled(name).includes(spelled(typed))
    ? NAME_FIT.inside
    : NAME_FIT.none;
}

// Returns only the best-fitting stations; if there are two or more of
// them, surface all rather than guessing.
export function resolveStation(
  query: string,
  stops: ReadonlyMap<string, Station>,
): StationMatch {
  const typed = wordsOfName(query);

  let topFit: NameFit = NAME_FIT.none;
  let hits: Station[] = [];
  for (const station of stops.values()) {
    const fit = fitOfName(wordsOfStation(station), typed);
    if (fit === NAME_FIT.none) continue;
    if (fit > topFit) {
      topFit = fit;
      hits = [station];
    } else if (fit === topFit) {
      hits.push(station);
    }
  }

  if (hits.length === 0) return { kind: "none" };
  const first = hits[0];
  if (hits.length === 1 && first) return { kind: "unique", station: first };
  return { kind: "ambiguous", candidates: hits };
}
