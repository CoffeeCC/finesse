import type { JfAuthResult, JfItem, JfItemsResult, JfPlaybackInfo } from './types'
import { deviceNameFor } from '../lib/deviceName'
import { getPrefs } from '../lib/settings'
import { IS_TV } from '../lib/device'
import { buildDeviceProfile as buildMediaProfile } from '../lib/mediaCaps'
import { peerBase, peerOf, tagAnswer, untag } from '../lib/peers'
import { CONTENT_BASE } from '../lib/contentOrigin'

const STORAGE_KEY = 'finesse.session'

export interface Session {
  server: string
  token: string
  userId: string
  userName: string
  isAdmin: boolean
}

// Jellyfin revokes the previous access token when the same DeviceId
// re-authenticates, so the id must be unique per browser install.
// NOTE: crypto.randomUUID() only exists in secure contexts (HTTPS/localhost).
// Finesse is also served over plain HTTP on the LAN (http://<server>:8080),
// where it's undefined — calling it would throw at module load and blank the app.
// getRandomValues IS available in insecure contexts, so build the id from that.
function randomDeviceUUID(): string {
  const c: Crypto | undefined = typeof crypto !== 'undefined' ? crypto : undefined
  try {
    if (typeof c?.randomUUID === 'function') {
      return c.randomUUID()
    }
    if (c?.getRandomValues) {
      const b = c.getRandomValues(new Uint8Array(16))
      b[6] = (b[6] & 0x0f) | 0x40
      b[8] = (b[8] & 0x3f) | 0x80
      const hex = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    }
  } catch {
    /* fall through */
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`
}

export const DEVICE_ID = (() => {
  const KEY = 'finesse.deviceId'
  let id: string | null = null
  try {
    id = localStorage.getItem(KEY)
  } catch {
    /* localStorage may be unavailable; fall back to an ephemeral id */
  }
  if (!id) {
    id = `finesse-${randomDeviceUUID()}`
    try {
      localStorage.setItem(KEY, id)
    } catch {
      /* ignore */
    }
  }
  return id
})()
const CLIENT_VERSION = __APP_VERSION__

/** How this device shows up in Jellyfin's session list — and so in every "Play
 *  on…" menu. Every Finesse used to call itself "Web", so a phone couldn't tell
 *  the TV from the laptop. ASCII only (it goes in an HTTP header). */
export const DEVICE_NAME = deviceNameFor(
  typeof navigator !== 'undefined' ? navigator.userAgent : '',
  __WEBOS__,
  typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0,
)

let session: Session | null = loadSession()

function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? (JSON.parse(raw) as Session) : null
  } catch {
    return null
  }
}

export function getSession(): Session | null {
  return session
}

export function setSession(s: Session | null) {
  session = s
  if (s) localStorage.setItem(STORAGE_KEY, JSON.stringify(s))
  else localStorage.removeItem(STORAGE_KEY)
}

function authHeader(token?: string): string {
  const parts = [
    `Client="Finesse"`,
    `Device="${DEVICE_NAME}"`,
    `DeviceId="${DEVICE_ID}"`,
    `Version="${CLIENT_VERSION}"`,
  ]
  if (token) parts.push(`Token="${token}"`)
  return `MediaBrowser ${parts.join(', ')}`
}

/** The MediaBrowser auth header for the current session — reused by the Radarr/
 *  Sonarr request proxy so its nginx auth_request can validate the same token. */
export function mediaBrowserAuthHeader(): string {
  return authHeader(session?.token)
}

/** Auth for URLs that can't carry a header (<video>, <img>, <track>, WebSocket).
 *  Jellyfin 12 accepts only `ApiKey` there (legacy `api_key` is off by default);
 *  older servers only know `api_key` — so send both. */
export function tokenQuery(token = session?.token): Record<string, string> {
  return token ? { ApiKey: token, api_key: token } : {}
}

/** Adds whichever of ApiKey / api_key a URL is missing. */
export function withToken(url: string, token = session?.token): string {
  if (!token) return url
  let out = url
  if (!/[?&]ApiKey=/.test(out)) out += (out.includes('?') ? '&' : '?') + `ApiKey=${encodeURIComponent(token)}`
  if (!/[?&]api_key=/.test(out)) out += `&api_key=${encodeURIComponent(token)}`
  return out
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function request<T>(
  path: string,
  opts: { method?: string; body?: unknown; server?: string; token?: string; peer?: string; /** Finish even if the page is closing. */ keepalive?: boolean } = {},
): Promise<T> {
  // A friend's title (tagged id) goes to the friend's server, through ours.
  let body = opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  let peer = opts.peer ?? null
  if (!opts.server) {
    const p = untag(path)
    const b = body ? untag(body) : { peer: null, text: body }
    path = p.text
    body = b.text
    peer = peer ?? p.peer ?? b.peer
  }
  const base = peer ? peerBase(peer) : (opts.server ?? session?.server)
  if (!base) throw new ApiError(0, 'Not connected to a server')
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      Authorization: authHeader(opts.token ?? session?.token),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body,
    ...(opts.keepalive ? { keepalive: true } : {}),
  })
  // A friend stopped sharing: that's about them, not our own sign-in.
  if (peer && (res.status === 401 || res.status === 404)) throw new ApiError(res.status, 'That server isn’t shared with you any more')
  if (res.status === 401 && session) {
    setSession(null)
    if (__WEBOS__) {
      // file:// + HashRouter on webOS — path navigation would leave the app.
      window.location.hash = '#/login'
      window.location.reload()
    } else {
      window.location.href = `${import.meta.env.BASE_URL.replace(/\/$/, '')}/login`
    }
    throw new ApiError(401, 'Session expired')
  }
  if (!res.ok) throw new ApiError(res.status, `${res.status} ${res.statusText}`)
  if (res.status === 204) return undefined as T
  const text = await res.text()
  const data = (text ? JSON.parse(text) : undefined) as T
  return peer && data ? tagAnswer(data, peer) : data
}

/** A media URL built for our server, sent to a friend's instead when it names their title. */
function routed(url: string): string {
  if (!session) return url
  const { peer, text } = untag(url)
  if (!peer) return url
  return text.startsWith(session.server) ? peerBase(peer) + text.slice(session.server.length) : text
}

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const usp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) usp.set(k, String(v))
  }
  const s = usp.toString()
  return s ? `?${s}` : ''
}

// ---------- Auth ----------

export interface JfPublicUser {
  Id: string
  Name: string
  PrimaryImageTag?: string
  HasPassword?: boolean
}

export function getPublicUsers(server: string) {
  return request<JfPublicUser[]>('/Users/Public', { server: server.replace(/\/+$/, '') })
}

export function publicUserImageUrl(server: string, userId: string, tag?: string): string {
  return `${server.replace(/\/+$/, '')}/Users/${userId}/Images/Primary` + qs({ tag, maxWidth: 200 })
}

export async function login(server: string, username: string, password: string): Promise<Session> {
  const result = await request<JfAuthResult>('/Users/AuthenticateByName', {
    method: 'POST',
    server,
    body: { Username: username, Pw: password },
  })
  const s: Session = {
    server,
    token: result.AccessToken,
    userId: result.User.Id,
    userName: result.User.Name,
    isAdmin: result.User.Policy?.IsAdministrator ?? false,
  }
  setSession(s)
  return s
}

/** Admin-only: create a new Jellyfin user. Password is optional — an account
 *  with no password shows up as a one-click profile, same as the others on
 *  the login screen. Throws ApiError(400) if the username is taken. */
export async function createUser(input: { name: string; password?: string }) {
  const user = await request<{ Id: string; Name: string; Policy: Record<string, unknown> }>(
    '/Users/New',
    { method: 'POST', body: { Name: input.name, Password: input.password || undefined } },
  )
  // Jellyfin creates new users hidden from the login picker by default.
  // Unhide so the account actually appears, matching the form's promise.
  // The Policy endpoint replaces the whole object, so round-trip it rather
  // than sending a partial body (a partial would reset unrelated fields).
  await request(`/Users/${user.Id}/Policy`, {
    method: 'POST',
    body: { ...user.Policy, IsHidden: false },
  })
  return user
}

export function logout() {
  request('/Sessions/Logout', { method: 'POST' }).catch(() => {})
  setSession(null)
}

// ---------- Browse ----------

export function getViews(peer?: string) {
  return request<JfItemsResult>(`/Users/${session!.userId}/Views`, { peer })
}

export interface ItemsQuery {
  parentId?: string
  includeItemTypes?: string
  recursive?: boolean
  sortBy?: string
  sortOrder?: string
  startIndex?: number
  limit?: number
  searchTerm?: string
  fields?: string
  enableImages?: boolean
  enableUserData?: boolean
  filters?: string
  ids?: string
  personIds?: string
  /** Albums (or songs) by these album artists. */
  albumArtistIds?: string
  genres?: string
  years?: string
  tags?: string
  /** false = leave out missing (virtual) episodes. */
  isMissing?: boolean
  /** Ask a friend's server (Groups) instead of ours, for calls without a tagged id. */
  peer?: string
}

export async function getItems(q: ItemsQuery): Promise<JfItemsResult> {
  // My List can hold titles from friends' servers too: ask each server for its own.
  const ids = q.ids?.split(',').filter(Boolean) ?? []
  const servers = new Map<string | null, string[]>()
  for (const id of ids) servers.set(peerOf(id), [...(servers.get(peerOf(id)) ?? []), id])
  if (servers.size > 1) {
    const parts = await Promise.all([...servers.values()].map((group) => getItems({ ...q, ids: group.join(',') }).catch(() => ({ Items: [] as JfItem[], TotalRecordCount: 0 }))))
    const byId = new Map(parts.flatMap((r) => r.Items).map((i) => [i.Id, i]))
    const Items = ids.map((id) => byId.get(id)).filter((i): i is JfItem => Boolean(i))
    return { Items, TotalRecordCount: Items.length } as JfItemsResult
  }
  return request<JfItemsResult>(
    `/Users/${session!.userId}/Items` +
      qs({
        ParentId: q.parentId,
        IncludeItemTypes: q.includeItemTypes,
        Recursive: q.recursive,
        SortBy: q.sortBy,
        SortOrder: q.sortOrder,
        StartIndex: q.startIndex,
        Limit: q.limit,
        SearchTerm: q.searchTerm,
        Fields: q.fields,
        EnableImages: q.enableImages,
        EnableUserData: q.enableUserData,
        Filters: q.filters,
        Ids: q.ids,
        PersonIds: q.personIds,
        AlbumArtistIds: q.albumArtistIds,
        Genres: q.genres,
        Years: q.years,
        Tags: q.tags,
        IsMissing: q.isMissing,
        EnableTotalRecordCount: true,
        ImageTypeLimit: 1,
      }),
    { peer: q.peer },
  )
}

export function getItem(itemId: string) {
  return request<JfItem>(
    `/Users/${session!.userId}/Items/${itemId}` + qs({ Fields: 'Trickplay,Path,RemoteTrailers,Chapters' }),
  )
}

// ---------- Metadata management ----------

export interface JfRemoteSearchResult {
  Name: string
  ProductionYear?: number
  ImageUrl?: string
  Overview?: string
  SearchProviderName?: string
  ProviderIds?: Record<string, string>
  PremiereDate?: string
}

/** Search metadata providers for candidate matches (movies and series). */
export function remoteSearch(item: { Id: string; Type: string }, name: string, year?: number) {
  const kind = item.Type === 'Series' ? 'Series' : 'Movie'
  return request<JfRemoteSearchResult[]>(`/Items/RemoteSearch/${kind}`, {
    method: 'POST',
    body: {
      ItemId: item.Id,
      SearchInfo: { Name: name, Year: year },
    },
  })
}

/** Re-identify the item as the chosen search result, replacing images. */
export function applyRemoteResult(itemId: string, result: JfRemoteSearchResult) {
  return request(`/Items/RemoteSearch/Apply/${itemId}` + qs({ ReplaceAllImages: true }), {
    method: 'POST',
    body: result,
  })
}

/**
 * Re-identify and metadata refresh are async on the server. Poll the item
 * until its primary image tag changes from the baseline (meaning new art
 * landed), so callers know when it's safe to repaint. Bounded; resolves with
 * the fresh item or null on timeout.
 */
export async function waitForImageChange(
  itemId: string,
  previousPrimaryTag: string | undefined,
  { tries = 15, intervalMs = 2000 }: { tries?: number; intervalMs?: number } = {},
): Promise<JfItem | null> {
  for (let i = 0; i < tries; i++) {
    await new Promise((r) => setTimeout(r, intervalMs))
    try {
      const item = await getItem(itemId)
      const tag = item.ImageTags?.Primary
      if (tag && tag !== previousPrimaryTag) return item
    } catch {
      /* keep polling */
    }
  }
  return null
}

/** Full metadata + image refresh from providers. */
export function refreshItemMetadata(itemId: string) {
  return request(
    `/Items/${itemId}/Refresh` +
      qs({
        metadataRefreshMode: 'FullRefresh',
        imageRefreshMode: 'FullRefresh',
        replaceAllMetadata: true,
        replaceAllImages: true,
      }),
    { method: 'POST' },
  )
}

/** Trigger a full Jellyfin library scan (administrators). */
export function refreshLibrary() {
  return request<void>('/Library/Refresh', { method: 'POST' })
}

export interface ItemCounts {
  MovieCount?: number
  SeriesCount?: number
  EpisodeCount?: number
  AlbumCount?: number
  SongCount?: number
}

/** Lightweight totals across the Jellyfin library. */
export function getItemCounts() {
  return request<ItemCounts>('/Items/Counts' + qs({ UserId: session?.userId }))
}

export function trickplayTileUrl(itemId: string, width: number, tileIndex: number, mediaSourceId: string): string {
  return (
    routed(
      `${session!.server}/Videos/${itemId}/Trickplay/${width}/${tileIndex}.jpg` +
        qs({ MediaSourceId: mediaSourceId, ...tokenQuery() }),
    )
  )
}

export interface JfSession {
  Id: string
  DeviceId?: string
  DeviceName?: string
  Client?: string
  UserId?: string
  UserName?: string
  NowPlayingItem?: JfItem
  PlayState?: { PositionTicks?: number; IsPaused?: boolean; IsMuted?: boolean; VolumeLevel?: number; AudioStreamIndex?: number; SubtitleStreamIndex?: number; MediaSourceId?: string }
  LastActivityDate?: string
  /** When it last reported its position (lib/transfer works out where it is now). */
  LastPlaybackCheckIn?: string
  SupportsRemoteControl?: boolean
  PlayableMediaTypes?: string[]
  SupportedCommands?: string[]
  Capabilities?: { SupportedCommands?: string[] }
}

/** All sessions; used to detect playback on the user's other devices (handoff). */
export function getSessions() {
  return request<JfSession[]>('/Sessions')
}

// Rokus: Jellyfin lists the Jellyfin Roku app but can't drive it, so the Finesse server does
// (server/src/roku.ts). They sit in the same list as every other screen; which way a title
// gets there is decided here, out of sight.
// Kept for the tab's life, so the mini remote still knows after a reload.
const ROKU_KEY = 'finesse.rokuSessions'
const rokuSessions = new Set<string>((() => {
  try {
    return JSON.parse(sessionStorage.getItem(ROKU_KEY) ?? '[]') as string[]
  } catch {
    return []
  }
})())

/** The Finesse server's own words when a Roku cast fails ("Make sure it's on the same network…"). */
export class CastError extends Error {}

async function finesseCast(path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${CONTENT_BASE}api/cast/roku${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: mediaBrowserAuthHeader(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = (await res.json().catch(() => null)) as { error?: string; message?: string } | null
  if (!res.ok) throw new CastError(data?.error || data?.message || `Finesse answered ${res.status}`)
  return data
}

/** The Roku sessions the Finesse server can play on (none when it's an older server). */
async function rokuTargets(): Promise<Set<string>> {
  const r = (await finesseCast('').catch(() => null)) as { sessions?: string[] } | null
  rokuSessions.clear()
  for (const id of r?.sessions ?? []) rokuSessions.add(id)
  try {
    sessionStorage.setItem(ROKU_KEY, JSON.stringify([...rokuSessions]))
  } catch {
    /* private mode: this tab only */
  }
  return rokuSessions
}

/** Other devices this user can drive from here ("Play on TV"). Server-filtered to
 *  controllable sessions; we still drop this device and ones that can't play video.
 *  Rokus the Finesse server can reach are in the list too. */
export async function getCastTargets(): Promise<JfSession[]> {
  const [sessions, rokus] = await Promise.all([
    request<JfSession[]>('/Sessions' + qs({ ControllableByUserId: session!.userId, ActiveWithinSeconds: 600 })),
    rokuTargets(),
  ])
  return sessions.filter(
    (s) =>
      s.DeviceId !== DEVICE_ID &&
      (s.SupportsRemoteControl || rokus.has(s.Id)) &&
      (s.PlayableMediaTypes?.some((m) => m.toLowerCase() === 'video') ?? true),
  )
}

/** Push playback to another device: tell it to play the item now, at an optional resume point.
 *  (A Roku starts where Jellyfin last saved this title's place.) */
export function playOnSession(sessionId: string, itemId: string, startPositionTicks = 0) {
  if (rokuSessions.has(sessionId)) return finesseCast(`/${encodeURIComponent(sessionId)}/play`, { itemId })
  return request(
    `/Sessions/${sessionId}/Playing` +
      qs({ playCommand: 'PlayNow', itemIds: itemId, startPositionTicks }),
    { method: 'POST' },
  )
}

/** Tell Jellyfin this Finesse can be cast to: what it plays and which remote
 *  commands it handles. Together with the open websocket (lib/remoteControl) this
 *  is what makes it show up — and work — in other devices' "Play on…" menus.
 *  Only real GeneralCommandType names: an unknown one fails the whole request. */
const BASE_COMMANDS = [
  'Back',
  'GoHome',
  'VolumeUp',
  'VolumeDown',
  'Mute',
  'Unmute',
  'ToggleMute',
  'SetVolume',
  'SetAudioStreamIndex',
  'SetSubtitleStreamIndex',
  'DisplayContent',
  'DisplayMessage',
]
/** What the phone remote's D-pad and keyboard send. */
export const NAV_COMMANDS = ['MoveUp', 'MoveDown', 'MoveLeft', 'MoveRight', 'Select', 'PageUp', 'PageDown', 'ToggleContextMenu', 'GoToSearch', 'SendString']

export async function reportCapabilities() {
  const send = (commands: string[]) =>
    request('/Sessions/Capabilities/Full', {
      method: 'POST',
      body: { PlayableMediaTypes: ['Video', 'Audio'], SupportedCommands: commands, SupportsMediaControl: true, SupportsPersistentIdentifier: true },
    })
  // One name this Jellyfin doesn't know fails the whole report, and then nothing can cast here:
  // keep the commands that always worked if the remote's are refused.
  try {
    return await send([...BASE_COMMANDS, ...NAV_COMMANDS])
  } catch {
    return send(BASE_COMMANDS)
  }
}

/** Every screen on the network this user can control (the Remote page), newest activity first. */
export async function getRemoteDisplays(): Promise<JfSession[]> {
  const sessions = await request<JfSession[]>('/Sessions' + qs({ ControllableByUserId: session!.userId, ActiveWithinSeconds: 900 }))
  return sessions
    .filter((s) => s.DeviceId !== DEVICE_ID && s.SupportsRemoteControl)
    .sort((a, b) => Number(!!b.NowPlayingItem) - Number(!!a.NowPlayingItem) || String(b.LastActivityDate ?? '').localeCompare(String(a.LastActivityDate ?? '')))
}

/** The commands a screen says it understands (Jellyfin reports them in one of two places). */
export function commandsOf(s: JfSession): Set<string> {
  return new Set([...(s.Capabilities?.SupportedCommands ?? []), ...(s.SupportedCommands ?? [])])
}

/** A remote-control command to another screen: arrows, OK, Back, volume, tracks, typed text… */
export function sendCommand(sessionId: string, name: string, args?: Record<string, string>) {
  return request(`/Sessions/${sessionId}/Command`, { method: 'POST', body: { Name: name, ...(args ? { Arguments: args } : {}) } })
}

export type PlaystateCommand =
  | 'PlayPause'
  | 'Pause'
  | 'Unpause'
  | 'Stop'
  | 'Seek'
  | 'NextTrack'
  | 'PreviousTrack'

/** Remote-control another device's playback (the "mini remote" after casting). */
export function sendPlaystate(sessionId: string, command: PlaystateCommand, seekPositionTicks?: number) {
  if (rokuSessions.has(sessionId)) return finesseCast(`/${encodeURIComponent(sessionId)}/command`, { command })
  return request(`/Sessions/${sessionId}/Playing/${command}` + qs({ seekPositionTicks }), { method: 'POST' })
}

/** Tell another device to stop (used when handing playback off to this one). */
export function sendStopToSession(sessionId: string) {
  return request(`/Sessions/${sessionId}/Playing/Stop`, { method: 'POST' }).catch(() => {})
}

export function getResume(peer?: string) {
  return request<JfItemsResult>(
    `/Users/${session!.userId}/Items/Resume` +
      qs({ Limit: 20, MediaTypes: 'Video', Fields: 'PrimaryImageAspectRatio,ProductionYear' }),
    { peer },
  )
}

/** Drop an item from Continue Watching by zeroing its resume position
 *  (without marking it played). Jellyfin 10.9+ UserData patch endpoint. */
export function clearResumePosition(itemId: string) {
  return request<void>(`/UserItems/${itemId}/UserData` + qs({ userId: session!.userId }), {
    method: 'POST',
    body: { PlaybackPositionTicks: 0, Played: false },
  })
}

export function getNextUp() {
  return request<JfItemsResult>(
    '/Shows/NextUp' +
      qs({
        UserId: session!.userId,
        Limit: 20,
        Fields: 'PrimaryImageAspectRatio,SeriesPrimaryImageTag',
        ImageTypeLimit: 1,
      }),
  )
}

/** The next episode to watch for one series (resume point or first unwatched). */
export function getSeriesNextUp(seriesId: string) {
  return request<JfItemsResult>(
    '/Shows/NextUp' +
      qs({
        UserId: session!.userId,
        SeriesId: seriesId,
        Limit: 1,
      }),
  )
}

/** What a friend's server added lately, across everything it shares with us. */
export function getPeerLatest(peer: string, limit = 24) {
  return request<JfItem[]>(`/Users/${session!.userId}/Items/Latest` + qs({ Limit: limit, Fields: 'PrimaryImageAspectRatio,ProductionYear' }), { peer })
}

export function getLatest(parentId: string, limit = 20) {
  return request<JfItem[]>(
    `/Users/${session!.userId}/Items/Latest` +
      qs({ ParentId: parentId, Limit: limit, Fields: 'PrimaryImageAspectRatio,ProductionYear,DateCreated' }),
  )
}

/** "Top 10 at home": what the household has actually spent its time on.
 *  Hours played per title (runtime × plays) across every profile on the
 *  server — admins can read everyone's history; anyone else counts their own.
 *  Episodes roll up into their series, so a binged season and a film watched
 *  twice compare fairly. Returns the top titles as the signed-in user sees
 *  them (their artwork, progress and flags), best first. */
export async function getMostWatchedAtHome(limit = 10): Promise<JfItem[]> {
  const s = session!
  let userIds = [s.userId]
  if (s.isAdmin) {
    try {
      userIds = (await request<{ Id: string }[]>('/Users')).map((u) => u.Id)
    } catch {
      /* no user list — fall back to our own history */
    }
  }
  const ticks = new Map<string, number>()
  const histories = await Promise.allSettled(
    userIds.map((uid) =>
      request<JfItemsResult>(
        `/Users/${uid}/Items` +
          qs({
            Recursive: true,
            IncludeItemTypes: 'Movie,Episode',
            Filters: 'IsPlayed',
            EnableImages: false,
            EnableUserData: true,
            EnableTotalRecordCount: false,
            // A whole watch history: nothing but ids, lengths and play counts.
            Fields: 'SeriesId',
          }),
      ),
    ),
  )
  for (const h of histories) {
    if (h.status !== 'fulfilled') continue
    for (const it of h.value.Items) {
      const key = it.Type === 'Episode' ? it.SeriesId : it.Id
      if (!key || !it.RunTimeTicks) continue
      // Filtered to played, so at least once even if the count wasn't kept.
      const plays = Math.max(1, it.UserData?.PlayCount ?? 0)
      ticks.set(key, (ticks.get(key) ?? 0) + it.RunTimeTicks * plays)
    }
  }
  const ranked = [...ticks.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)
  if (ranked.length === 0) return []
  // Ask for a few extra in case some aren't visible to this profile.
  const want = ranked.slice(0, limit + 5)
  const res = await getItems({ ids: want.join(','), fields: 'PrimaryImageAspectRatio,ProductionYear' })
  const byId = new Map(res.Items.map((i) => [i.Id, i]))
  return want.map((id) => byId.get(id)).filter((i): i is JfItem => !!i).slice(0, limit)
}

/** Mark a title watched / unwatched. */
export function setPlayed(itemId: string, played: boolean) {
  return request(`/Users/${session!.userId}/PlayedItems/${itemId}`, { method: played ? 'POST' : 'DELETE' })
}

/** People (cast / crew) whose name matches — for universal search. */
export function searchPeople(term: string, limit = 8) {
  return request<JfItemsResult>(
    '/Persons' + qs({ SearchTerm: term, Limit: limit, UserId: session!.userId, EnableImages: true, EnableTotalRecordCount: false }),
  )
}

/** Music artists whose name matches — for universal search. Item search
 *  matches names only, so this is how "radiohead" finds Radiohead's albums. */
export function searchArtists(term: string, limit = 5) {
  return request<JfItemsResult>(
    '/Artists' + qs({ SearchTerm: term, Limit: limit, UserId: session!.userId, EnableImages: false, EnableTotalRecordCount: false }),
  )
}

/** Genres used by one kind of title across the libraries this profile sees. */
export function getGenresFor(includeItemTypes: string) {
  return request<JfItemsResult>(
    '/Genres' + qs({ IncludeItemTypes: includeItemTypes, UserId: session!.userId, Recursive: true, SortBy: 'SortName', EnableTotalRecordCount: false, EnableImages: false }),
  )
}

export function getGenres(parentId: string) {
  return request<JfItemsResult>(
    '/Genres' +
      qs({
        ParentId: parentId,
        UserId: session!.userId,
        Recursive: true,
        SortBy: 'SortName',
        EnableTotalRecordCount: false,
        EnableImages: false,
      }),
  )
}

export function getSimilar(itemId: string, limit = 20) {
  return request<JfItemsResult>(
    `/Items/${itemId}/Similar` +
      qs({
        UserId: session!.userId,
        Limit: limit,
        Fields: 'PrimaryImageAspectRatio,ProductionYear,Overview,CommunityRating,RunTimeTicks',
      }),
  )
}

export function setFavorite(itemId: string, favorite: boolean) {
  return request<unknown>(`/Users/${session!.userId}/FavoriteItems/${itemId}`, {
    method: favorite ? 'POST' : 'DELETE',
  })
}

// ---------- Watchlist ----------
// Jellyfin has no native watchlist (Favorites is separate, and Playlists explode a
// Series into its episodes). We keep a per-user list of item IDs in DisplayPreferences
// CustomPrefs — server-side, so it syncs across the user's devices. Newest first.

const WATCHLIST_DP = 'finesse-watchlist'

interface JfDisplayPreferences {
  CustomPrefs?: Record<string, string>
  [k: string]: unknown
}

function watchlistDpPath(): string {
  return `/DisplayPreferences/${WATCHLIST_DP}` + qs({ userId: session!.userId, client: 'finesse' })
}

export async function getWatchlistIds(): Promise<string[]> {
  try {
    const dp = await request<JfDisplayPreferences>(watchlistDpPath())
    const raw = dp?.CustomPrefs?.watchlist
    const ids = raw ? JSON.parse(raw) : []
    return Array.isArray(ids) ? ids : []
  } catch {
    return []
  }
}

/** Add/remove an item, returning the new id list. Read-modify-write on the stored prefs. */
export async function setInWatchlist(itemId: string, add: boolean): Promise<string[]> {
  const dp = (await request<JfDisplayPreferences>(watchlistDpPath()).catch(() => ({}))) as JfDisplayPreferences
  const raw = dp.CustomPrefs?.watchlist
  const current: string[] = raw ? (JSON.parse(raw) as string[]) : []
  const next = add
    ? [itemId, ...current.filter((id) => id !== itemId)]
    : current.filter((id) => id !== itemId)
  dp.CustomPrefs = { ...(dp.CustomPrefs ?? {}), watchlist: JSON.stringify(next) }
  await request(watchlistDpPath(), { method: 'POST', body: dp })
  return next
}

// ---------- Per-series track memory (audio/subtitle preference) ----------
// Remember the audio + subtitle language a user picks for a series, so every
// episode defaults to it. Stored per-user in DisplayPreferences (syncs devices).
// subLang === 'off' means the user explicitly turned subtitles off for the series.

const TRACKPREFS_DP = 'finesse-trackprefs'

export interface TrackPref {
  audioLang?: string
  subLang?: string // language code, 'off', or 'on' (a track with no language)
  /** The subtitle track's title ("Full"), to tell two tracks in one language apart. */
  subTitle?: string
}

function trackPrefsDpPath(): string {
  return `/DisplayPreferences/${TRACKPREFS_DP}` + qs({ userId: session!.userId, client: 'finesse' })
}

export async function getTrackPrefs(): Promise<Record<string, TrackPref>> {
  try {
    const dp = await request<JfDisplayPreferences>(trackPrefsDpPath())
    const raw = dp?.CustomPrefs?.tracks
    const obj = raw ? JSON.parse(raw) : {}
    return obj && typeof obj === 'object' ? (obj as Record<string, TrackPref>) : {}
  } catch {
    return {}
  }
}

export async function saveTrackPref(seriesId: string, pref: TrackPref): Promise<void> {
  const dp = (await request<JfDisplayPreferences>(trackPrefsDpPath()).catch(() => ({}))) as JfDisplayPreferences
  const raw = dp.CustomPrefs?.tracks
  const all: Record<string, TrackPref> = raw ? JSON.parse(raw) : {}
  all[seriesId] = pref
  dp.CustomPrefs = { ...(dp.CustomPrefs ?? {}), tracks: JSON.stringify(all) }
  await request(trackPrefsDpPath(), { method: 'POST', body: dp })
}

// ---------- UI prefs (accent color) ----------
// Per-user UI settings stored in DisplayPreferences so they sync across devices.

const UI_DP = 'finesse-ui'

function uiDpPath(): string {
  return `/DisplayPreferences/${UI_DP}` + qs({ userId: session!.userId, client: 'finesse' })
}

// The accent and the preview quality live in the same saved preferences and are both read as the
// app opens: one request answers both (kept a few seconds, never across a change).
let uiDp: { at: number; value: Promise<JfDisplayPreferences> } | null = null
function readUiDp(): Promise<JfDisplayPreferences> {
  if (!uiDp || Date.now() - uiDp.at > 5000) {
    const value = request<JfDisplayPreferences>(uiDpPath())
    uiDp = { at: Date.now(), value }
    value.catch(() => (uiDp = null))
  }
  return uiDp.value
}

export async function getAccentPref(): Promise<string | null> {
  try {
    const dp = await readUiDp()
    return dp?.CustomPrefs?.accent ?? null
  } catch {
    return null
  }
}

export async function setAccentPref(name: string): Promise<void> {
  const dp = (await request<JfDisplayPreferences>(uiDpPath()).catch(() => ({}))) as JfDisplayPreferences
  dp.CustomPrefs = { ...(dp.CustomPrefs ?? {}), accent: name }
  await request(uiDpPath(), { method: 'POST', body: dp })
  uiDp = null
}

export async function getPreviewQualityPref(): Promise<string | null> {
  try {
    const dp = await readUiDp()
    return dp?.CustomPrefs?.previewQuality ?? null
  } catch {
    return null
  }
}

export async function setPreviewQualityPref(quality: string): Promise<void> {
  const dp = (await request<JfDisplayPreferences>(uiDpPath()).catch(() => ({}))) as JfDisplayPreferences
  dp.CustomPrefs = { ...(dp.CustomPrefs ?? {}), previewQuality: quality }
  await request(uiDpPath(), { method: 'POST', body: dp })
  uiDp = null
}

// ---------- Home layout (per-account customization) ----------
// Which home rows are hidden/collapsed and their order. Stored per-user in
// DisplayPreferences so each profile gets its own home screen, synced across devices.

const HOME_DP = 'finesse-home'

export interface HomeLayout {
  hidden: string[]
  collapsed: string[]
  order: string[]
  /** Extra genre rows the user added beyond the defaults. */
  added: string[]
}

const EMPTY_LAYOUT: HomeLayout = { hidden: [], collapsed: [], order: [], added: [] }

function homeDpPath(): string {
  return `/DisplayPreferences/${HOME_DP}` + qs({ userId: session!.userId, client: 'finesse' })
}

export async function getHomeLayout(): Promise<HomeLayout> {
  try {
    const dp = await request<JfDisplayPreferences>(homeDpPath())
    const raw = dp?.CustomPrefs?.layout
    const obj = raw ? JSON.parse(raw) : {}
    return { ...EMPTY_LAYOUT, ...obj }
  } catch {
    return { ...EMPTY_LAYOUT }
  }
}

export async function saveHomeLayout(layout: HomeLayout): Promise<void> {
  const dp = (await request<JfDisplayPreferences>(homeDpPath()).catch(() => ({}))) as JfDisplayPreferences
  dp.CustomPrefs = { ...(dp.CustomPrefs ?? {}), layout: JSON.stringify(layout) }
  await request(homeDpPath(), { method: 'POST', body: dp })
}

export interface JfMediaSegment {
  Id: string
  ItemId: string
  Type: string // 'Intro' | 'Outro' | ...
  StartTicks: number
  EndTicks: number
}

export function getMediaSegments(itemId: string) {
  return request<{ Items: JfMediaSegment[] }>(
    `/MediaSegments/${itemId}` +
      qs({ includeSegmentTypes: 'Intro' }) +
      '&includeSegmentTypes=Outro',
  )
}

export function getSeasons(seriesId: string) {
  return request<JfItemsResult>(
    `/Shows/${seriesId}/Seasons` + qs({ UserId: session!.userId, Fields: 'ItemCounts' }),
  )
}

export function getEpisodes(seriesId: string, seasonId: string) {
  return request<JfItemsResult>(
    `/Shows/${seriesId}/Episodes` +
      qs({ UserId: session!.userId, SeasonId: seasonId, Fields: 'Overview' }),
  )
}

// ---------- Playback ----------

// Built per-request so the user's bitrate cap (from settings) is applied.
// A cap forces the server to transcode down to fit; 0 = unlimited/direct.
/** What this device plays (lib/mediaCaps: probed once), at the bitrate cap the person chose. */
function buildDeviceProfile() {
  return buildMediaProfile(getPrefs().maxBitrate)
}

export async function getPlaybackInfo(
  itemId: string,
  startTimeTicks = 0,
  audioStreamIndex?: number,
  subtitleStreamIndex?: number,
  mediaSourceId?: string,
  /** Ask for a converted stream even if the file could play as it is (it just failed to). */
  convert = false,
) {
  const cap = getPrefs().maxBitrate
  // Burn-in subtitles require a transcode path; direct play can't paint them.
  // Jellyfin only honors SubtitleStreamIndex when MediaSourceId is set and
  // SubtitleMethod=Encode is sent (otherwise it silently drops both).
  const burningSubs = subtitleStreamIndex !== undefined
  // Cap burn-in encodes — full 4K HEVC→H264 with burn-in is huge/slow and
  // often fails over Funnel. Prefer ~1080p ladder.
  const maxBr = burningSubs
    ? Math.min(cap > 0 ? cap : 12_000_000, 16_000_000)
    : cap > 0
      ? cap
      : 40_000_000
  const profile = buildDeviceProfile()
  if (burningSubs) {
    const tp = (profile.TranscodingProfiles as Record<string, unknown>[])?.[0]
    if (tp) {
      tp.MaxWidth = 1920
      tp.MaxHeight = 1080
    }
  }
  const info = await request<JfPlaybackInfo>(
    `/Items/${itemId}/PlaybackInfo` + qs({ UserId: session!.userId }),
    {
      method: 'POST',
      body: {
        UserId: session!.userId,
        // Still sent for JF bookkeeping; do not put on HLS URL (causes segment 400s).
        StartTimeTicks: startTimeTicks,
        // Required for JF to attach subtitle/audio choices to the transcode URL
        MediaSourceId: mediaSourceId || itemId,
        DeviceProfile: profile,
        MaxStreamingBitrate: maxBr,
        AutoOpenLiveStream: true,
        EnableDirectPlay: cap === 0 && !burningSubs && !convert,
        EnableDirectStream: !burningSubs && !convert,
        EnableTranscoding: true,
        AllowVideoStreamCopy: !burningSubs,
        AllowAudioStreamCopy: true,
        ...(audioStreamIndex !== undefined ? { AudioStreamIndex: audioStreamIndex } : {}),
        ...(burningSubs
          ? {
              SubtitleStreamIndex: subtitleStreamIndex,
              SubtitleMethod: 'Encode',
            }
          : {}),
      },
    },
  )
  // The server is converting as many videos as it can at once (Finesse's cap): say so plainly.
  if (info.ErrorCode && !info.MediaSources?.some((m) => m.SupportsDirectPlay || m.SupportsDirectStream || m.TranscodingUrl)) {
    throw new Error(info.FinesseMessage ?? 'The server can’t play this right now. Try again in a little while.')
  }
  return info
}

export function directStreamUrl(itemId: string, mediaSourceId: string, container?: string): string {
  const ext = container?.split(',')[0] || 'mp4'
  return routed(`${session!.server}/Videos/${itemId}/stream.${ext}` + qs({ static: true, mediaSourceId, ...tokenQuery(), deviceId: DEVICE_ID }))
}

export interface JfLyricLine {
  Text: string
  Start?: number // ticks (present for synced lyrics)
}
export interface JfLyrics {
  Lyrics: JfLyricLine[]
}

/** Lyrics for a track, or null if none. Synced when lines carry Start ticks. */
export async function getLyrics(itemId: string): Promise<JfLyrics | null> {
  try {
    return await request<JfLyrics>(`/Audio/${itemId}/Lyrics`)
  } catch {
    return null
  }
}

/** Playable audio URL for an <audio> element: direct file when the browser
 *  supports the container, else an http mp3 transcode. */
export function audioStreamUrl(itemId: string): string {
  return routed(
    `${session!.server}/Audio/${itemId}/universal` +
    qs({
      UserId: session!.userId,
      DeviceId: DEVICE_ID,
      ...tokenQuery(),
      Container: 'opus,mp3,aac,m4a,flac,webma,webm,wav,ogg',
      // mp3 in an mp3 file: Jellyfin answers aac-in-mp3 with an empty file.
      AudioCodec: 'mp3',
      TranscodingContainer: 'mp3',
      TranscodingProtocol: 'http',
      // Auto: the file as it is (lossless FLAC included); a chosen cap converts to MP3.
      MaxStreamingBitrate: getPrefs().maxBitrate > 0 ? getPrefs().maxBitrate : 140_000_000,
    })
  )
}

/** Build a playable HLS/transcode URL.
 *  IMPORTANT: do NOT append StartTimeTicks — on current Jellyfin this makes
 *  segment requests return HTTP 400 (hls.js networkError). Resume by seeking
 *  inside the full VOD playlist after MANIFEST_PARSED instead. */
export function transcodeUrl(transcodingUrl: string, _startTimeTicks = 0): string {
  // A friend's answer already carries the full address (see peers.ts).
  let url = withToken(/^https?:/i.test(transcodingUrl) ? transcodingUrl : `${session!.server}${transcodingUrl}`)
  // Strip StartTimeTicks if JF or a caller already put it on the URL.
  url = url.replace(/([?&])StartTimeTicks=\d+&?/gi, '$1').replace(/[?&]$/, '')
  return url
}

interface PlaybackReport {
  itemId: string
  mediaSourceId: string
  playSessionId: string
  positionTicks: number
  isPaused?: boolean
}

export function reportPlaybackStart(r: PlaybackReport) {
  return request('/Sessions/Playing', {
    method: 'POST',
    body: {
      ItemId: r.itemId,
      MediaSourceId: r.mediaSourceId,
      PlaySessionId: r.playSessionId,
      PositionTicks: r.positionTicks,
      CanSeek: true,
      PlayMethod: 'DirectPlay',
    },
  }).catch(() => {})
}

export function reportPlaybackProgress(r: PlaybackReport) {
  return request('/Sessions/Playing/Progress', {
    method: 'POST',
    body: {
      ItemId: r.itemId,
      MediaSourceId: r.mediaSourceId,
      PlaySessionId: r.playSessionId,
      PositionTicks: r.positionTicks,
      IsPaused: r.isPaused ?? false,
      CanSeek: true,
    },
  }).catch(() => {})
}

export function reportPlaybackStopped(r: PlaybackReport, keepalive = false) {
  return request('/Sessions/Playing/Stopped', {
    method: 'POST',
    keepalive,
    body: {
      ItemId: r.itemId,
      MediaSourceId: r.mediaSourceId,
      PlaySessionId: r.playSessionId,
      PositionTicks: r.positionTicks,
    },
  }).catch(() => {})
}

export function stopActiveEncoding(playSessionId: string, keepalive = false) {
  return request(
    '/Videos/ActiveEncodings' + qs({ deviceId: DEVICE_ID, playSessionId }),
    { method: 'DELETE', keepalive },
  ).catch(() => {})
}

// ---------- Remote subtitles (Jellyfin subtitle plugins, e.g. OpenSubtitles) ----------

export interface JfRemoteSubtitle {
  Id?: string
  Name?: string
  ProviderName?: string
  Format?: string
  DownloadCount?: number
  CommunityRating?: number
  IsHashMatch?: boolean
  ThreeLetterISOLanguageName?: string
  HearingImpaired?: boolean
}

export function searchRemoteSubtitles(itemId: string, language = 'eng'): Promise<JfRemoteSubtitle[]> {
  return request<JfRemoteSubtitle[]>(
    `/Items/${itemId}/RemoteSearch/Subtitles/${encodeURIComponent(language)}`,
  )
}

export function downloadRemoteSubtitle(itemId: string, subtitleId: string): Promise<void> {
  return request<void>(
    `/Items/${itemId}/RemoteSearch/Subtitles/${encodeURIComponent(subtitleId)}`,
    { method: 'POST' },
  )
}

// ---------- Images ----------

export interface ImageOpts {
  maxWidth?: number
  maxHeight?: number
  tag?: string
  quality?: number
}

export function imageUrl(itemId: string, type: string, opts: ImageOpts = {}): string {
  if (!session) return ''
  let maxWidth = opts.maxWidth
  let quality = opts.quality ?? 90
  if (__WEBOS__) {
    // TV SoCs choke on decoding hundreds of large JPEGs — the #1 scroll-lag
    // cost. Cards render ~180px wide at 1080p, so cap what we ask Jellyfin
    // for (it resizes server-side and caches the result).
    const cap = type === 'Primary' ? 240 : type === 'Backdrop' || type === 'Thumb' ? 1280 : 480
    maxWidth = Math.min(maxWidth ?? cap, cap)
    quality = Math.min(quality, 80)
  }
  return routed(
    `${session.server}/Items/${itemId}/Images/${type}` +
      qs({
        maxWidth,
        maxHeight: opts.maxHeight,
        tag: opts.tag,
        quality,
        ...tokenQuery(session.token),
      }),
  )
}

export function splashscreenUrl(server: string): string {
  return `${server}/Branding/Splashscreen?format=jpg&quality=90`
}

/** Best primary (poster) image for an item, falling back to series art for episodes. */
/** How wide a card's poster is fetched. A TV decodes every one on a small chip, so it gets the size
 *  its cards are drawn at (about 180 layout px at the chosen zoom), not a retina screen's. */
const POSTER_WIDTH = IS_TV ? Math.max(240, Math.min(480, Math.ceil((getPrefs().uiScale * 210) / 80) * 80)) : 480

export function posterUrl(item: {
  Id: string
  ImageTags?: Record<string, string>
  SeriesId?: string
  SeriesPrimaryImageTag?: string
}, maxWidth = POSTER_WIDTH): string | null {
  if (item.ImageTags?.Primary) {
    return imageUrl(item.Id, 'Primary', { maxWidth, tag: item.ImageTags.Primary })
  }
  if (item.SeriesId && item.SeriesPrimaryImageTag) {
    return imageUrl(item.SeriesId, 'Primary', { maxWidth, tag: item.SeriesPrimaryImageTag })
  }
  return null
}

/** Best wide/backdrop image: own backdrop, parent backdrop, or own thumb. */
export function backdropUrl(item: {
  Id: string
  BackdropImageTags?: string[]
  ParentBackdropItemId?: string
  ParentBackdropImageTags?: string[]
  ImageTags?: Record<string, string>
}, maxWidth = 1920): string | null {
  if (item.BackdropImageTags?.length) {
    return imageUrl(item.Id, 'Backdrop', { maxWidth, tag: item.BackdropImageTags[0] })
  }
  if (item.ParentBackdropItemId && item.ParentBackdropImageTags?.length) {
    return imageUrl(item.ParentBackdropItemId, 'Backdrop', {
      maxWidth,
      tag: item.ParentBackdropImageTags[0],
    })
  }
  if (item.ImageTags?.Thumb) {
    return imageUrl(item.Id, 'Thumb', { maxWidth, tag: item.ImageTags.Thumb })
  }
  return null
}

/** Episode thumbnail: own primary (16:9 for episodes), else series backdrop. */
export function episodeThumbUrl(item: {
  Id: string
  ImageTags?: Record<string, string>
  ParentBackdropItemId?: string
  ParentBackdropImageTags?: string[]
}, maxWidth = 480): string | null {
  if (item.ImageTags?.Primary) {
    return imageUrl(item.Id, 'Primary', { maxWidth, tag: item.ImageTags.Primary })
  }
  return backdropUrl(item, maxWidth)
}

export function logoUrl(item: { Id: string; ImageTags?: Record<string, string> }, maxWidth = 500): string | null {
  if (item.ImageTags?.Logo) {
    return imageUrl(item.Id, 'Logo', { maxWidth, tag: item.ImageTags.Logo })
  }
  return null
}
