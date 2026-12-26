// Is a finished download the title it was fetched for (server/src/sameTitle.ts)? Real names from real
// queues: the ones Sonarr refused to file though they were right, and look-alikes that must stay out.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nameOfRelease, sameTitle, wordsOf, type Titled } from '../src/sameTitle.ts'

const HP: Titled = { title: 'Harry Potter', id: 433637, year: 2026 }
const MACROSS: Titled = { title: 'Macross', id: 73038, year: 1982, alternates: ['Super Dimensional Fortress Macross'] }
const OFFICE: Titled = { title: 'The Office (US)', id: 73244, year: 2005 }
const answers = (...t: Titled[]) => async () => t

test('the name and year at the front of a release', () => {
  const cases: [string, string, number | undefined][] = [
    ['Harry.Potter.and.the.Philosophers.Stone.S01E01.1080p.AMZN.WEB-DL.DUAL.DDP5.1.H.264-GORiOT', 'Harry Potter and the Philosophers Stone', undefined],
    ['The.Super.Dimension.Fortress.Macross.1982.S01E36.1080p.BluRay.10bit.x264.Dual-Audio.AAC2.0', 'The Super Dimension Fortress Macross', 1982],
    ['[Salieri] Jujutsu Kaisen - S3 - BD  (1080p) (HDR) [Dual Audio]', 'Jujutsu Kaisen -', undefined],
    ['2012.2009.1080p.BluRay.x264-GRP', '2012', 2009],
    ['Blade Runner 2049 2017 2160p UHD BluRay', 'Blade Runner 2049', 2017],
    ['[Erai-raws] Claymore - 26 [1080p CR WEB-DL]', 'Claymore', undefined],
  ]
  for (const [release, name, year] of cases) assert.deepEqual([nameOfRelease(release).name, nameOfRelease(release).year], [name, year], release)
  assert.deepEqual(wordsOf('Pokémon: Black & White'), ['pokemon', 'black', 'white'])
})

test('a show under a longer name of its own is filed', async () => {
  assert.equal(await sameTitle('Harry.Potter.and.the.Philosophers.Stone.S01E01.1080p.WEB', HP, answers(HP, { title: 'Harry Potter: Wizards of Baking', id: 9, year: 2024 }, { title: 'Harry Potter: Hogwarts Tournament of Houses', id: 8, year: 2021 })), 'yes')
  assert.equal(await sameTitle('The.Super.Dimension.Fortress.Macross.1982.S01E36.1080p.BluRay', MACROSS, answers(MACROSS, { title: 'Macross 7', id: 5, year: 1994 }, { title: 'Macross Delta', id: 6, year: 2016 })), 'yes')
})

test('known to the database by a name the app doesn’t have', async () => {
  assert.equal(await sameTitle('Choujikuu.Yousai.Macross.S01E01.1080p', { title: 'Super Dimensional Fortress', id: 73038 }, answers(MACROSS)), 'yes')
  assert.equal(await sameTitle('Shingeki.no.Kyojin.S01E01.1080p', { title: 'Attack on Titan', id: 267440 }, answers({ title: 'Attack on Titan', id: 267440 })), 'yes')
})

test('another show under this one’s id stays out', async () => {
  const cases: [string, Titled, Titled[]][] = [
    ['Macross.Frontier.S01E01.1080p.BluRay', MACROSS, [{ title: 'Macross Frontier', id: 81178, year: 2008 }, MACROSS]],
    ['Macross.Zero.2002.S01E01.1080p', MACROSS, [MACROSS]],
    ['The.Office.AU.S01E01.1080p', { title: 'The Office', id: 1, year: 2001 }, [{ title: 'The Office (AU)', id: 2, year: 2024 }, { title: 'The Office', id: 1, year: 2001 }]],
    ['The.Office.S01E01.1080p', { title: 'The Office', id: 1, year: 2001 }, [{ title: 'The Office', id: 3, year: 2005 }]],
    ['Shrek.2.2004.1080p.BluRay', { title: 'Shrek', id: 808, year: 2001 }, [{ title: 'Shrek 2', id: 809, year: 2004 }, { title: 'Shrek', id: 808, year: 2001 }]],
    ['Some.Other.Show.S01E01.1080p', HP, [{ title: 'Some Other Show', id: 77 }]],
  ]
  for (const [release, ours, found] of cases) assert.equal(await sameTitle(release, ours, answers(...found)), 'no', release)
})

test('a remake is told apart by its year', async () => {
  const both = answers({ title: 'Battlestar Galactica', id: 71173, year: 1978 }, { title: 'Battlestar Galactica', id: 73545, year: 2004 })
  assert.equal(await sameTitle('Battlestar.Galactica.2004.S01E01.1080p', { title: 'Battlestar Galactica', id: 73545, year: 2004 }, both), 'yes')
  assert.equal(await sameTitle('Battlestar.Galactica.1978.S01E01.1080p', { title: 'Battlestar Galactica', id: 73545, year: 2004 }, both), 'no')
  assert.equal(await sameTitle('Battlestar.Galactica.S01E01.1080p', { title: 'Battlestar Galactica', id: 73545, year: 2004 }, both), 'no')
})

test('a movie edition is looked up with its year when the name alone finds nothing', async () => {
  const SW: Titled = { title: 'Star Wars', id: 11, year: 1977 }
  const release = 'Star.Wars.A.New.Hope.Despecialized.1977.1080p.BluRay.x264-GRP'
  const asked: string[] = []
  const withYear = async (term: string) => { asked.push(term); return /1977/.test(term) ? [SW] : [] }
  assert.equal(await sameTitle(release, SW, withYear), 'yes')
  assert.deepEqual(asked, ['Star Wars A New Hope Despecialized', 'Star Wars A New Hope Despecialized 1977'])
  // No answer either way: our title and our year are enough, one of them isn't.
  assert.equal(await sameTitle(release, SW, answers()), 'yes')
  assert.equal(await sameTitle('Star.Wars.Holiday.Something.1978.1080p', SW, answers()), 'unsure')
  assert.equal(await sameTitle('It.Lives.Again.2017.1080p', { title: 'It', id: 346364, year: 2017 }, answers()), 'unsure')
  // The year finds the other film.
  assert.equal(await sameTitle('Star.Wars.The.Last.Jedi.2017.1080p', SW, async (t) => (/2017/.test(t) ? [{ title: 'Star Wars: The Last Jedi', id: 181808, year: 2017 }] : [])), 'no')
})

test('no answer from the database is not a no', async () => {
  assert.equal(await sameTitle('Harry.Potter.and.the.Philosophers.Stone.S01E01.1080p', HP, async () => { throw new Error('down') }), 'unsure')
  assert.equal(await sameTitle('Harry.Potter.and.the.Philosophers.Stone.S01E01.1080p', HP, answers()), 'unsure')
  assert.equal(await sameTitle('The.Office.US.S01E01.1080p', OFFICE, answers()), 'yes')
})
