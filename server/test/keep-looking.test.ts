// Keep looking (server/src/keepLooking.ts): what's still missing is searched for again, one title
// at a time and less often each time. Against a fake Radarr and Sonarr.

import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { after, before, test } from 'node:test'
import { KeepLooking } from '../src/keepLooking.ts'
import { listen } from './helpers.ts'
import { call, fakeJellyfin, finesse } from './peers.ts'

const DAY = 24 * 3600_000
const NOW = Date.parse('2026-12-26T00:00:00Z')
const ago = (days: number) => new Date(NOW - days * DAY).toISOString()
const db = {
  movies: [] as Record<string, unknown>[], series: [] as Record<string, unknown>[], episodes: {} as Record<string, Record<string, unknown>[]>,
  queue: [] as Record<string, unknown>[], free: 2e12, calls: [] as Record<string, unknown>[],
}
let server: Server
let jf: Awaited<ReturnType<typeof fakeJellyfin>>
let F: Awaited<ReturnType<typeof finesse>>
const fresh = () => { Object.assign(db, { movies: [], series: [], episodes: {}, queue: [], free: 2e12, calls: [] }); const k = new KeepLooking(F.settings); (k as unknown as { saved: unknown }).saved = { tries: {}, log: [] }; return k }

before(async () => {
  server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const url = req.url ?? ''
    if (req.method === 'POST') db.calls.push(JSON.parse(raw))
    const out = url.startsWith('/api/v3/movie') ? db.movies : url.startsWith('/api/v3/series') ? db.series : url.startsWith('/api/v3/episode') ? (db.episodes[url.split('seriesId=')[1]!] ?? []) : url.startsWith('/api/v3/queue') ? { records: db.queue } : url.startsWith('/api/v3/rootfolder') ? [{ freeSpace: db.free }] : {}
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out))
  })
  const url = await listen(server)
  jf = await fakeJellyfin('Home', [{ name: 'alex', token: 'k-admin', admin: true }], 'k-service')
  F = await finesse('kl', jf, 'k-service')
  F.settings.update((s) => { s.services.radarr = { url, apiKey: 'r' }; s.services.sonarr = { url, apiKey: 's' } })
})
after(() => { for (const s of [F.app, jf.server, server]) { s.closeAllConnections(); s.close() } })

const movie = (id: number, over = {}) => ({ id, title: `Film ${id}`, monitored: true, hasFile: false, isAvailable: true, lastSearchTime: ago(6), ...over })
const ep = (id: number, over = {}) => ({ id, seasonNumber: 1, episodeNumber: id, airDateUtc: ago(900), monitored: true, hasFile: false, lastSearchTime: ago(6), ...over })

test('a film that found nothing is searched for again, then less and less often', async () => {
  const k = fresh()
  db.movies = [movie(1)]
  assert.equal((await k.tick(NOW))?.title, 'Film 1')
  assert.deepEqual(db.calls, [{ name: 'MoviesSearch', movieIds: [1] }])
  const days: number[] = []
  for (let d = 1; d <= 100; d++) if (await k.tick(NOW + d * DAY)) days.push(d)
  assert.deepEqual(days, [7, 21, 51, 81])
})

test('what isn’t out, isn’t wanted, is here already or is downloading is left alone', async () => {
  const k = fresh()
  db.movies = [movie(1, { isAvailable: false }), movie(2, { monitored: false }), movie(3, { hasFile: true }), movie(4, { lastSearchTime: ago(1) }), movie(5)]
  db.queue = [{ movieId: 5 }]
  assert.equal(await k.tick(NOW), null)
})

test('a show’s season is asked for whole, or a few episodes by themselves; ones not aired are not', async () => {
  const k = fresh()
  db.series = [{ id: 7, title: 'Bear in the Big Blue House', monitored: true, seriesType: 'standard', statistics: { episodeCount: 6, episodeFileCount: 0 } }]
  db.episodes['7'] = [1, 2, 3, 4].map((n) => ep(n)).concat([ep(9, { seasonNumber: 2 }), ep(10, { seasonNumber: 3, airDateUtc: new Date(NOW + DAY).toISOString() })])
  await k.tick(NOW)
  await k.tick(NOW + 60_000)
  assert.equal(await k.tick(NOW + 120_000), null)
  assert.deepEqual(db.calls, [{ name: 'SeasonSearch', seriesId: 7, seasonNumber: 1 }, { name: 'EpisodeSearch', episodeIds: [9] }])
})

test('a daily show with a thousand episodes missing is asked for ten at a time', async () => {
  const k = fresh()
  db.series = [{ id: 8, title: 'Attack of the Show', monitored: true, seriesType: 'daily', statistics: { episodeCount: 1813, episodeFileCount: 0 } }]
  db.episodes['8'] = Array.from({ length: 1000 }, (_, i) => ep(i + 1))
  await k.tick(NOW)
  assert.equal((db.calls[0]!.episodeIds as number[]).length, 10)
})

test('new requests go before ones tried many times, a full disk stops it, and so does the switch', async () => {
  const k = fresh()
  db.movies = [movie(1), movie(2)]
  await k.tick(NOW)
  assert.equal((await k.tick(NOW + 8 * DAY))?.key, 'movie-2')
  db.free = 5e9
  assert.equal(await k.tick(NOW + 60 * DAY), null)
  db.free = 2e12
  const off = await call(F.url, 'PUT', '/api/downloads/auto', 'k-admin', { keepLooking: false })
  assert.equal(F.settings.get().downloads?.keepLooking, false, JSON.stringify(off))
  assert.equal(await k.tick(NOW + 60 * DAY), null)
  F.settings.update((s) => { s.downloads = { ...s.downloads, keepLooking: true } })
})
