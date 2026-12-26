// Download rescue: Finesse looks after downloads that get stuck, so nobody has to.
//
// Radarr, Sonarr and Lidarr already replace a download that *fails* outright. What they leave
// sitting in the queue for ever is everything else: a torrent with nobody to download from, a
// finished download that can't be added to the library, a release that turned out to be the
// wrong thing. Every few minutes the rescuer reads each app's queue, and when a download has been
// stuck for longer than its kind of problem deserves, it drops it, tells the app never to pick
// that release again, and has it search for another. The other way of downloading is a
// candidate like any other, so a dead torrent can come back from Usenet and the other way round.
//
// A finished download that's only stuck because of its *name* isn't thrown away: when the show
// database agrees it's the right title (sameTitle.ts), it's filed in the library as it is.
//
// It is careful:
//   • a problem only a person can fix (a full disk, a folder the app can't write to) is never
//     "fixed" by downloading something else: it's reported, with what to do;
//   • a title gets at most MAX_SWAPS automatic replacements a day, and MAX_SWAPS_LONG in two weeks,
//     then it waits until those are behind it and tries again (keepLooking.ts looks as well);
//   • nothing is touched before its waiting time is up (an hour for a stalled one unless
//     Settings says otherwise; a download that failed outright is replaced straight away), and
//     a download that starts moving again is forgotten.
//
// `diagnose` is pure (the rules, testable on their own); `DownloadRescue` is the loop, its small
// state file, and the API the app's Downloads page reads (GET/PUT /api/downloads/auto).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Auth } from './auth.ts'
import type { Endpoint, SettingsStore } from './config.ts'
import { ApiError, readJson, sendJson, type Router } from './http/core.ts'
import { joinUrl } from './http/proxy.ts'
import { logger } from './log.ts'
import { KeepLooking } from './keepLooking.ts'
import { positiveId } from './policy.ts'
import { sameTitle, wordsOf, nameOfRelease, type Titled } from './sameTitle.ts'

const log = logger('downloads')

export type RescueApp = 'radarr' | 'sonarr' | 'lidarr'
const APPS: { app: RescueApp; api: string; kind: 'movie' | 'series' | 'artist' }[] = [
  { app: 'radarr', api: '/api/v3', kind: 'movie' },
  { app: 'sonarr', api: '/api/v3', kind: 'series' },
  { app: 'lidarr', api: '/api/v1', kind: 'artist' },
]

/** One row of an app's download queue, as far as the rescuer reads it. */
export interface QueueRecord {
  id?: number
  downloadId?: string
  protocol?: string
  title?: string
  status?: string
  trackedDownloadStatus?: string
  trackedDownloadState?: string
  errorMessage?: string
  statusMessages?: { title?: string; messages?: string[] }[]
  size?: number
  sizeleft?: number
  movieId?: number
  seriesId?: number
  episodeId?: number
  artistId?: number
  albumId?: number
  movie?: { title?: string }
  series?: { title?: string }
  artist?: { artistName?: string }
}

export type Problem = 'stalled' | 'slow' | 'failed' | 'import' | 'not-needed' | 'needs-person'
export type Action = 'file' | 'swap' | 'drop' | 'report'

export interface Diagnosis {
  problem: Problem
  /** file: it's finished and fine, only its name doesn't match: put it in the library. swap: drop it, never pick that release again, search for another. drop: just take it out of
   *  the queue (the library already has something as good). report: only a person can fix it. */
  action: Action
  /** How long it may stay like this before the rescuer acts (ms). */
  waitMs: number
  /** The app's own words, for the log and for the page. */
  reason: string
}

const MIN = 60_000
const HOUR = 60 * MIN
/** Automatic replacements per title per day; after that it waits for the next day. */
export const MAX_SWAPS = 3
/** And per title in two weeks: whatever keeps coming back wrong won't come right by trying again. */
export const MAX_SWAPS_LONG = 8
const LONG = 14 * 24 * 60 * 60_000
/** Tries at filing one download before it's swapped for another copy after all, and how long that waits. */
const MAX_FILINGS = 2
const UNFILED_MS = 12 * 60 * 60_000
/** How far back a release is worth fetching again, and how many at once. */
const REFETCH_MS = 90 * 24 * 60 * 60_000
const MAX_REFETCH = 60
const REFETCH_ROUND = 2
/** SABnzbd's job ids: SABnzbd_nzo_x1y2z3 up to version 4, a UUID since 5. Nothing else may reach its
 *  delete command, where "all" and "completed" mean just that. */
export const SAB_ID = /^(?:SABnzbd_nzo_\w+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i
const REFETCH_TRIES = 4
/** A torrent that hasn't moved a byte for this long is as good as stalled. */
export const NO_PROGRESS_MS = 6 * HOUR
/** How long a stalled download gets before it's swapped, unless Settings says otherwise (minutes). */
export const DEFAULT_STALLED_MINUTES = 60
export const STALLED_MINUTES_RANGE = [15, 24 * 60] as const

const messagesOf = (r: QueueRecord): string[] => {
  const out: string[] = []
  if (typeof r.errorMessage === 'string' && r.errorMessage.trim()) out.push(r.errorMessage.trim())
  for (const m of Array.isArray(r.statusMessages) ? r.statusMessages.slice(0, 30) : []) {
    if (!m || typeof m !== 'object') continue
    const messages = (Array.isArray(m.messages) ? m.messages.slice(0, 30) : []).filter((x) => typeof x === 'string' && x.trim())
    if (messages.length) out.push(...messages.map((x) => x.trim()))
    else if (typeof m.title === 'string' && m.title.trim()) out.push(m.title.trim())
  }
  return out.map((message) => message.slice(0, 500))
}
const lower = (value: unknown) => typeof value === 'string' ? value.toLowerCase() : ''

// What only a person can put right: downloading something else would fail the same way.
const NEEDS_PERSON = /permission|access to the path|denied|read-only|disk (is )?full|not enough (free )?space|no space left|free space|does not exist|doesn'?t exist|not found on disk|remote path|path mapping|is not writable|not accessible|unable to connect|couldn'?t connect|authentication|unauthori[sz]ed|download client (is )?unavailable|root folder/i
// The library already has this, as good or better: nothing to replace, just clear it away.
const NOT_NEEDED = /not an upgrade|not a(n)? (quality|custom format) (revision )?upgrade|already (exists|imported|in (your|the) library)|has a better|existing file|same (file|size) /i
/** Finished, but the app only knows it by the search site's id tag, so it won't file it by itself. */
export const BY_ID = /matched to (series|movie) by id/i
const STALLED = /stalled|no connections|no seeds|no peers|downloading metadata|metadata (download|timed|timeout)|dead torrent|not seeded/i

/**
 * What's wrong with a queue row, if anything, and what to do about it after how long.
 * `noProgressMs`: how long its remaining size hasn't changed while it claims to be downloading.
 */
export function diagnose(r: QueueRecord, noProgressMs = 0, stalledMs = DEFAULT_STALLED_MINUTES * MIN): Diagnosis | null {
  const msgs = messagesOf(r)
  const text = msgs.join(' · ')
  const status = lower(r.status)
  const state = lower(r.trackedDownloadState)
  const tracked = lower(r.trackedDownloadStatus)
  const troubled = tracked === 'warning' || tracked === 'error' || status === 'warning' || status === 'failed' || state === 'importfailed' || state === 'importblocked' || state === 'failed' || state === 'failedpending'

  if (troubled && NEEDS_PERSON.test(text)) return { problem: 'needs-person', action: 'report', waitMs: 0, reason: msgs[0] ?? 'The app reported a problem it can’t get past by itself' }
  if (status === 'failed' || state === 'failed' || state === 'failedpending') return { problem: 'failed', action: 'swap', waitMs: 0, reason: msgs[0] ?? 'The download failed' }
  if (troubled && STALLED.test(text)) return { problem: 'stalled', action: 'swap', waitMs: stalledMs, reason: msgs[0]! }

  const finished = status === 'completed' || state === 'importpending' || state === 'importfailed' || state === 'importblocked' || state === 'importing'
  if (troubled && finished) {
    if (BY_ID.test(text)) return { problem: 'import', action: 'file', waitMs: 0, reason: msgs.find((m) => BY_ID.test(m))! }
    if (NOT_NEEDED.test(text)) return { problem: 'not-needed', action: 'drop', waitMs: 30 * MIN, reason: msgs[0]! }
    return { problem: 'import', action: 'swap', waitMs: HOUR, reason: msgs[0] ?? 'It downloaded but couldn’t be added to the library' }
  }
  // Any other warning while still downloading: give it longer, then try another.
  if (troubled) return { problem: 'stalled', action: 'swap', waitMs: stalledMs * 1.5, reason: msgs[0] ?? 'The download isn’t moving' }

  // No warning, but a torrent that says "downloading" and hasn't moved a byte in hours.
  if (lower(r.protocol) === 'torrent' && status === 'downloading' && typeof r.sizeleft === 'number' && r.sizeleft > 0 && noProgressMs >= NO_PROGRESS_MS) {
    return { problem: 'slow', action: 'swap', waitMs: 0, reason: 'Nothing has arrived for hours' }
  }
  return null
}

/** One thing the rescuer did (or decided it couldn't), newest first in the log. */
export interface RescueEvent {
  at: string
  /** `movie-12`, `series-4`, `artist-9`: the same keys the app's queue uses. */
  key: string
  title: string
  what: 'filed' | 'swapped' | 'dropped' | 'gave-up' | 'unblocked'
  problem: Problem
  reason: string
  via?: string
}

/** A stuck download the rescuer is watching. */
export interface RescueWatch {
  key: string
  title: string
  problem: Problem
  action: Action
  reason: string
  /** When the rescuer acts, if it will (ISO). */
  dueAt?: string
  /** Automatic replacements for this title in the last day. */
  swaps: number
  /** No more automatic replacements today. */
  exhausted: boolean
}

interface Saved {
  swaps: Record<string, number[]>
  log: RescueEvent[]
  /** Good downloads that 3.2.9 and 3.3.0 threw away for their name have been unblocked again. */
  healed?: boolean
  /** And those exact copies have been fetched again (REFETCH_ROUND when done; 3.3.2 left `true`, and
   *  SABnzbd had refused them). `tries` and `at`: what didn't start is tried again, a few times. */
  refetch?: { round: number; tries: number; at: number }
}

/** One file of a finished download, as the app reads it for a manual import. */
interface ImportFile {
  path?: string
  folderName?: string
  series?: { id?: number }
  movie?: { id?: number }
  episodes?: { id?: number }[]
  quality?: unknown
  languages?: unknown
  releaseGroup?: string
  indexerFlags?: number
  releaseType?: string
  rejections?: { reason?: string }[]
}

/** A show or movie as the apps describe it. */
interface Known { title?: string; year?: number; tvdbId?: number; tmdbId?: number; alternateTitles?: { title?: string }[] }
const asTitled = (k: Known | null | undefined): Titled | null => {
  const id = k?.tvdbId || k?.tmdbId
  if (!k || typeof k.title !== 'string' || !positiveId(id)) return null
  return { title: k.title, id, ...(k.year ? { year: k.year } : {}), alternates: (Array.isArray(k.alternateTitles) ? k.alternateTitles : []).map((a) => a?.title).filter((t): t is string => typeof t === 'string') }
}

const titleOf = (r: QueueRecord) => [r.movie?.title, r.series?.title, r.artist?.artistName, r.title]
  .find((t) => typeof t === 'string' && t.trim())?.slice(0, 200) ?? 'Unknown'
const queueKey = (r: QueueRecord) => typeof r.downloadId === 'string' && r.downloadId.length <= 200 && r.downloadId.trim() ? r.downloadId : String(r.id)
const QUEUE_LIMIT = 2000

export class DownloadRescue {
  private settings: SettingsStore
  private file: string
  private saved: Saved = { swaps: {}, log: [] }
  /** Per queue row: when it was first seen stuck, and its remaining size last time it changed. */
  private seen = new Map<string, { stuckSince?: number; problem?: Problem; left?: number; movedAt: number; filed?: number; filedAt?: number; notOurs?: boolean }>()
  private searches: { app: RescueApp; api: string; svc: Endpoint; command: object; attempts: number }[] = []
  private watching: RescueWatch[] = []
  private timer: NodeJS.Timeout | null = null
  private startup: NodeJS.Timeout | null = null
  private running = false
  lastRun: string | null = null

  constructor(settings: SettingsStore) {
    this.settings = settings
    this.file = join(settings.paths.configDir, 'download-rescue.json')
    try {
      if (existsSync(this.file)) {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Saved>
        const swaps = Object.entries(raw?.swaps ?? {}).filter(([key, list]) => /^(movie|series|artist)-\d+$/.test(key) && Array.isArray(list))
        this.saved = {
          swaps: Object.fromEntries(swaps.slice(-QUEUE_LIMIT).map(([key, list]) => [key, list.filter(Number.isFinite).slice(-MAX_SWAPS_LONG)])),
          log: Array.isArray(raw?.log) ? raw.log.filter((event) => event && typeof event.at === 'string').slice(0, 60) : [],
          ...(raw?.healed === true ? { healed: true } : {}),
          ...(raw?.refetch && [raw.refetch.round, raw.refetch.tries, raw.refetch.at].every(Number.isFinite) ? { refetch: raw.refetch } : {}),
        }
      }
    } catch {
      /* a broken state file only forgets the count of past swaps */
    }
  }

  get enabled(): boolean {
    return this.settings.get().downloads?.autoFix !== false
  }

  get stalledMinutes(): number {
    const n = this.settings.get().downloads?.stalledMinutes
    return typeof n === 'number' && n >= STALLED_MINUTES_RANGE[0] && n <= STALLED_MINUTES_RANGE[1] ? Math.round(n) : DEFAULT_STALLED_MINUTES
  }

  /** Which goes first when both are set up: the choice made in Finesse, Usenet otherwise. */
  get wanted(): 'usenet' | 'torrent' {
    return this.settings.get().downloads?.prefer === 'torrent' ? 'torrent' : 'usenet'
  }
  private orderCheckedAt = 0

  start(everyMs = 5 * MIN) {
    if (this.timer) return
    this.startup = setTimeout(() => void this.tick(), 90_000).unref()
    this.timer = setInterval(() => void this.tick(), everyMs)
    this.timer.unref()
  }

  stop() {
    if (this.startup) clearTimeout(this.startup)
    if (this.timer) clearInterval(this.timer)
    this.startup = this.timer = null
  }

  status() {
    return { enabled: this.enabled, stalledMinutes: this.stalledMinutes, lastRun: this.lastRun, maxSwaps: MAX_SWAPS, watching: this.watching, log: this.saved.log.slice(0, 30) }
  }

  private save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(this.saved), { mode: 0o600 })
      renameSync(tmp, this.file)
    } catch (e) {
      log.warn(`couldn't save download rescue's notes: ${(e as Error).message}`)
    }
  }

  /** Automatic replacements of a title in the last day, and in the last two weeks. */
  private swapsOf(key: string, now: number): { day: number; long: number } {
    const recent = (this.saved.swaps[key] ?? []).filter((t) => now - t < LONG)
    if (recent.length) this.saved.swaps[key] = recent
    else delete this.saved.swaps[key]
    return { day: recent.filter((t) => now - t < 24 * HOUR).length, long: recent.length }
  }

  private note(e: RescueEvent) {
    this.saved.log.unshift(e)
    this.saved.log.length = Math.min(this.saved.log.length, 60)
  }

  /** One pass over every app's queue. Safe to call any time; passes never overlap. */
  async tick(now = Date.now()): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      if (this.enabled) {
        const retry = this.searches.splice(0, 5)
        for (const work of retry) {
          const svc = this.settings.get().services[work.app]
          if (!this.enabled || !svc || svc.url !== work.svc.url || svc.apiKey !== work.svc.apiKey) continue
          try {
            await this.call(svc, work.api, 'POST', '/command', work.command)
          } catch {
            if (++work.attempts < 3) this.searches.push(work)
            else log.warn(`${work.app}: could not restart a rescued download's search`)
          }
        }
      }
      // With both ways of downloading set up, the apps try the chosen one first (Usenet unless
      // Finesse was told otherwise). Checked hourly; nothing is written when it's already so.
      const svcs = this.settings.get().services
      if (this.enabled && svcs.sabnzbd?.url && svcs.qbittorrent?.url && now - this.orderCheckedAt >= HOUR) {
        this.orderCheckedAt = now
        await this.setPreference(this.wanted).catch((e) => log.debug(`couldn't check which way of downloading goes first (${(e as Error).message})`))
      }
      const stalledMs = this.stalledMinutes * MIN
      const watching: RescueWatch[] = []
      const alive = new Set<string>()
      let changed = false
      for (const key of Object.keys(this.saved.swaps)) {
        if (!this.swapsOf(key, now).long) changed = true
      }
      if (this.enabled && !this.saved.healed && (await this.heal(now))) changed = true
      // 3.3.1 only searched for them, which often can't find the same copy again.
      else if (this.enabled && this.saved.healed && this.saved.refetch?.round !== REFETCH_ROUND && now - (this.saved.refetch?.at ?? 0) >= HOUR) {
        await this.refetchHealed(now)
        changed = true
      }
      for (const { app, api, kind } of APPS) {
        const svc = this.settings.get().services[app]
        if (!svc?.url || !svc.apiKey) continue
        let records: QueueRecord[]
        try {
          records = []
          for (let page = 1; page <= QUEUE_LIMIT / 500; page++) {
            const r = await this.call<{ records?: QueueRecord[]; totalRecords?: number }>(svc, api, 'GET', `/queue?page=${page}&pageSize=500&includeUnknownMovieItems=false`)
            if (!Array.isArray(r?.records) || r.records.length > 500) throw new Error('the app sent an invalid queue')
            if (typeof r.totalRecords === 'number' && r.totalRecords > QUEUE_LIMIT) throw new Error('the queue is too large for automatic recovery')
            records.push(...r.records.filter((row) => row && positiveId(row.id)))
            if (r.records.length < 500 || (typeof r.totalRecords === 'number' && page * 500 >= r.totalRecords)) break
            if (page * 500 >= QUEUE_LIMIT) throw new Error('the queue is too large for automatic recovery')
          }
        } catch (e) {
          log.debug(`${app}: couldn't read the queue (${(e as Error).message})`)
          for (const key of this.seen.keys()) if (key.startsWith(`${app}:`)) alive.add(key)
          continue
        }
        const downloads = new Map<string, QueueRecord[]>()
        for (const r of records) {
          const key = queueKey(r)
          const rows = downloads.get(key)
          if (rows) rows.push(r)
          else downloads.set(key, [r])
        }
        for (const [download, rows] of downloads) {
          // A pack can report different problems for different episodes. A storage or connection
          // problem on any row guards the whole download, regardless of upstream row order.
          const diagnoses = rows.map((row) => ({ row, diagnosis: diagnose(row, 0, stalledMs) }))
          const selected = diagnoses.find((entry) => entry.diagnosis?.action === 'report') ??
            diagnoses.find((entry) => entry.diagnosis?.action === 'file') ??
            diagnoses.find((entry) => entry.diagnosis?.action === 'swap') ??
            (diagnoses.every((entry) => entry.diagnosis?.action === 'drop') ? diagnoses[0] : undefined)
          const r = selected?.row ?? rows[0]!
          const refId = kind === 'movie' ? r.movieId : kind === 'series' ? r.seriesId : r.artistId
          if (!positiveId(refId)) continue
          const rowKey = `${app}:${download}`
          alive.add(rowKey)
          const s = this.seen.get(rowKey) ?? { movedAt: now }
          if (s.left !== r.sizeleft) {
            s.left = r.sizeleft
            s.movedAt = now
            s.stuckSince = undefined
          }
          let d = selected?.diagnosis ?? (diagnoses.every((entry) => !entry.diagnosis) ? diagnose(r, now - s.movedAt, stalledMs) : null)
          if (!d) {
            s.stuckSince = undefined
            this.seen.set(rowKey, s)
            continue
          }
          if (s.problem !== d.problem) s.stuckSince = undefined
          s.problem = d.problem
          s.stuckSince ??= now
          this.seen.set(rowKey, s)
          const key = `${kind}-${refId}`
          const title = titleOf(r)
          if (d.action === 'file') {
            // Copying a big file into the library takes a while: give it time before trying once more.
            if (s.filedAt !== undefined && now - s.filedAt < 45 * MIN) {
              this.seen.set(rowKey, s)
              watching.push({ key, title, problem: d.problem, action: 'file', reason: d.reason, swaps: 0, exhausted: false })
              continue
            }
            if ((s.filed ?? 0) >= MAX_FILINGS) d = { ...d, action: 'swap', waitMs: UNFILED_MS }
            else if (!this.enabled) d = { ...d, waitMs: 0 }
            else {
              const out = s.notOurs ? 'no' : await this.fileIt(svc, api, app, refId, rows).catch((e) => {
                log.warn(`${title}: couldn't file a finished download (${(e as Error).message})`)
                return 'unsure' as const
              })
              if (out === 'filed') {
                s.filed = (s.filed ?? 0) + 1
                s.filedAt = now
                this.note({ at: new Date(now).toISOString(), key, title, what: 'filed', problem: d.problem, reason: d.reason, via: r.protocol })
                log.info(`${title}: filed a finished download the app couldn't match by name`)
                changed = true
                continue
              }
              // Something else under this title's id: another copy, like any that can't be filed. No
              // answer from the show database: keep it a while longer, it may well be the right one.
              if (out === 'no') s.notOurs = true
              d = { ...d, action: 'swap', waitMs: out === 'no' ? HOUR : UNFILED_MS }
            }
          }
          const { day, long } = this.swapsOf(key, now)
          const swaps = day
          const exhausted = d.action === 'swap' && (day >= MAX_SWAPS || long >= MAX_SWAPS_LONG)
          const due = s.stuckSince + d.waitMs
          const willAct = this.enabled && d.action !== 'report' && !exhausted
          watching.push({ key, title, problem: d.problem, action: d.action, reason: d.reason, ...(willAct ? { dueAt: new Date(due).toISOString() } : {}), swaps, exhausted })
          if (!willAct || now < due) {
            if (exhausted && !this.saved.log.some((e) => e.key === key && e.what === 'gave-up' && now - Date.parse(e.at) < 24 * HOUR)) {
              this.note({ at: new Date(now).toISOString(), key, title, what: 'gave-up', problem: d.problem, reason: d.reason, via: r.protocol })
              changed = true
            }
            continue
          }
          try {
            const current = this.settings.get().services[app]
            if (!this.enabled || current?.url !== svc.url || current?.apiKey !== svc.apiKey) continue
            await this.act(svc, api, app, d.action, [r, ...rows.filter((row) => row !== r)])
            if (d.action === 'swap') (this.saved.swaps[key] ??= []).push(now)
            this.note({ at: new Date(now).toISOString(), key, title, what: d.action === 'swap' ? 'swapped' : 'dropped', problem: d.problem, reason: d.reason, via: r.protocol })
            log.info(`${title}: ${d.action === 'swap' ? 'replaced a stuck download' : 'cleared a download the library didn’t need'} (${d.problem})`)
            this.seen.delete(rowKey)
            watching.pop()
            changed = true
          } catch (e) {
            log.warn(`${title}: couldn't ${d.action} the stuck download (${(e as Error).message})`)
          }
        }
      }
      for (const k of this.seen.keys()) if (!alive.has(k)) this.seen.delete(k)
      this.watching = watching
      this.lastRun = new Date(now).toISOString()
      if (changed) this.save()
    } catch {
      log.warn('Download rescue could not finish its pass')
    } finally {
      this.running = false
    }
  }

  /** Put a finished download in the library, if it really is the title it was fetched for. */
  private async fileIt(svc: Endpoint, api: string, app: RescueApp, refId: number, rows: QueueRecord[]): Promise<'filed' | 'no' | 'unsure'> {
    const r = rows[0]!
    if (app === 'lidarr' || !r.downloadId) return 'no'
    const show = app === 'sonarr'
    const ours = asTitled(await this.call<Known>(svc, api, 'GET', `/${show ? 'series' : 'movie'}/${refId}`))
    if (!ours) return 'unsure'
    const same = await sameTitle(r.title ?? '', ours, (term) => this.lookup(svc, api, show, term))
    if (same !== 'yes') return same
    const files = await this.call<ImportFile[]>(svc, api, 'GET', `/manualimport?downloadId=${encodeURIComponent(r.downloadId)}&filterExistingFiles=true`)
    if (!Array.isArray(files)) return 'unsure'
    const wanted = new Set(rows.map((row) => row.episodeId).filter(positiveId))
    const good = files.filter((f) => {
      if (!f || typeof f.path !== 'string' || (f.rejections ?? []).some((x) => x?.reason && !BY_ID.test(x.reason))) return false
      const id = show ? f.series?.id : f.movie?.id
      if (id !== undefined && id !== refId) return false
      if (!show) return true
      const eps = (f.episodes ?? []).map((e) => e?.id).filter(positiveId)
      return eps.length > 0 && eps.every((id) => !wanted.size || wanted.has(id))
    })
    if (!good.length) return 'no'
    await this.call(svc, api, 'POST', '/command', {
      name: 'ManualImport',
      importMode: 'auto',
      files: good.map((f) => ({
        path: f.path, folderName: f.folderName, downloadId: r.downloadId, quality: f.quality, languages: f.languages, releaseGroup: f.releaseGroup, indexerFlags: f.indexerFlags ?? 0,
        ...(show ? { seriesId: refId, episodeIds: f.episodes!.map((e) => e.id), releaseType: f.releaseType } : { movieId: refId }),
      })),
    })
    return 'filed'
  }

  private async lookup(svc: Endpoint, api: string, show: boolean, term: string): Promise<Titled[]> {
    const found = await this.call<Known[]>(svc, api, 'GET', `/${show ? 'series' : 'movie'}/lookup?term=${encodeURIComponent(term)}`)
    return Array.isArray(found) ? found.map(asTitled).filter((t): t is Titled => t !== null) : []
  }

  /**
   * Once, after updating: 3.2.9 and 3.3.0 replaced finished downloads whose name didn't match, and
   * told the app never to pick those releases again. They were fine, so they're allowed again and
   * their episodes are searched for. True when it's done (or there was nothing to do).
   */
  private async heal(now: number): Promise<boolean> {
    let stopped = 0
    const victims = this.saved.log.filter((e) => e.what === 'swapped' && BY_ID.test(e.reason ?? ''))
    try {
      for (const { app, api, kind } of APPS) {
        if (app === 'lidarr') continue
        const mine = victims.filter((e) => e.key.startsWith(`${kind}-`))
        const svc = this.settings.get().services[app]
        if (!mine.length || !svc?.url || !svc.apiKey) continue
        // The notes only go back 60 actions; the same show's other releases have the same name.
        const names = new Set(mine.map((e) => `${e.key}|${wordsOf(nameOfRelease(e.title).name).join(' ')}`))
        const blocked: { id?: number; sourceTitle?: string; seriesId?: number; movieId?: number; episodeIds?: number[] }[] = []
        for (let page = 1; page <= 10; page++) {
          const got = await this.call<{ records?: typeof blocked }>(svc, api, 'GET', `/blocklist?page=${page}&pageSize=200&sortKey=date&sortDirection=descending`)
          const list = Array.isArray(got?.records) ? got.records : []
          blocked.push(...list)
          if (list.length < 200) break
        }
        const wrong = blocked.filter((b) => positiveId(b?.id) && names.has(`${kind}-${kind === 'movie' ? b.movieId : b.seriesId}|${wordsOf(nameOfRelease(b.sourceTitle ?? '').name).join(' ')}`))
        if (!wrong.length) continue
        await this.call(svc, api, 'DELETE', '/blocklist/bulk', { ids: wrong.map((b) => b.id) })
        for (const key of new Set(wrong.map((b) => `${kind}-${kind === 'movie' ? b.movieId : b.seriesId}`))) {
          delete this.saved.swaps[key]
          const of = wrong.filter((b) => `${kind}-${kind === 'movie' ? b.movieId : b.seriesId}` === key)
          this.note({ at: new Date(now).toISOString(), key, title: mine.find((e) => e.key === key)!.title, what: 'unblocked', problem: 'import', reason: `${of.length} good ${of.length === 1 ? 'copy' : 'copies'} blocked by mistake` })
          const refId = Number(key.split('-')[1])
          const episodeIds = [...new Set(of.flatMap((b) => b.episodeIds ?? []).filter(positiveId))].slice(0, 300)
          // The very same copies first; a search only for what that didn't bring back.
          const { got: again, failed } = await this.refetch(svc, api, app, refId, now).catch(() => ({ got: new Set<number>(), failed: 1 }))
          stopped += failed
          const command = kind === 'movie'
            ? again.has(refId) ? null : { name: 'MoviesSearch', movieIds: [refId] }
            : episodeIds.length ? { name: 'EpisodeSearch', episodeIds: (await this.missing(svc, api, episodeIds)).filter((id) => !again.has(id)) } : null
          if (command && (!('episodeIds' in command) || command.episodeIds!.length)) this.searches.push({ app, api, svc, command, attempts: 0 })
          log.info(`${key}: allowed ${of.length} good release${of.length === 1 ? '' : 's'} again that had been blocked for their name`)
        }
      }
      this.saved.healed = true
      this.saved.refetch = { round: stopped ? 0 : REFETCH_ROUND, tries: 1, at: now }
      return true
    } catch (e) {
      log.debug(`couldn't check for wrongly blocked releases yet (${(e as Error).message})`)
      return false
    }
  }

  /** For servers that already did `heal` (3.3.1), and for what didn't start the first time: fetch the
   *  copies it allowed again. Tried at most REFETCH_TRIES times, an hour apart. */
  private async refetchHealed(now: number): Promise<void> {
    const tries = (this.saved.refetch?.tries ?? 0) + 1
    let failed = 0
    try {
      for (const { app, api, kind } of APPS) {
        const svc = this.settings.get().services[app]
        if (app === 'lidarr' || !svc?.url || !svc.apiKey) continue
        const keys = new Set(this.saved.log.filter((e) => e.what === 'unblocked' && e.key.startsWith(`${kind}-`)).map((e) => e.key))
        for (const key of keys) failed += (await this.refetch(svc, api, app, Number(key.split('-')[1]), now)).failed
      }
    } catch (e) {
      failed++
      log.debug(`couldn't fetch the unblocked releases again yet (${(e as Error).message})`)
    }
    this.saved.refetch = { round: failed && tries < REFETCH_TRIES ? 0 : REFETCH_ROUND, tries, at: now }
  }

  /**
   * Hand the app the exact releases it fetched before for a title, from its own history, for what's
   * still missing. A search often can't find them again: they came from a site's feed, under another
   * name or in a section the app doesn't search for this kind of show. `got`: what's on its way
   * (episode ids, or the movie's id); `failed`: how many releases didn't start.
   */
  private async refetch(svc: Endpoint, api: string, app: RescueApp, refId: number, now: number): Promise<{ got: Set<number>; failed: number }> {
    const show = app === 'sonarr'
    const got = new Set<number>()
    const grabs = async () => {
      const list = await this.call<{ id?: number; sourceTitle?: string; date?: string; downloadId?: string; episodeId?: number; data?: Record<string, string | undefined> }[]>(
        svc, api, 'GET', show ? `/history/series?seriesId=${refId}&eventType=grabbed` : `/history/movie?movieId=${refId}&eventType=grabbed`)
      return Array.isArray(list) ? list : []
    }
    const history = await grabs()
    const past = history
      .filter((h) => typeof h?.sourceTitle === 'string' && /^https?:/.test(h.data?.downloadUrl ?? '') && /^id$/i.test((show ? h.data?.seriesMatchType : h.data?.movieMatchType) ?? '') && now - Date.parse(h.date ?? '') < REFETCH_MS)
      .sort((a, b) => Date.parse(b.date!) - Date.parse(a.date!))
    if (!past.length) return { got, failed: 0 }
    const known = await this.call<Known & { hasFile?: boolean; monitored?: boolean }>(svc, api, 'GET', `/${show ? 'series' : 'movie'}/${refId}`)
    const ours = asTitled(known)
    if (!ours || known.monitored === false || (!show && known.hasFile)) return { got, failed: 0 }
    const wanted = show ? new Set(await this.missing(svc, api, [...new Set(past.map((h) => h.episodeId).filter(positiveId))].slice(0, 300))) : new Set([refId])
    const queue = await this.call<{ records?: QueueRecord[] }>(svc, api, 'GET', '/queue?page=1&pageSize=500&includeUnknownMovieItems=false')
    for (const r of queue?.records ?? []) wanted.delete((show ? r.episodeId : r.movieId) ?? 0)
    const right = new Map<string, boolean>()
    const sent = new Set<string>()
    for (const h of past) {
      const target = show ? h.episodeId : refId
      if (!positiveId(target) || !wanted.has(target)) continue
      const title = h.sourceTitle!
      const { name, year } = nameOfRelease(title)
      const same = `${wordsOf(name).join(' ')}|${year ?? ''}`
      if (!right.has(same)) right.set(same, (await sameTitle(title, ours, (term) => this.lookup(svc, api, show, term))) === 'yes')
      if (!right.get(same)) continue
      wanted.delete(target)
      // A pack is one release over many episodes.
      if (sent.has(title)) continue
      if (sent.size >= MAX_REFETCH) break
      const d = h.data!
      sent.add(title)
      await this.forget(h.downloadId)
      try {
        await this.call(svc, api, 'POST', '/release/push', {
          title, downloadUrl: d.downloadUrl, protocol: d.protocol === '2' || /torrent/i.test(d.protocol ?? '') ? 'torrent' : 'usenet', publishDate: d.publishedDate ?? h.date,
          indexer: d.indexer, size: Number(d.size) || 0, ...(show ? { tvdbId: ours.id } : { tmdbId: ours.id }),
        })
      } catch {
        /* refused: a search may still find another */
      }
    }
    if (!sent.size) return { got, failed: 0 }
    // What really started: the app says "approved" even when the link turns out to be gone.
    const before = new Set(history.map((h) => h.id))
    const started = new Set<string>()
    for (const h of await grabs()) {
      const target = show ? h.episodeId : refId
      if (before.has(h.id) || !positiveId(target) || !sent.has(h.sourceTitle ?? '')) continue
      got.add(target)
      started.add(h.sourceTitle!)
    }
    if (started.size) {
      const title = known.title ?? past[0]!.sourceTitle!
      this.note({ at: new Date(now).toISOString(), key: `${show ? 'series' : 'movie'}-${refId}`, title, what: 'unblocked', problem: 'import', reason: `${started.size} good ${started.size === 1 ? 'copy is' : 'copies are'} being downloaded again` })
      log.info(`${title}: fetching ${started.size} good release${started.size === 1 ? '' : 's'} again`)
    }
    return { got, failed: sent.size - started.size }
  }

  /** SABnzbd turns down a release whose name is in its history, and an app's "remove" only moves it to
   *  the archive, which still counts: drop that one entry (its files are long gone; none are touched). */
  private async forget(downloadId: string | undefined): Promise<void> {
    const sab = this.settings.get().services.sabnzbd
    if (!sab?.url || !sab.apiKey || !SAB_ID.test(downloadId ?? '')) return
    const q = new URLSearchParams({ mode: 'history', name: 'delete', value: downloadId!, archive: '0', output: 'json', apikey: sab.apiKey })
    try {
      const r = await fetch(joinUrl(sab.url, '/api', `?${q}`), { signal: AbortSignal.timeout(10000), redirect: 'error' })
      await r.body?.cancel()
    } catch {
      /* it isn't answering: the app will say so too */
    }
  }

  /** Of these episodes, the ones the library doesn't have. */
  private async missing(svc: Endpoint, api: string, ids: number[]): Promise<number[]> {
    const eps = await this.call<{ id?: number; hasFile?: boolean; monitored?: boolean }[]>(svc, api, 'GET', `/episode?${ids.map((id) => `episodeIds=${id}`).join('&')}`)
    return (Array.isArray(eps) ? eps : []).filter((e) => positiveId(e?.id) && !e.hasFile && e.monitored !== false).map((e) => e.id!)
  }

  /** Take the download out (of the app and the download client) and, for a swap, never pick that
   *  release again and search for what it was fetching. */
  private async act(svc: Endpoint, api: string, app: RescueApp, action: Action, rows: QueueRecord[]) {
    const ids = [...new Set(rows.map((r) => r.id!).filter(Boolean))]
    const swap = action === 'swap'
    await this.call(svc, api, 'DELETE', `/queue/bulk?removeFromClient=true&blocklist=${swap}&skipRedownload=true`, { ids })
    if (!swap) return
    const uniq = (xs: (number | undefined)[]) => [...new Set(xs.filter(positiveId))]
    const command =
      app === 'radarr'
        ? { name: 'MoviesSearch', movieIds: uniq(rows.map((r) => r.movieId)) }
        : app === 'sonarr'
          ? uniq(rows.map((r) => r.episodeId)).length
            ? { name: 'EpisodeSearch', episodeIds: uniq(rows.map((r) => r.episodeId)) }
            : { name: 'SeriesSearch', seriesId: rows[0]!.seriesId }
          : uniq(rows.map((r) => r.albumId)).length
            ? { name: 'AlbumSearch', albumIds: uniq(rows.map((r) => r.albumId)) }
            : { name: 'ArtistSearch', artistId: rows[0]!.artistId }
    try {
      await this.call(svc, api, 'POST', '/command', command)
    } catch {
      if (this.searches.length < 100) this.searches.push({ app, api, svc, command, attempts: 0 })
      log.warn(`${app}: removal succeeded but its replacement search must be retried`)
    }
  }

  private async call<T>(svc: Endpoint, api: string, method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(joinUrl(svc.url!, `${api}${path.split('?')[0]}`, path.includes('?') ? `?${path.split('?')[1]}` : ''), {
      method,
      headers: { 'x-api-key': svc.apiKey!, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20000),
      redirect: 'error',
    })
    if (!r.ok) {
      await r.body?.cancel()
      throw new Error(`the app answered ${r.status}`)
    }
    if (method !== 'GET') {
      await r.body?.cancel().catch(() => {})
      return {} as T
    }
    const text = await r.text()
    return (text ? JSON.parse(text) : {}) as T
  }

  // ---------- Which way of downloading goes first ----------

  /** Usenet or torrents first, read from each app's own setting (its default delay profile). */
  async preference(): Promise<{ prefer: 'usenet' | 'torrent' | null; both: boolean }> {
    const s = this.settings.get().services
    const both = Boolean(s.sabnzbd?.url && s.qbittorrent?.url)
    for (const { app, api } of APPS) {
      const svc = s[app]
      if (!svc?.url || !svc.apiKey) continue
      try {
        const profiles = await this.call<{ id: number; preferredProtocol?: string; tags?: number[] }[]>(svc, api, 'GET', '/delayprofile')
        const p = Array.isArray(profiles) ? profiles.find((x) => x && (!x.tags || Array.isArray(x.tags) && !x.tags.length)) : undefined
        if (p?.preferredProtocol === 'usenet' || p?.preferredProtocol === 'torrent') return { prefer: both ? this.wanted : p.preferredProtocol, both }
      } catch {
        /* try the next app */
      }
    }
    return { prefer: null, both }
  }

  /** Sets which goes first in every app, keeping both switched on (the other is the backup). */
  async setPreference(prefer: 'usenet' | 'torrent'): Promise<void> {
    let done = 0
    let failed = false
    const both = Boolean(this.settings.get().services.sabnzbd?.url && this.settings.get().services.qbittorrent?.url)
    for (const { app, api } of APPS) {
      const svc = this.settings.get().services[app]
      if (!svc?.url || !svc.apiKey) continue
      try {
        const profiles = await this.call<Record<string, unknown>[]>(svc, api, 'GET', '/delayprofile')
        const p = Array.isArray(profiles) && profiles.find((x) => x && positiveId(x.id) && (!x.tags || Array.isArray(x.tags) && !x.tags.length))
        if (!p) { failed = true; continue }
        if (p.preferredProtocol !== prefer || (both && (p.enableUsenet !== true || p.enableTorrent !== true))) {
          await this.call(svc, api, 'PUT', `/delayprofile/${p.id}`, {
            ...p, preferredProtocol: prefer, ...(both ? { enableUsenet: true, enableTorrent: true } : {}),
          })
        }
        done++
      } catch {
        failed = true
      }
    }
    if (failed) throw new ApiError(502, 'Couldn’t update the preference in every download app. Check they’re running, then try again.')
    if (!done) throw new ApiError(503, 'No download apps are set up yet')
  }
}

export function registerDownloadRescue(router: Router, deps: { settings: SettingsStore; auth: Auth }): DownloadRescue & { looking: KeepLooking } {
  const { settings, auth } = deps
  const rescue = Object.assign(new DownloadRescue(settings), { looking: new KeepLooking(settings) })
  const status = async () => ({ ...rescue.status(), ...rescue.looking.status(), ...(await rescue.preference()) })

  // Anyone signed in: the Downloads page shows what Finesse is doing about a stuck download.
  router.get('/api/downloads/auto', async ({ req, res }) => {
    await auth.requireUser(req)
    sendJson(res, 200, await status())
  })

  router.put('/api/downloads/auto', async ({ req, res }) => {
    await auth.requireAdmin(req)
    const body = await readJson<{ enabled?: unknown; prefer?: unknown; stalledMinutes?: unknown; keepLooking?: unknown } | null>(req, 4096)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'Send download settings as an object')
    const mins = body.stalledMinutes
    if (mins !== undefined && !(typeof mins === 'number' && Number.isFinite(mins) && mins >= STALLED_MINUTES_RANGE[0] && mins <= STALLED_MINUTES_RANGE[1])) {
      throw new ApiError(400, `The wait is between ${STALLED_MINUTES_RANGE[0]} minutes and ${STALLED_MINUTES_RANGE[1] / 60} hours`)
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new ApiError(400, 'enabled is on or off')
    if (body.keepLooking !== undefined && typeof body.keepLooking !== 'boolean') throw new ApiError(400, 'keepLooking is on or off')
    if (body.prefer !== undefined && body.prefer !== 'usenet' && body.prefer !== 'torrent') throw new ApiError(400, 'prefer is usenet or torrent')
    if (body.prefer) {
      try {
        await rescue.setPreference(body.prefer)
      } catch (e) {
        if (e instanceof ApiError) throw e
        throw new ApiError(502, 'Couldn’t change that in the download apps. Check they’re running (Settings → Server), then try again.')
      }
    }
    if (typeof body.enabled === 'boolean' || body.prefer || typeof mins === 'number' || typeof body.keepLooking === 'boolean') {
      settings.update((s) => {
        s.downloads = {
          ...(s.downloads ?? {}),
          ...(typeof body.enabled === 'boolean' ? { autoFix: body.enabled } : {}),
          ...(body.prefer ? { prefer: body.prefer as 'usenet' | 'torrent' } : {}),
          ...(typeof mins === 'number' ? { stalledMinutes: Math.round(mins) } : {}),
          ...(typeof body.keepLooking === 'boolean' ? { keepLooking: body.keepLooking } : {}),
        }
      })
    }
    sendJson(res, 200, await status())
  })

  // Check now (the page's own Retry does the work itself; this is for after changing a setting).
  router.post('/api/downloads/auto/check', async ({ req, res }) => {
    await auth.requireAdmin(req)
    await rescue.tick()
    sendJson(res, 200, await status())
  })

  return rescue
}
