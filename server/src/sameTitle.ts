// Is this download really the title it was fetched for?
//
// Search sites tag a release with a show's id, and the name can still be another one the show goes
// by: "The Super Dimension Fortress Macross" for "Macross", "Harry Potter and the Philosophers
// Stone" for "Harry Potter". Sonarr and Radarr then download it and refuse to file it ("matched to
// series by ID. Automatic import is not possible"), because the tag could also be wrong: "Macross
// Frontier" tagged as "Macross" is another show. This tells the two apart, by asking the same show
// database the app uses what else the name could mean. Pure, except for the lookup handed in.

export interface Titled {
  title: string
  /** Other names the app knows for it. */
  alternates?: string[]
  year?: number
  /** TVDB id for a show, TMDB id for a movie. */
  id: number
}

const SMALL = new Set(['the', 'a', 'an', 'and', 'of'])

/** "Harry.Potter.and.the.Philosophers.Stone" → [harry, potter, philosophers, stone]. */
export function wordsOf(title: string): string[] {
  const plain = title.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’'`]/g, '').replace(/&/g, ' and ')
  const all = plain.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const big = all.filter((w) => !SMALL.has(w))
  return big.length ? big : all
}

/** The name (and year) at the front of a release: everything before the season, the date or the quality. */
export function nameOfRelease(release: string): { name: string; year?: number } {
  let s = release.replace(/^\s*(\[[^\]]*\]|\([^)]*\))\s*/, '').replace(/[._]/g, ' ')
  const cut = s.search(/\bS\d{1,3}(?:\s?E\d|\b)|\bSeason\s?\d|\b\d{1,2}x\d{2}\b|\s-\s\d{1,4}\b|\b(?:19|20)\d\d[ -]\d\d[ -]\d\d\b|\b(?:480|576|720|1080|2160)[pi]\b|\b(?:BluRay|BDRip|BRRip|WEB(?:-?DL|Rip)?|HDTV|DVDRip|REMUX|UHD|COMPLETE)\b/i)
  if (cut > 0) s = s.slice(0, cut)
  // The last year is the title's own ("2012 2009" is the film 2012).
  const years = [...s.matchAll(/[ ([]((?:19|20)\d\d)(?=[)\] ]|$)/g)]
  const y = years.at(-1)
  if (y && y.index! > 0) return { name: s.slice(0, y.index).trim(), year: Number(y[1]) }
  return { name: s.trim() }
}

const has = (all: Set<string>, words: string[]) => words.length > 0 && words.every((w) => all.has(w))

/**
 * yes: it's ours. no: it's more likely something else. unsure: the lookup had no answer, so ask again later.
 * `lookup` is the app's own search (Sonarr: TheTVDB, Radarr: TMDB); its results come best match first.
 */
export async function sameTitle(release: string, ours: Titled, lookup: (term: string) => Promise<Titled[]>): Promise<'yes' | 'no' | 'unsure'> {
  const { name, year } = nameOfRelease(release)
  const words = wordsOf(name)
  if (!words.length) return 'no'
  const all = new Set(words)
  const names = [ours.title, ...(ours.alternates ?? [])].filter(Boolean).map(wordsOf)
  const wrongYear = year !== undefined && ours.year !== undefined && Math.abs(year - ours.year) > 1
  const exact = names.some((n) => n.length === words.length && has(all, n))
  if (exact && year !== undefined && !wrongYear) return 'yes'

  let found: Titled[]
  try {
    const ask = async (term: string) => (await lookup(term)).filter((t) => t && typeof t.title === 'string' && Number.isInteger(t.id)).slice(0, 20)
    found = await ask(name)
    // An edition's own word ("Star Wars A New Hope Despecialized") finds nothing by itself; with the year it does.
    if (!found.length && year !== undefined) found = await ask(`${name} ${year}`)
  } catch {
    return 'unsure'
  }
  if (!found.length) {
    if (exact && !wrongYear) return 'yes'
    // Nothing else goes by this name, it has our whole title in it (more than one word: "It" is in
    // half of all names), and the year is ours.
    return year !== undefined && year === ours.year && names.some((n) => n.length > 1 && has(all, n)) ? 'yes' : 'unsure'
  }

  // The longest title that's wholly in the name is the one it means: "Macross Frontier" is in
  // "Macross.Frontier.S01E01" and says more than "Macross" does.
  const weight = (t: Titled) => Math.max(0, ...[t.title, ...(t.alternates ?? [])].map(wordsOf).filter((n) => has(all, n)).map((n) => n.length))
  const own = Math.max(0, ...names.filter((n) => has(all, n)).map((n) => n.length))
  const others = found.filter((t) => t.id !== ours.id)
  const rival = Math.max(0, ...others.map(weight))
  if (rival > own) return 'no'
  if (rival === own && own > 0) {
    // Two with the same name (a remake): only the year tells them apart.
    if (year === undefined || wrongYear) return 'no'
    return others.some((t) => weight(t) === own && t.year !== undefined && Math.abs(t.year - year) <= Math.abs((ours.year ?? 0) - year)) ? 'no' : 'yes'
  }
  if (wrongYear) return 'no'
  if (own > 0) return 'yes'
  // None of its names are in the release, but the database knows it by this one (a Japanese title, say).
  return found[0]!.id === ours.id ? 'yes' : 'no'
}
