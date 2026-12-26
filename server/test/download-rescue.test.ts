// Download rescue (server/src/downloadRescue.ts): the rules for what counts as stuck and what
// to do about it, and the loop acting on a fake Sonarr: a stalled torrent is swapped once its
// wait is up, a problem only a person can fix is never swapped, and a title stops being swapped
// after three tries in a day.

import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { DownloadRescue, MAX_SWAPS, MAX_SWAPS_LONG, NO_PROGRESS_MS, SAB_ID, diagnose, type QueueRecord } from '../src/downloadRescue.ts'
import { listen } from './helpers.ts'
import { call, fakeJellyfin, finesse } from './peers.ts'

const HOUR = 3600_000
const warn = (msg: string, extra: Partial<QueueRecord> = {}): QueueRecord => ({ id: 1, status: 'downloading', trackedDownloadStatus: 'warning', protocol: 'torrent', sizeleft: 10, statusMessages: [{ title: 'x', messages: [msg] }], ...extra })

test('a healthy download is left alone', () => {
  assert.equal(diagnose({ id: 1, status: 'downloading', trackedDownloadStatus: 'ok', protocol: 'usenet', sizeleft: 5 }), null)
  assert.equal(diagnose({ id: 1, status: 'queued', protocol: 'torrent', sizeleft: 5 }), null)
  assert.equal(diagnose({ id: 1, status: 'completed', trackedDownloadState: 'importPending', trackedDownloadStatus: 'ok' }), null)
})

test('a stalled torrent is swapped after an hour, or the wait chosen in Settings', () => {
  const d = diagnose(warn('The download is stalled with no connections'))
  assert.deepEqual([d?.problem, d?.action, d?.waitMs], ['stalled', 'swap', HOUR])
  assert.equal(diagnose(warn('The download is stalled with no connections'), 0, 4 * HOUR)?.waitMs, 4 * HOUR)
})

test('a finished download that can’t be imported is swapped after an hour', () => {
  const d = diagnose(warn('One or more episodes expected in this release were not imported or missing from the release', { status: 'completed', trackedDownloadState: 'importBlocked' }))
  assert.deepEqual([d?.problem, d?.action, d?.waitMs], ['import', 'swap', HOUR])
})

test('something the library already has is cleared, not replaced', () => {
  const d = diagnose(warn('Not an upgrade for existing movie file(s)', { status: 'completed', trackedDownloadState: 'importFailed' }))
  assert.deepEqual([d?.problem, d?.action], ['not-needed', 'drop'])
})

test('what only a person can fix is reported, never swapped', () => {
  for (const msg of ['Access to the path "/data/media/tv" is denied', 'Not enough free space on /data', 'Remote path mapping is wrong', 'Import failed, path does not exist or is not accessible by Sonarr']) {
    const d = diagnose(warn(msg, { status: 'completed', trackedDownloadState: 'importFailed' }))
    assert.deepEqual([d?.problem, d?.action], ['needs-person', 'report'], msg)
  }
})

test('a failed download is swapped straight away', () => {
  const d = diagnose({ id: 1, status: 'failed', protocol: 'usenet', errorMessage: 'Aborted, cannot be completed' })
  assert.deepEqual([d?.problem, d?.action, d?.waitMs], ['failed', 'swap', 0])
})

test('a torrent that hasn’t moved for hours counts as stuck, a Usenet one doesn’t', () => {
  const quiet: QueueRecord = { id: 1, status: 'downloading', trackedDownloadStatus: 'ok', protocol: 'torrent', sizeleft: 5 }
  assert.equal(diagnose(quiet, NO_PROGRESS_MS - 1), null)
  assert.equal(diagnose(quiet, NO_PROGRESS_MS)?.problem, 'slow')
  assert.equal(diagnose({ ...quiet, protocol: 'usenet' }, NO_PROGRESS_MS * 2), null)
})

// ---------- The loop, against a fake Sonarr ----------

let sonarr: {
  url: string; server: Server; queue: QueueRecord[]; calls: { method: string; url: string; body: unknown }[]
  delay: Record<string, unknown>; malformedQueue: boolean; commandUnavailable: boolean
  series: Record<string, unknown>; found: Record<string, unknown>[] | null; files: Record<string, unknown>[]; blocklist: Record<string, unknown>[]
}
let jf: Awaited<ReturnType<typeof fakeJellyfin>>
let F: Awaited<ReturnType<typeof finesse>>
let rescue: DownloadRescue

before(async () => {
  const state = {
    queue: [] as QueueRecord[], calls: [] as { method: string; url: string; body: unknown }[],
    delay: { id: 1, enableUsenet: true, enableTorrent: true, preferredProtocol: 'usenet', tags: [] } as Record<string, unknown>,
    malformedQueue: false, commandUnavailable: false,
    series: {} as Record<string, unknown>, found: [] as Record<string, unknown>[] | null, files: [] as Record<string, unknown>[], blocklist: [] as Record<string, unknown>[],
  }
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const body = raw ? JSON.parse(raw) : null
    const url = req.url ?? ''
    if (req.method !== 'GET') state.calls.push({ method: req.method!, url, body })
    if (url.startsWith('/api/v3/queue?') && state.malformedQueue) return void res.end('{')
    if (url === '/api/v3/command' && state.commandUnavailable) return void res.writeHead(503).end()
    if (url.startsWith('/api/v3/series/lookup') && !state.found) return void res.writeHead(503).end()
    let out: unknown = {}
    if (url.startsWith('/api/v3/queue?')) out = { records: state.queue }
    else if (url.startsWith('/api/v3/queue/bulk')) state.queue = state.queue.filter((r) => !(body.ids as number[]).includes(r.id!))
    else if (url === '/api/v3/delayprofile') out = [state.delay]
    else if (url.startsWith('/api/v3/series/lookup')) out = state.found
    else if (/^\/api\/v3\/series\/\d+$/.test(url)) out = state.series
    else if (url.startsWith('/api/v3/manualimport?')) out = state.files
    else if (url.startsWith('/api/v3/blocklist?')) out = { records: state.blocklist }
    else if (url.startsWith('/api/v3/episode?')) out = [...url.matchAll(/episodeIds=(\d+)/g)].map((m) => ({ id: Number(m[1]), hasFile: m[1] === '903', monitored: true }))
    else if (url === '/api/v3/delayprofile/1' && req.method === 'PUT') state.delay = body
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(out))
  })
  sonarr = Object.assign(state, { url: await listen(server), server })
  jf = await fakeJellyfin('Home', [{ name: 'alex', token: 'd-admin', admin: true }, { name: 'robin', token: 'd-robin', admin: false }], 'd-service')
  F = await finesse('dd', jf, 'd-service')
  F.settings.update((s) => {
    s.services.sonarr = { url: sonarr.url, apiKey: 'sonarr-secret-key' }
  })
  rescue = new DownloadRescue(F.settings)
})
after(() => {
  for (const s of [F.app, jf.server, sonarr.server]) {
    s.closeAllConnections()
    s.close()
  }
})

const stalled = (id: number, episodeId: number): QueueRecord => ({ id, downloadId: `hash${id}`, protocol: 'torrent', status: 'downloading', trackedDownloadStatus: 'warning', seriesId: 7, episodeId, sizeleft: 100, series: { title: 'Firefly' }, statusMessages: [{ title: 'r', messages: ['The download is stalled with no connections'] }] })

test('a stalled torrent waits its hour, then is dropped, blocked and searched for again', async () => {
  sonarr.queue = [stalled(11, 501)]
  const t0 = Date.now()
  await rescue.tick(t0)
  assert.equal(sonarr.calls.length, 0, 'nothing happens before the wait is up')
  const w = rescue.status().watching[0]!
  assert.equal(w.key, 'series-7')
  assert.equal(w.title, 'Firefly')
  assert.equal(Date.parse(w.dueAt!), t0 + HOUR)

  await rescue.tick(t0 + HOUR + 1)
  assert.equal(sonarr.calls.length, 2)
  assert.match(sonarr.calls[0]!.url, /\/queue\/bulk\?removeFromClient=true&blocklist=true&skipRedownload=true/)
  assert.deepEqual(sonarr.calls[0]!.body, { ids: [11] })
  assert.deepEqual(sonarr.calls[1]!.body, { name: 'EpisodeSearch', episodeIds: [501] })
  const s = rescue.status()
  assert.equal(s.watching.length, 0)
  assert.deepEqual([s.log[0]!.what, s.log[0]!.key, s.log[0]!.problem, s.log[0]!.via], ['swapped', 'series-7', 'stalled', 'torrent'])
})

test('a download that starts moving again is forgotten', async () => {
  sonarr.calls.length = 0
  sonarr.queue = [stalled(12, 502)]
  const t0 = Date.now() + 10 * HOUR
  await rescue.tick(t0)
  sonarr.queue = [{ ...stalled(12, 502), trackedDownloadStatus: 'ok', statusMessages: [], sizeleft: 50 }]
  await rescue.tick(t0 + HOUR / 2)
  sonarr.queue = [stalled(12, 502)]
  await rescue.tick(t0 + HOUR + 5)
  assert.equal(sonarr.calls.length, 0, 'its wait started again when it stalled again')
  sonarr.queue = []
  await rescue.tick(t0 + 3 * HOUR)
})

test('a problem only a person can fix is never swapped', async () => {
  sonarr.calls.length = 0
  sonarr.queue = [{ id: 20, downloadId: 'h20', protocol: 'usenet', status: 'completed', trackedDownloadStatus: 'warning', trackedDownloadState: 'importFailed', seriesId: 8, episodeId: 600, series: { title: 'South Park' }, statusMessages: [{ title: 'r', messages: ['Access to the path "/data/media/tv" is denied'] }] }]
  const t0 = Date.now() + 40 * HOUR
  await rescue.tick(t0)
  await rescue.tick(t0 + 48 * HOUR)
  assert.equal(sonarr.calls.length, 0)
  const w = rescue.status().watching[0]!
  assert.deepEqual([w.problem, w.action, w.dueAt], ['needs-person', 'report', undefined])
  sonarr.queue = []
})

test(`after ${MAX_SWAPS} swaps in a day a title is left for a person`, async () => {
  sonarr.calls.length = 0
  const fresh = new DownloadRescue(F.settings)
  let now = Date.now() + 200 * HOUR
  for (let i = 0; i < MAX_SWAPS; i++) {
    sonarr.queue = [{ ...stalled(30 + i, 700), seriesId: 9 }]
    await fresh.tick(now)
    now += HOUR + 1
    await fresh.tick(now)
  }
  assert.equal(sonarr.calls.filter((c) => c.method === 'DELETE').length, MAX_SWAPS)
  sonarr.calls.length = 0
  sonarr.queue = [{ ...stalled(40, 700), seriesId: 9 }]
  await fresh.tick(now)
  await fresh.tick(now + 3 * HOUR)
  assert.equal(sonarr.calls.length, 0)
  const w = fresh.status().watching[0]!
  assert.deepEqual([w.exhausted, w.swaps, w.dueAt], [true, MAX_SWAPS, undefined])
  assert.equal(fresh.status().log[0]!.what, 'gave-up')
  sonarr.queue = []
})

test('switched off, it watches but doesn’t act', async () => {
  sonarr.calls.length = 0
  F.settings.update((s) => {
    s.downloads = { autoFix: false }
  })
  const off = new DownloadRescue(F.settings)
  sonarr.queue = [{ ...stalled(50, 800), seriesId: 10 }]
  const t0 = Date.now() + 400 * HOUR
  await off.tick(t0)
  await off.tick(t0 + 5 * HOUR)
  assert.equal(sonarr.calls.length, 0)
  assert.equal(off.status().watching[0]!.dueAt, undefined)
  F.settings.update((s) => {
    s.downloads = { autoFix: true }
  })
  sonarr.queue = []
})

test('the page can read it; only an admin can change it, and the order is set in the app', async () => {
  const r = await call(F.url, 'GET', '/api/downloads/auto', 'd-robin')
  assert.equal(r.status, 200, r.text)
  assert.deepEqual([r.data.enabled, r.data.prefer, r.data.maxSwaps, r.data.stalledMinutes], [true, 'usenet', MAX_SWAPS, 60])
  assert.equal((await call(F.url, 'GET', '/api/downloads/auto')).status, 401)
  assert.equal((await call(F.url, 'PUT', '/api/downloads/auto', 'd-robin', { enabled: false })).status, 403)
  assert.equal((await call(F.url, 'PUT', '/api/downloads/auto', 'd-admin', { prefer: 'carrier pigeon' })).status, 400)

  assert.equal((await call(F.url, 'PUT', '/api/downloads/auto', 'd-admin', { stalledMinutes: 2 })).status, 400)

  const p = await call(F.url, 'PUT', '/api/downloads/auto', 'd-admin', { prefer: 'torrent', enabled: false, stalledMinutes: 240 })
  assert.equal(p.status, 200, p.text)
  assert.deepEqual([p.data.enabled, p.data.prefer, p.data.stalledMinutes], [false, 'torrent', 240])
  assert.deepEqual([F.settings.get().downloads?.prefer, F.settings.get().downloads?.stalledMinutes], ['torrent', 240])
  assert.equal(sonarr.delay.preferredProtocol, 'torrent')
  assert.equal(F.settings.get().downloads?.autoFix, false)
  assert.ok(!p.text.includes('sonarr-secret-key'))
})

test('a torrent that fails outright is replaced on the next look, with nobody asked', async () => {
  sonarr.calls.length = 0
  F.settings.update((s) => {
    s.downloads = { autoFix: true }
  })
  const quick = new DownloadRescue(F.settings)
  sonarr.queue = [{ id: 60, downloadId: 'h60', protocol: 'torrent', status: 'failed', seriesId: 11, episodeId: 950, series: { title: 'Deep Field' }, errorMessage: 'The torrent was removed' }]
  await quick.tick(Date.now() + 900 * HOUR)
  assert.deepEqual(sonarr.calls.map((c) => c.method), ['DELETE', 'POST'])
  assert.deepEqual(sonarr.calls[1]!.body, { name: 'EpisodeSearch', episodeIds: [950] })
  sonarr.queue = []
})

test('with Usenet and torrents both set up, the apps are kept on Usenet first unless Finesse was told otherwise', async () => {
  sonarr.calls.length = 0
  sonarr.delay.preferredProtocol = 'torrent'
  F.settings.update((s) => {
    s.services.sabnzbd = { url: 'http://sab.invalid', apiKey: 'k' }
    s.services.qbittorrent = { url: 'http://qbit.invalid', username: 'a', password: 'b' }
    s.downloads = { autoFix: true }
  })
  const both = new DownloadRescue(F.settings)
  const t0 = Date.now() + 1200 * HOUR
  await both.tick(t0)
  assert.equal(sonarr.delay.preferredProtocol, 'usenet')
  assert.equal(sonarr.calls.filter((c) => c.method === 'PUT').length, 1)
  await both.tick(t0 + 2 * HOUR)
  assert.equal(sonarr.calls.filter((c) => c.method === 'PUT').length, 1, 'already so: nothing written again')
  F.settings.update((s) => {
    s.downloads = { autoFix: true, prefer: 'torrent' }
  })
  await both.tick(t0 + 4 * HOUR)
  assert.equal(sonarr.delay.preferredProtocol, 'torrent')
})

test('a malformed row cannot fail the pass or hide a storage problem elsewhere in the same pack', async () => {
  const fresh = new DownloadRescue(F.settings)
  sonarr.calls.length = 0
  const bad = { id: 710, seriesId: 12, status: null, statusMessages: [null] } as unknown as QueueRecord
  const failed = { ...stalled(711, 701), downloadId: 'same-pack', seriesId: 12, status: 'failed' }
  const blocked = { ...stalled(712, 702), downloadId: 'same-pack', seriesId: 12, errorMessage: 'No space left on device' }
  sonarr.queue = [bad, failed, blocked]
  await fresh.tick(Date.now() + 1500 * HOUR)
  assert.equal(sonarr.calls.some((c) => c.method === 'DELETE'), false)
  assert.equal(fresh.status().watching.find((r) => r.key === 'series-12')?.action, 'report')
  sonarr.queue = []
})

test('a bad queue reply preserves its wait and a failed replacement search retries without removing twice', async () => {
  const fresh = new DownloadRescue(F.settings)
  const now = Date.now() + 1600 * HOUR
  sonarr.calls.length = 0
  sonarr.queue = [{ ...stalled(720, 703), seriesId: 13 }]
  await fresh.tick(now)
  sonarr.malformedQueue = true
  await fresh.tick(now + HOUR / 2)
  sonarr.malformedQueue = false
  sonarr.commandUnavailable = true
  await fresh.tick(now + HOUR + 1)
  assert.deepEqual(sonarr.calls.map((c) => c.method), ['DELETE', 'POST'])
  sonarr.commandUnavailable = false
  await fresh.tick(now + 2 * HOUR)
  assert.deepEqual(sonarr.calls.map((c) => c.method), ['DELETE', 'POST', 'POST'])
})

// ---------- Finished, but the app doesn't know it by that name ----------

const BY_ID_TEXT = 'Found matching series via grab history, but release was matched to series by ID. Automatic import is not possible. See the FAQ for details.'
const HP = { id: 230, title: 'Harry Potter', tvdbId: 433637, year: 2026, alternateTitles: [] }
const named = (id: number, title = 'Harry.Potter.and.the.Philosophers.Stone.S01E01.1080p.AMZN.WEB-DL-GORiOT'): QueueRecord => ({
  id, downloadId: `sab${id}`, protocol: 'usenet', status: 'completed', trackedDownloadStatus: 'warning', trackedDownloadState: 'importBlocked', seriesId: 230, episodeId: 901, sizeleft: 0, title, statusMessages: [{ title, messages: [BY_ID_TEXT] }],
})
const file = (over: Record<string, unknown> = {}) => ({ path: '/data/Downloads/complete/hp/hp.mkv', folderName: 'hp', series: { id: 230 }, episodes: [{ id: 901 }], quality: { quality: { id: 3 } }, languages: [{ id: 1 }], releaseGroup: 'GORiOT', indexerFlags: 0, releaseType: 'singleEpisode', rejections: [], ...over })
const quiet = () => { sonarr.calls.length = 0; sonarr.series = HP; sonarr.found = [HP]; sonarr.files = [file()] }

test('a good download with another of the show’s names is filed, not thrown away', async () => {
  quiet()
  const r = new DownloadRescue(F.settings)
  sonarr.queue = [named(60)]
  const t0 = Date.now() + 1000 * HOUR
  await r.tick(t0)
  assert.equal(sonarr.calls.length, 1)
  assert.equal(sonarr.calls[0]!.url, '/api/v3/command')
  const body = sonarr.calls[0]!.body as { name: string; importMode: string; files: Record<string, unknown>[] }
  assert.deepEqual([body.name, body.importMode, body.files.length], ['ManualImport', 'auto', 1])
  assert.deepEqual([body.files[0]!.seriesId, body.files[0]!.episodeIds, body.files[0]!.downloadId, body.files[0]!.path], [230, [901], 'sab60', '/data/Downloads/complete/hp/hp.mkv'])
  assert.deepEqual([r.status().log[0]!.what, r.status().log[0]!.key], ['filed', 'series-230'])
  // It's still copying: nothing is done twice.
  await r.tick(t0 + 5 * 60_000)
  assert.equal(sonarr.calls.length, 1)
  sonarr.queue = []
  await r.tick(t0 + 10 * 60_000)
  assert.equal(r.status().watching.length, 0)
})

test('filing that doesn’t work is tried once more, and half a day later another copy is fetched', async () => {
  quiet()
  const r = new DownloadRescue(F.settings)
  sonarr.queue = [named(61)]
  let now = Date.now() + 1100 * HOUR
  for (let i = 0; i < 12; i++) { await r.tick(now); now += HOUR }
  assert.deepEqual(sonarr.calls.map((c) => (c.body as { name?: string }).name), ['ManualImport', 'ManualImport'])
  assert.deepEqual([r.status().watching[0]!.action, Boolean(r.status().watching[0]!.dueAt)], ['swap', true])
  await r.tick(now)
  assert.match(sonarr.calls[2]!.url, /blocklist=true/)
  assert.equal((sonarr.calls[3]!.body as { name: string }).name, 'EpisodeSearch')
  sonarr.queue = []
})

test('another show that came under this one’s id is swapped as before', async () => {
  quiet()
  sonarr.found = [{ title: 'Potter Puppet Pals', tvdbId: 5, year: 2003 }]
  const r = new DownloadRescue(F.settings)
  sonarr.queue = [named(62, 'Potter.Puppet.Pals.S01E01.1080p')]
  const t0 = Date.now() + 1300 * HOUR
  await r.tick(t0)
  assert.equal(sonarr.calls.length, 0)
  await r.tick(t0 + HOUR + 1)
  assert.match(sonarr.calls[0]!.url, /queue\/bulk\?removeFromClient=true&blocklist=true/)
})

test('with the show database down it’s kept, and filed when it answers', async () => {
  quiet()
  sonarr.found = null
  const r = new DownloadRescue(F.settings)
  sonarr.queue = [named(63)]
  const t0 = Date.now() + 1400 * HOUR
  await r.tick(t0)
  await r.tick(t0 + 3 * HOUR)
  assert.equal(sonarr.calls.length, 0)
  sonarr.found = [HP]
  await r.tick(t0 + 4 * HOUR)
  assert.equal((sonarr.calls[0]!.body as { name: string }).name, 'ManualImport')
  sonarr.queue = []
})

test('a file the app has another reason to refuse, or for another episode, isn’t forced in', async () => {
  for (const bad of [file({ rejections: [{ reason: 'Sample' }] }), file({ episodes: [{ id: 555 }] }), file({ series: { id: 4 } }), file({ episodes: [] })]) {
    quiet()
    sonarr.files = [bad]
    sonarr.queue = [named(64)]
    await new DownloadRescue(F.settings).tick(Date.now() + 1500 * HOUR)
    assert.equal(sonarr.calls.length, 0)
  }
  sonarr.queue = []
})

test(`a title that keeps coming back wrong stops after ${MAX_SWAPS_LONG} swaps in two weeks`, async () => {
  sonarr.calls.length = 0
  const r = new DownloadRescue(F.settings)
  let now = Date.now() + 3000 * HOUR
  for (let i = 0; i < 12 * 24; i++) {
    sonarr.queue = [{ ...stalled(2000 + sonarr.calls.length, 700), seriesId: 77 }]
    await r.tick(now)
    now += HOUR
  }
  assert.equal(sonarr.calls.filter((c) => c.method === 'DELETE').length, MAX_SWAPS_LONG)
  sonarr.queue = []
})

test('copies the last version blocked for their name are allowed again, once, and searched for', async () => {
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const at = new Date().toISOString()
  const t = (n: number) => `The.Super.Dimension.Fortress.Macross.1982.S01E${n}.1080p.BluRay.Dual-Audio`
  writeFileSync(join(F.settings.paths.configDir, 'download-rescue.json'), JSON.stringify({ swaps: { 'series-106': [Date.now()] }, log: [{ at, key: 'series-106', title: t(36), what: 'swapped', problem: 'import', reason: BY_ID_TEXT }] }))
  sonarr.calls.length = 0
  sonarr.queue = []
  sonarr.blocklist = [
    { id: 1, seriesId: 106, episodeIds: [901], sourceTitle: t(36) },
    { id: 2, seriesId: 106, episodeIds: [902], sourceTitle: t(12) },
    { id: 3, seriesId: 106, episodeIds: [903], sourceTitle: t(13) },
    { id: 4, seriesId: 106, episodeIds: [904], sourceTitle: 'Macross.S01E04.CAM-BAD' },
    { id: 5, seriesId: 9, episodeIds: [905], sourceTitle: t(36) },
  ]
  const r = new DownloadRescue(F.settings)
  await r.tick(Date.now())
  assert.match(sonarr.calls[0]!.url, /blocklist\/bulk/)
  assert.deepEqual(sonarr.calls[0]!.body, { ids: [1, 2, 3] })
  assert.deepEqual([r.status().log[0]!.what, r.status().log[0]!.reason], ['unblocked', '3 good copies blocked by mistake'])
  await r.tick(Date.now() + HOUR)
  assert.deepEqual(sonarr.calls[1]!.body, { name: 'EpisodeSearch', episodeIds: [901, 902] }, 'only what the library still misses')
  await new DownloadRescue(F.settings).tick(Date.now() + 2 * HOUR)
  assert.equal(sonarr.calls.length, 2, 'once is enough')
})

// ---------- Movies: the same, against a fake Radarr ----------

test('a movie under another name is filed too; another movie under its id is swapped', async () => {
  const movie = { id: 5, title: 'Star Wars', tmdbId: 11, year: 1977, alternateTitles: [] }
  const queue: QueueRecord[] = []
  const calls: { method: string; url: string; body: { name?: string; files?: Record<string, unknown>[]; movieIds?: number[] } | null }[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const url = req.url ?? ''
    if (req.method !== 'GET') calls.push({ method: req.method!, url, body: raw ? JSON.parse(raw) : null })
    let out: unknown = {}
    if (url.startsWith('/api/v3/queue?')) out = { records: queue }
    else if (url.startsWith('/api/v3/movie/lookup')) out = /last/i.test(url) ? [{ title: 'Star Wars: The Last Jedi', tmdbId: 181808, year: 2017 }, movie] : [movie]
    else if (url === '/api/v3/movie/5') out = movie
    else if (url.startsWith('/api/v3/manualimport?')) out = [{ path: '/data/sw.mkv', folderName: 'sw', movie: { id: 5 }, quality: { quality: { id: 7 } }, languages: [{ id: 1 }], releaseGroup: 'LAB', rejections: [] }]
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(out))
  })
  const url = await listen(server)
  const settings = { paths: F.settings.paths, get: () => ({ services: { radarr: { url, apiKey: 'k' } }, downloads: {} }) } as unknown as typeof F.settings
  const row = (id: number, title: string): QueueRecord => ({
    id, downloadId: `sab${id}`, protocol: 'usenet', status: 'completed', trackedDownloadStatus: 'warning', trackedDownloadState: 'importBlocked', movieId: 5, sizeleft: 0, title,
    statusMessages: [{ title, messages: ['Found matching movie via grab history, but release was matched to movie by ID. Automatic import is not possible.'] }],
  })
  try {
    const r = new DownloadRescue(settings)
    const t0 = Date.now() + 5000 * HOUR
    queue.push(row(1, 'Star.Wars.A.New.Hope.Despecialized.1977.1080p.BluRay.x264-LAB'))
    await r.tick(t0)
    assert.deepEqual([calls.length, calls[0]!.body?.name, calls[0]!.body?.files?.[0]?.movieId, calls[0]!.body?.files?.[0]?.path], [1, 'ManualImport', 5, '/data/sw.mkv'])
    queue.splice(0, 1, row(2, 'Star.Wars.The.Last.Jedi.2017.1080p.BluRay.x264-LAB'))
    await r.tick(t0 + HOUR)
    assert.equal(calls.length, 1)
    await r.tick(t0 + 2 * HOUR + 1)
    assert.match(calls[1]!.url, /queue\/bulk\?removeFromClient=true&blocklist=true/)
    assert.deepEqual([calls[2]!.body?.name, calls[2]!.body?.movieIds], ['MoviesSearch', [5]])
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

// ---------- Fetching the unblocked copies again ----------

test('the very same copies are fetched again from history; SABnzbd forgets just those, and a dead link is given up on', async () => {
  const MACROSS = { id: 106, title: 'Macross', tvdbId: 73038, year: 1982, monitored: true, alternateTitles: [] }
  const name = (e: number) => `The.Super.Dimension.Fortress.Macross.1982.S01E0${e}.1080p.BluRay.x264`
  const day = (n: number) => new Date(Date.now() - n * 24 * HOUR).toISOString()
  const grab = (id: number, episodeId: number, sourceTitle: string, over: Record<string, string> = {}, ago = 18) => ({
    id, episodeId, sourceTitle, downloadId: id === 1 ? '243b80f2-bf47-425f-a8d6-fa26a3ac43dc' : `SABnzbd_nzo_${id}`, date: day(ago), data: { seriesMatchType: 'Id', downloadUrl: `http://site.invalid/${id}`, protocol: '1', indexer: 'Site', size: '9', publishedDate: day(18), ...over },
  })
  const history = [
    grab(1, 1, name(1)), grab(2, 2, name(2)), // 2 is in the library by now
    grab(3, 3, name(3)), // its link has gone: "approved", and nothing starts
    grab(4, 4, 'Macross.Frontier.S01E04.1080p.BluRay.x264'),
    grab(5, 5, name(5), { seriesMatchType: 'Title' }), grab(6, 6, name(6), {}, 200), grab(7, 7, name(7)), // 7 is downloading already
  ]
  const pushed: Record<string, unknown>[] = []
  const forgotten: string[] = []
  const queue = [{ id: 70, episodeId: 7, seriesId: 106, status: 'downloading', trackedDownloadStatus: 'ok', sizeleft: 5 }]
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const url = req.url ?? ''
    let out: unknown = {}
    if (url.startsWith('/sab/api?')) {
      const q = new URL(url, 'http://x').searchParams
      assert.deepEqual([q.get('mode'), q.get('name'), q.get('archive'), q.get('del_files')], ['history', 'delete', '0', null])
      forgotten.push(q.get('value')!)
    } else if (url.startsWith('/api/v3/history/series?')) out = history
    else if (url === '/api/v3/series/106') out = MACROSS
    else if (url.startsWith('/api/v3/series/lookup')) out = /Frontier/i.test(url) ? [{ title: 'Macross Frontier', tvdbId: 81178, year: 2008 }, MACROSS] : [MACROSS]
    else if (url.startsWith('/api/v3/episode?')) out = [...url.matchAll(/episodeIds=(\d+)/g)].map((m) => ({ id: Number(m[1]), hasFile: m[1] === '2', monitored: true }))
    else if (url.startsWith('/api/v3/queue?')) out = { records: queue }
    else if (url === '/api/v3/release/push') {
      const b = JSON.parse(raw) as Record<string, unknown>
      pushed.push(b)
      if (b.title !== name(3)) {
        history.push(grab(100 + pushed.length, 1, String(b.title), {}, 0))
        queue.push({ ...queue[0]!, id: 71, episodeId: 1 })
      }
      out = [{ approved: true }]
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(out))
  })
  const url = await listen(server)
  const configDir = mkdtempSync(join(tmpdir(), 'refetch-'))
  // A server that already cleared the blocks in 3.3.1.
  writeFileSync(join(configDir, 'download-rescue.json'), JSON.stringify({ swaps: {}, healed: true, log: [{ at: day(0), key: 'series-106', title: name(1), what: 'unblocked', problem: 'import', reason: 'x' }] }))
  const settings = { paths: { ...F.settings.paths, configDir }, get: () => ({ services: { sonarr: { url, apiKey: 'k' }, sabnzbd: { url: `${url}/sab`, apiKey: 's' } }, downloads: {} }) } as unknown as typeof F.settings
  try {
    const r = new DownloadRescue(settings)
    await r.tick()
    assert.deepEqual(forgotten, ['243b80f2-bf47-425f-a8d6-fa26a3ac43dc', 'SABnzbd_nzo_3'])
    assert.deepEqual(pushed.map((p) => p.title), [name(1), name(3)])
    assert.deepEqual([pushed[0]!.downloadUrl, pushed[0]!.protocol, pushed[0]!.tvdbId], ['http://site.invalid/1', 'usenet', 73038])
    assert.deepEqual([r.status().log[0]!.what, r.status().log[0]!.title, r.status().log[0]!.reason], ['unblocked', 'Macross', '1 good copy is being downloaded again'])
    // What didn't start is tried again an hour later, across restarts, and then left to the searches.
    await r.tick(Date.now() + HOUR / 2)
    assert.equal(pushed.length, 2)
    for (let h = 2; h < 12; h += 2) await new DownloadRescue(settings).tick(Date.now() + h * HOUR)
    assert.deepEqual(pushed.slice(2).map((p) => p.title), [name(3), name(3), name(3)])
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('only one job’s id ever reaches SABnzbd’s delete, in the old form and the new', () => {
  for (const id of ['SABnzbd_nzo_abc123', '243b80f2-bf47-425f-a8d6-fa26a3ac43dc']) assert.match(id, SAB_ID)
  for (const id of ['', 'all', 'completed', 'failed', 'hash11', '243b80f2-bf47-425f-a8d6-fa26a3ac43dc,all', 'SABnzbd_nzo_a,SABnzbd_nzo_b', '08ada5a7a6183aae1e09d831df6748d566095a10']) assert.doesNotMatch(id, SAB_ID, id)
})
