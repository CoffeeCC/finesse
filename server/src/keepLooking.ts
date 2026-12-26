// Keep looking: a request that found nothing is searched for again, now and then.
//
// Radarr and Sonarr search once, when a title is requested. After that they only notice *new*
// posts, so an older show or film that wasn't there that day waits for ever, even when a copy has
// been on a search site for weeks. This asks again: one title at a time, at most every half hour,
// and less often each time it comes up empty (3 days, a week, two weeks, then monthly), so the
// search sites are never flooded. Something not out yet, already downloading, or switched off in
// the app is left alone.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Endpoint, SettingsStore } from './config.ts'
import { joinUrl } from './http/proxy.ts'
import { logger } from './log.ts'
import { positiveId } from './policy.ts'

const log = logger('downloads')
const DAY = 24 * 3600_000
/** How long to wait after each search that found nothing. */
export const WAITS_DAYS = [3, 7, 14, 30]
/** Episodes asked for one by one at a time (a daily show or an anime is searched per episode). */
const FEW = 10
/** Less room than this in the library: don't go looking for more. */
const MIN_FREE = 20e9

interface Movie { id?: number; title?: string; monitored?: boolean; hasFile?: boolean; isAvailable?: boolean; lastSearchTime?: string; added?: string }
interface Series { id?: number; title?: string; monitored?: boolean; seriesType?: string; statistics?: { episodeCount?: number; episodeFileCount?: number } }
interface Episode { id?: number; seasonNumber?: number; episodeNumber?: number; airDateUtc?: string; monitored?: boolean; hasFile?: boolean; lastSearchTime?: string }

export interface Looked { at: string; key: string; title: string }
interface Saved { tries: Record<string, { n: number; at: number }>; log: Looked[] }

const time = (iso: string | undefined) => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : 0 }

export class KeepLooking {
  private settings: SettingsStore
  private file: string
  private saved: Saved = { tries: {}, log: [] }
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(settings: SettingsStore) {
    this.settings = settings
    this.file = join(settings.paths.configDir, 'keep-looking.json')
    try {
      if (existsSync(this.file)) {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Saved>
        const tries = Object.entries(raw?.tries ?? {}).filter(([, t]) => t && Number.isInteger(t.n) && Number.isFinite(t.at))
        this.saved = { tries: Object.fromEntries(tries.slice(-5000)), log: Array.isArray(raw?.log) ? raw.log.filter((l) => l && typeof l.title === 'string').slice(0, 30) : [] }
      }
    } catch {
      /* a broken file only forgets how often each title was tried */
    }
  }

  get enabled(): boolean {
    return this.settings.get().downloads?.keepLooking !== false
  }

  status() {
    return { keepLooking: this.enabled, looked: this.saved.log.slice(0, 10) }
  }

  start(everyMs = 30 * 60_000) {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), everyMs)
    this.timer.unref()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(this.saved), { mode: 0o600 })
      renameSync(tmp, this.file)
    } catch (e) {
      log.warn(`couldn't save what was searched for (${(e as Error).message})`)
    }
  }

  /** Has it waited long enough since the last search, ours or the app's own? */
  private due(key: string, lastSearch: number, now: number): boolean {
    const t = this.saved.tries[key]
    const wait = WAITS_DAYS[Math.min(t?.n ?? 0, WAITS_DAYS.length - 1)]! * DAY
    return now - Math.max(lastSearch, t?.at ?? 0) >= wait
  }

  /** Looks for one thing that's missing. Returns what it searched for, if anything was due. */
  async tick(now = Date.now()): Promise<Looked | null> {
    if (this.running || !this.enabled) return null
    this.running = true
    try {
      const picks: { key: string; title: string; n: number; last: number; go: () => Promise<unknown> }[] = []
      const { radarr, sonarr } = this.settings.get().services
      if (radarr?.url && radarr.apiKey) {
        try {
          if (await this.room(radarr)) {
            const [movies, busy] = await Promise.all([this.call<Movie[]>(radarr, 'GET', '/movie'), this.busy(radarr, 'movieId')])
            for (const m of Array.isArray(movies) ? movies : []) {
              if (!positiveId(m?.id) || !m.monitored || m.hasFile || !m.isAvailable || busy.has(m.id!)) continue
              const key = `movie-${m.id}`
              const last = time(m.lastSearchTime)
              if (this.due(key, last, now)) picks.push({ key, title: m.title ?? 'A movie', n: this.saved.tries[key]?.n ?? 0, last, go: () => this.call(radarr, 'POST', '/command', { name: 'MoviesSearch', movieIds: [m.id] }) })
            }
          }
        } catch (e) {
          log.debug(`radarr: couldn't see what's missing (${(e as Error).message})`)
        }
      }
      if (sonarr?.url && sonarr.apiKey) {
        try {
          if (await this.room(sonarr)) {
            const [all, busy] = await Promise.all([this.call<Series[]>(sonarr, 'GET', '/series'), this.busy(sonarr, 'seriesId')])
            const short = (Array.isArray(all) ? all : []).filter((s) => positiveId(s?.id) && s.monitored && !busy.has(s.id!) && (s.statistics?.episodeCount ?? 0) > (s.statistics?.episodeFileCount ?? 0))
            // Reading every show's episodes each time would be a lot of asking: the ones left longest.
            const rested = (s: Series) => Math.max(0, ...Object.entries(this.saved.tries).filter(([k]) => k.startsWith(`series-${s.id}-`)).map(([, t]) => t.at))
            for (const s of short.sort((a, b) => rested(a) - rested(b)).slice(0, 12)) {
              const eps = (await this.call<Episode[]>(sonarr, 'GET', `/episode?seriesId=${s.id}`)).filter((e) => positiveId(e?.id) && e.monitored && !e.hasFile && time(e.airDateUtc) > 0 && time(e.airDateUtc) < now - DAY)
              const seasons = new Map<number, Episode[]>()
              for (const e of eps) seasons.set(e.seasonNumber ?? 0, [...(seasons.get(e.seasonNumber ?? 0) ?? []), e])
              for (const [season, list] of seasons) {
                const key = `series-${s.id}-${season}`
                const byAge = [...list].sort((a, b) => time(a.lastSearchTime) - time(b.lastSearchTime))
                const last = time(byAge[0]!.lastSearchTime)
                if (!this.due(key, last, now)) continue
                const each = list.length <= 3 || s.seriesType === 'daily' || (s.seriesType === 'anime' && list.length > FEW)
                picks.push({
                  key, title: `${s.title ?? 'A show'}, ${season ? `season ${season}` : 'specials'}`, n: this.saved.tries[key]?.n ?? 0, last,
                  go: () => this.call(sonarr, 'POST', '/command', each ? { name: 'EpisodeSearch', episodeIds: byAge.slice(0, FEW).map((e) => e.id) } : { name: 'SeasonSearch', seriesId: s.id, seasonNumber: season }),
                })
              }
            }
          }
        } catch (e) {
          log.debug(`sonarr: couldn't see what's missing (${(e as Error).message})`)
        }
      }
      // The least tried first, then whatever has waited longest.
      const pick = picks.sort((a, b) => a.n - b.n || a.last - b.last)[0]
      if (!pick) return null
      await pick.go()
      this.saved.tries[pick.key] = { n: pick.n + 1, at: now }
      const done: Looked = { at: new Date(now).toISOString(), key: pick.key, title: pick.title }
      this.saved.log = [done, ...this.saved.log].slice(0, 30)
      this.save()
      log.info(`${pick.title}: still missing, searching again`)
      return done
    } catch (e) {
      log.warn(`couldn't search again for something missing (${(e as Error).message})`)
      return null
    } finally {
      this.running = false
    }
  }

  /** Titles with a download under way (or stuck: that's the rescue's job). */
  private async busy(svc: Endpoint, field: 'movieId' | 'seriesId'): Promise<Set<number>> {
    const q = await this.call<{ records?: Record<string, unknown>[] }>(svc, 'GET', '/queue?page=1&pageSize=500')
    return new Set((Array.isArray(q?.records) ? q.records : []).map((r) => r?.[field]).filter(positiveId))
  }

  private async room(svc: Endpoint): Promise<boolean> {
    const roots = await this.call<{ freeSpace?: number }[]>(svc, 'GET', '/rootfolder')
    const free = (Array.isArray(roots) ? roots : []).map((r) => r?.freeSpace).filter((n): n is number => typeof n === 'number')
    return !free.length || Math.max(...free) > MIN_FREE
  }

  private async call<T>(svc: Endpoint, method: string, path: string, body?: unknown): Promise<T> {
    const [p, q] = path.split('?')
    const r = await fetch(joinUrl(svc.url!, `/api/v3${p}`, q ? `?${q}` : ''), {
      method,
      headers: { 'x-api-key': svc.apiKey!, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30000),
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
}
