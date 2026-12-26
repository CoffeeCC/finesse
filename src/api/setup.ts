/** Client for the Finesse server's setup + system APIs (/api/setup, /api/system). */

import { mediaBrowserAuthHeader, withToken } from './client'
import { finesseApi } from '../lib/finesseServer'

const CODE_KEY = 'finesse.setupCode'

export function getSetupCode(): string {
  try {
    return sessionStorage.getItem(CODE_KEY) ?? ''
  } catch {
    return ''
  }
}

export function setSetupCode(code: string) {
  try {
    if (code) sessionStorage.setItem(CODE_KEY, code)
    else sessionStorage.removeItem(CODE_KEY)
  } catch {
    /* private mode */
  }
}

export class ApiError extends Error {
  status: number
  details?: unknown
  constructor(status: number, message: string, details?: unknown) {
    super(message)
    this.status = status
    this.details = details
  }
}

async function call<T>(method: string, path: string, body?: unknown, opts: { admin?: boolean; timeoutMs?: number } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const code = getSetupCode()
  if (code) headers['X-Finesse-Setup-Code'] = code
  if (opts.admin !== false) {
    try {
      headers.Authorization = mediaBrowserAuthHeader()
    } catch {
      /* not signed in (setup) */
    }
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 30000)
  let res: Response
  try {
    res = await fetch(finesseApi(path), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal })
  } catch (e) {
    throw new ApiError(0, (e as Error).name === 'AbortError' ? 'Finesse took too long to answer' : 'Can’t reach Finesse')
  } finally {
    clearTimeout(timer)
  }
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!res.ok) {
    const d = data as { error?: string; details?: unknown } | null
    throw new ApiError(res.status, d?.error || res.statusText || 'Request failed', d?.details)
  }
  return data as T
}

// ---------- types ----------

export interface Verdict {
  ok: boolean
  message: string
  detail?: Record<string, unknown>
}

export interface SystemItem extends Verdict {
  id: 'docker' | 'data' | 'root' | 'tun' | 'gpu' | 'ports' | 'machine' | string
  title: string
}

export interface VpnProvider {
  id: string
  name: string
  wireguard: boolean
  openvpn: boolean
  help: string
}

export interface SetupInfo {
  state: string
  mode: string
  /** What runs the apps: Docker, or this PC's own Windows programs. */
  host?: 'docker' | 'native'
  /** Windows: this PC's connected network adapters, VPN-looking ones first. */
  adapters?: { name: string; vpn: boolean }[]
  defaults: { timezone: string; root: string; data: string; puid: number; pgid: number; gpu: boolean; dataLabel?: string | null; lanHost?: string | null }
  vpnProviders: VpnProvider[]
  indexerSuggestions: { name: string; url: string }[]
  /** Search sites Prowlarr already has, for content that is free to share: no account, address or key. */
  builtinIndexers?: { id: string; name: string; note: string }[]
  catalog: { id: string; name: string; role: string; image: string }[]
  lastError: string | null
}

export interface UsenetServer {
  name: string
  host: string
  port: number
  ssl: boolean
  username: string
  password: string
  connections: number
  priority?: number
}

export interface Indexer {
  name: string
  kind: 'newznab' | 'torznab'
  /** Left out for one of Prowlarr's built-in sites (named by `definition`). */
  url?: string
  apiKey?: string
  definition?: string
}

export interface VpnDoc {
  provider: string
  type: 'wireguard' | 'openvpn'
  wireguard?: { privateKey: string; addresses?: string; presharedKey?: string; endpointIp?: string; endpointPort?: number; publicKey?: string }
  openvpn?: { username: string; password: string }
  countries?: string[]
}

export interface EmailDoc {
  host: string
  port: number
  secure?: boolean
  username?: string
  password?: string
  from: string
}

export interface SetupDoc {
  admin: { username: string; password: string }
  server?: { name?: string; language?: string; country?: string; timezone?: string }
  libraries?: { movies?: boolean; shows?: boolean; music?: boolean; games?: boolean; samples?: boolean }
  games?: { igdb?: { clientId: string; clientSecret: string }; steamGridDbKey?: string; screenscraper?: { username: string; password: string } }
  downloads?: { usenet?: { servers: UsenetServer[] } | null; torrents?: { vpn?: VpnDoc; adapter?: string } | null; indexers?: Indexer[] }
  /** Consoles: the emulators Finesse downloads (install), and their folders. */
  emulators?: EmulatorSettings
  quality?: { preset?: '720p' | '1080p' | '4k' | 'any' }
  remoteAccess?: { method: 'none' | 'tailscale' | 'cloudflare'; tailscale?: { authKey: string; hostname?: string }; cloudflare?: { token: string; publicUrl: string } }
  publicUrl?: string
  email?: EmailDoc | null
  options?: { exposeJellyfinPort?: boolean; jellyfinPort?: number }
}

export interface Problem {
  path: string
  message: string
}

export type StepState = 'pending' | 'running' | 'done' | 'error' | 'skipped'
export interface RunStatus {
  state: 'idle' | 'running' | 'done' | 'error'
  steps: { id: string; title: string; state: StepState; detail?: string; progress?: number }[]
  log: string[]
  warnings: string[]
  error?: string
  startedAt?: string
  finishedAt?: string
  services?: string[]
  setup?: string
}

// ---------- setup ----------

export const setupApi = {
  checkCode: () => call<{ ok: boolean }>('POST', '/api/setup/code', undefined, { admin: false }),
  info: () => call<SetupInfo>('GET', '/api/setup/info'),
  checkSystem: () => call<{ ok: boolean; items: SystemItem[] }>('POST', '/api/setup/check/system', undefined, { timeoutMs: 60000 }),
  /** A finished server: its last setup, with every secret masked (KEEP). null on older installs. */
  current: () => call<{ doc: SetupDoc | null }>('GET', '/api/setup/current'),
  checkUsenet: (s: UsenetServer) => call<Verdict>('POST', '/api/setup/check/usenet', s, { timeoutMs: 45000 }),
  checkIndexer: (ix: Indexer) => call<Verdict>('POST', '/api/setup/check/indexer', ix, { timeoutMs: 45000 }),
  checkAdapter: (adapter: string) => call<Verdict>('POST', '/api/setup/check/adapter', { adapter }),
  checkVpn: (v: VpnDoc) => call<Verdict & { problems?: Problem[] }>('POST', '/api/setup/check/vpn', v, { timeoutMs: 240000 }),
  validate: (d: SetupDoc) => call<{ ok: boolean; problems: Problem[] }>('POST', '/api/setup/validate', d),
  apply: (d: SetupDoc) => call<RunStatus>('POST', '/api/setup/apply', d),
  status: () => call<RunStatus>('GET', '/api/setup/status'),
  /** "I already have these apps": find them (keys stay on the server), check one, connect them all. */
  existingScan: () => call<ExistingScan>('POST', '/api/setup/existing/scan', {}, { admin: false, timeoutMs: 90000 }),
  existingCheck: (b: { id: ExistingId } & ExistingEntry) => call<Verdict & { version?: string; url?: string }>('POST', '/api/setup/existing/check', b, { admin: false, timeoutMs: 45000 }),
  existingConnect: (b: Partial<Record<ExistingId, ExistingEntry & { skip?: boolean }>>) =>
    call<{ ok: boolean; results: Partial<Record<ExistingId, Verdict & { version?: string }>> }>('POST', '/api/setup/existing/connect', b, { admin: false, timeoutMs: 90000 }),
}

export type ExistingId = 'jellyfin' | 'sonarr' | 'radarr' | 'lidarr' | 'prowlarr' | 'sabnzbd' | 'qbittorrent'
export interface ExistingEntry {
  url?: string
  apiKey?: string
  username?: string
  password?: string
}
export interface ExistingFound {
  id: ExistingId
  name: string
  state: 'ready' | 'needs-login' | 'needs-key' | 'stopped' | 'unreachable' | 'not-found'
  message: string
  where?: string
  url?: string
  version?: string
  username?: string
  others?: number
}
export interface ExistingScan {
  apps: ExistingFound[]
  looked: string[]
}

// ---------- system (admins) ----------

export type ServiceState = 'running' | 'starting' | 'restarting' | 'stopped' | 'paused' | 'missing' | 'unreachable'

export type BackupPart = 'settings' | 'apps' | 'watch' | 'requests' | 'games'
export interface BackupFile {
  name: string
  size: number
  at: string
  parts?: BackupPart[]
}
export interface BackupPartInfo {
  id: BackupPart
  label: string
  detail: string
  available: boolean
  bytes: number
  why?: string
}

/** Preview clips (server/src/stack/clips.ts): bundle and adopt alike. */
export interface PreviewStatus {
  enabled: boolean
  state: 'making' | 'idle' | 'blocked' | 'off'
  /** Why clips can't be made, or are waiting. */
  reason: string | null
  where: string | null
  made: number
  pending: number
  total: number
  failed: number
  removed: number
  lastRun: string | null
}

export interface SystemStatus {
  version: string
  web: string | null
  mode: 'bundle' | 'adopt'
  setup: { state: string; completedAt: string | null; running: boolean }
  stack: { root: string; data: string; services: string[]; quality?: string; paused: string[]; jellyfinPort: number | null } | null
  updates: { auto: boolean; lastStackUpdate: string | null }
  busy: boolean
  previews?: PreviewStatus
  games?: { enabled: boolean; folder: string | null; job: { state: 'idle' | 'working' | 'done' | 'error'; detail?: string; error?: string } }
  streaming?: { enabled: boolean; job: { state: 'idle' | 'working' | 'done' | 'error'; detail?: string; error?: string } }
  backup?: { job: { state: 'idle' | 'working' | 'done' | 'error'; step?: string; file?: BackupFile; error?: string } }
  health: {
    checkedAt: string | null
    docker: boolean
    network: boolean
    services: { id: string; name: string; role: string; state: ServiceState; detail?: string; image: string; updatePending: boolean; startedAt?: string }[]
    vpn: { connected: boolean; publicIp?: string; country?: string; city?: string; error?: string } | null
    disks: { label: string; path: string; total: number; free: number }[]
    backups: { last: string | null; files: BackupFile[]; error?: string }
    events: { at: string; level: 'info' | 'warn' | 'error'; message: string }[]
  }
}

/** What a server adds to "Report a problem" (administrators only), secrets already taken out. */
export interface ServerReport {
  version: string
  web: string
  mode: string
  platform: string
  node: string
  setup: string
  features: string[]
  uptimeHours: number
  problems: string[]
}

export const systemApi = {
  report: () => call<ServerReport>('GET', '/api/report'),
  status: (refresh = false) => call<SystemStatus>('GET', `/api/system/status${refresh ? '?refresh' : ''}`, undefined, { timeoutMs: 60000 }),
  restart: (id: string) => call<{ ok: boolean }>('POST', `/api/system/services/${id}/restart`, undefined, { timeoutMs: 90000 }),
  stop: (id: string) => call<{ ok: boolean }>('POST', `/api/system/services/${id}/stop`, undefined, { timeoutMs: 90000 }),
  start: (id: string) => call<{ ok: boolean }>('POST', `/api/system/services/${id}/start`, undefined, { timeoutMs: 90000 }),
  logs: async (id: string, tail = 300) => {
    const res = await fetch(finesseApi(`/api/system/services/${id}/logs?tail=${tail}`), { headers: { Authorization: mediaBrowserAuthHeader() } })
    if (!res.ok) throw new ApiError(res.status, 'Couldn’t load the logs')
    return res.text()
  },
  updateApps: () => call<{ updated: string[] }>('POST', '/api/system/update-apps', {}, { timeoutMs: 900000 }),
  setPreviews: (enabled: boolean) => call<{ enabled: boolean }>('PUT', '/api/system/previews', { enabled }),
  setGames: (enabled: boolean, steamGridDbKey?: string) => call<{ job: unknown }>('PUT', '/api/system/games', { enabled, ...(steamGridDbKey ? { steamGridDbKey } : {}) }),
  setStreaming: (enabled: boolean) => call<{ job: unknown }>('PUT', '/api/system/streaming', { enabled }),
  streamingCheck: () => call<StreamingCheck>('GET', '/api/system/streaming/check', undefined, { timeoutMs: 60000 }),
  makePreviews: () => call<{ started: boolean }>('POST', '/api/system/previews'),
  previews: () => call<PreviewStatus>('GET', '/api/system/previews'),
  setAutoUpdates: (auto: boolean) => call<{ auto: boolean }>('PUT', '/api/system/updates', { auto }),
  backupParts: () => call<{ parts: BackupPartInfo[] }>('GET', '/api/system/backups/parts'),
  /** Starts a backup in the background; follow it in status().backup.job. */
  startBackup: (parts: BackupPart[]) => call<{ job: unknown }>('POST', '/api/system/backups', { parts }),
  /** A one-time link the browser can download directly (big backups never pass through memory). */
  backupLink: async (name: string) => finesseApi((await call<{ url: string }>('POST', `/api/system/backups/${encodeURIComponent(name)}/link`)).url),
  email: () => call<{ email: (Omit<EmailDoc, 'password'> & { hasPassword: boolean }) | null; publicUrl: string | null }>('GET', '/api/system/email'),
  saveEmail: (body: { email?: (Partial<EmailDoc> & { keepPassword?: boolean }) | null; publicUrl?: string | null }) =>
    call<{ email: (Omit<EmailDoc, 'password'> & { hasPassword: boolean }) | null; publicUrl: string | null }>('PUT', '/api/system/email', body),
  testEmail: (to: string) => call<{ ok: boolean }>('POST', '/api/system/email/test', { to }, { timeoutMs: 45000 }),
}

// ---------- Groups: libraries shared between Finesse servers ----------

export interface Friend {
  id: string
  name: string
}
export interface GroupsOverview {
  name: string
  publicUrl: string | null
  libraries: { id: string; name: string; type: string | null }[]
  /** Servers that watch ours. */
  links: { id: string; name: string; url: string | null; libraries: string[]; createdAt: string; lastSeen: string | null; viewers: string[] }[]
  /** Servers whose libraries we watch. */
  friends: (Friend & { url: string; addedAt: string })[]
  codes: number
  offers: { id: string; name: string; url: string; at: string }[]
}

export const groupsApi = {
  /** Everyone at home: the friends' servers this one watches. */
  friends: () => call<{ friends: Friend[] }>('GET', '/api/groups/friends'),
  overview: () => call<GroupsOverview>('GET', '/api/groups'),
  createCode: (libraries: string[]) => call<{ code: string; expires: string }>('POST', '/api/groups/codes', { libraries }),
  setLinkLibraries: (id: string, libraries: string[]) => call<{ ok: boolean }>('PUT', `/api/groups/links/${id}`, { libraries }),
  removeLink: (id: string) => call<{ ok: boolean }>('DELETE', `/api/groups/links/${id}`),
  addFriend: (url: string, code: string) => call<Friend>('POST', '/api/groups/friends', { url, code }, { timeoutMs: 45000 }),
  removeFriend: (id: string) => call<{ ok: boolean }>('DELETE', `/api/groups/friends/${id}`),
  offer: (id: string, libraries: string[]) => call<{ ok: boolean }>('POST', `/api/groups/friends/${id}/offer`, { libraries }, { timeoutMs: 45000 }),
  acceptOffer: (id: string) => call<Friend>('POST', `/api/groups/offers/${id}/accept`, undefined, { timeoutMs: 45000 }),
  dismissOffer: (id: string) => call<{ ok: boolean }>('DELETE', `/api/groups/offers/${id}`),
  /** Administrators: is a friend's server reachable, and still sharing with us? */
  checkFriend: (id: string) => call<FriendHealth>('POST', `/api/groups/friends/${id}/check`, undefined, { timeoutMs: 30000 }),
}

export interface FriendHealth {
  checkedAt: string
  state: 'ok' | 'unreachable' | 'revoked' | 'busy' | 'outdated' | 'error'
  message: string
  libraries?: number
}

// ---------- Game streaming (Wolf + Moonlight) ----------

export interface StreamApp {
  id: string
  title: string
  hdr: boolean
  icon: boolean
  /** Wolf UI: what Moonlight opens to reach the profiles' apps. */
  launcher?: true
  /** A Steam game shortcut: the game's Steam app id (for its artwork). */
  steam?: number
  /** A Lutris game shortcut: its id in Lutris. */
  lutris?: number
  /** Artwork beyond Wolf's icon may be had (SteamGridDB, Lutris's cover). */
  art?: true
  /** Which row it goes in. */
  kind?: 'steam' | 'lutris' | 'emulator' | 'app'
  /** Last played (Unix seconds). */
  lastPlayed?: number
  /** Time played (seconds). */
  playtime?: number
  /** Running now: a game waiting in Wolf, or an app open in a stream. */
  running?: true
  /** Hidden from the Games page by an administrator. */
  hidden?: true
}

export interface LutrisGame {
  id: number
  name: string
  lastPlayed: number
  playtime: number
  added: boolean
}

export interface BrowserCheck {
  ready: boolean
  items: { id: string; ok: boolean; title: string; detail: string; fix: string[] }[]
}

export interface SteamGame {
  appId: number
  name: string
  size: number
  /** Already a shortcut in Wolf. */
  added: boolean
}

export interface StreamProfile {
  id: string
  name: string
  apps: StreamApp[]
}

/** What game streaming needs from the server (Settings → Games, before turning it on). */
export interface StreamingCheck {
  gpu: 'nvidia' | 'intel-amd' | null
  allGood: boolean
  items: { id: string; ok: boolean; title: string; detail: string; fix?: string[] }[]
  /** Why Wolf can't run on this server at all; it isn't offered then. */
  blocked?: string
}

export interface StreamingAdmin {
  ok: boolean
  error?: string
  pending: { id: string; ip: string }[]
  /** `open`: Moonlight is open on it right now. */
  devices: { id: string; name: string | null; pairedAt: string | null; open?: boolean }[]
}

export type EmulatorId = 'pcsx2' | 'dolphin' | 'rpcs3' | 'cemu' | 'switch' | 'esde'

/** One of Finesse's emulator apps in Wolf: the RomM consoles it plays, and the profiles that have it. */
export interface StreamEmulator {
  id: EmulatorId
  title: string
  consoles: string[]
  profiles: string[]
  /** A game can be started in an open Moonlight session from Finesse. */
  play: boolean
}

/** The emulator apps' settings (host paths, as Wolf sees them). */
export interface EmulatorSettings {
  apps: EmulatorId[]
  switchEmulator?: 'ryujinx' | 'eden'
  paths: { roms?: string; emulators?: string; firmware?: string; keys?: string; saves?: string }
  folders?: Partial<Record<EmulatorId, { firmware?: string; keys?: string }>>
  profiles?: string[]
  /** Emulators Finesse downloads for you. */
  install?: InstallId[]
  managedDir?: string
}

/** The emulators Finesse can download (one per console family). */
export type InstallId = 'pcsx2' | 'dolphin' | 'rpcs3' | 'cemu' | 'eden'

export interface ConsoleNeed {
  label: string
  required: boolean
  ok: boolean
  detail: string
  folder: string | null
  what?: 'firmware' | 'keys'
}

export interface ConsoleView {
  id: InstallId
  name: string
  consoles: string
  version: string
  size: number
  official: boolean
  source: string
  license: string
  added: boolean
  download: { state: 'missing' | 'queued' | 'downloading' | 'checking' | 'ready' | 'update' | 'failed'; received: number; size: number; error: string | null; installed: string | null }
  own: boolean
  ready: boolean
  needs: ConsoleNeed[]
}

export const consolesApi = {
  /** `notes`: what's wrong for the whole list, in plain words (Finesse can't find its downloads folder on the server…). */
  list: () => call<{ consoles: ConsoleView[]; folders: EmulatorSettings['paths']; notes?: string[] }>('GET', '/api/emulators/consoles'),
  change: (body: { add?: InstallId[]; remove?: InstallId[]; update?: InstallId[] }) => call<{ consoles: ConsoleView[]; notes?: string[] }>('POST', '/api/emulators/consoles', body, { timeoutMs: 60000 }),
  uploadNeed: async (id: InstallId, what: 'firmware' | 'keys', file: File): Promise<{ ok: boolean; fileName: string; consoles: ConsoleView[] }> => {
    const res = await fetch(
      finesseApi(`/api/emulators/consoles/${encodeURIComponent(id)}/upload?what=${encodeURIComponent(what)}&name=${encodeURIComponent(file.name)}`),
      {
        method: 'POST',
        headers: {
          Authorization: mediaBrowserAuthHeader(),
          'Content-Type': 'application/octet-stream',
        },
        body: file,
      },
    )
    const text = await res.text()
    let data: unknown = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = text
    }
    if (!res.ok) {
      const d = data as { error?: string; details?: unknown } | null
      throw new ApiError(res.status, d?.error || res.statusText || 'Upload failed', d?.details)
    }
    return data as { ok: boolean; fileName: string; consoles: ConsoleView[] }
  },
}

export interface EmulatorReadiness {
  id: EmulatorId
  title: string
  name: string
  consoles: string[]
  ready: boolean
  items: { label: string; state: 'ok' | 'missing' | 'unseen'; required: boolean; detail: string }[]
}

export interface StreamSession {
  id: string
  ip: string
  /** The name it was paired under, when it was paired through Finesse. */
  name?: string | null
  app: string | null
}

export const streamingApi = {
  /** Everyone at home: what Wolf can stream. */
  apps: () =>
    call<{ ok: boolean; apps: StreamApp[]; profiles?: StreamProfile[]; emulators?: StreamEmulator[]; steam?: boolean; error?: string; gpuWarning?: { used: number; total: number; wolf: number } }>(
      'GET',
      '/api/streaming',
    ),
  iconUrl: (id: string) => withToken(finesseApi(`/api/streaming/apps/${encodeURIComponent(id)}/icon`)),
  /** SteamGridDB art or Lutris's cover, for apps that aren't Steam games. */
  artUrl: (id: string) => withToken(finesseApi(`/api/streaming/apps/${encodeURIComponent(id)}/art`)),
  lutrisGames: () => call<{ ok: boolean; games: LutrisGame[]; error?: string }>('GET', '/api/streaming/lutris', undefined, { timeoutMs: 60000 }),
  addLutris: (id: number | 'all') => call<{ ok: boolean; added: number; title: string }>('POST', '/api/streaming/lutris/shortcuts', id === 'all' ? { all: true } : { id }, { timeoutMs: 120000 }),
  removeLutris: (id: number) => call<{ ok: boolean }>('DELETE', `/api/streaming/lutris/shortcuts/${id}`, undefined, { timeoutMs: 30000 }),
  /** Administrators: the stream quality for games in Finesse's page, and Wolf's self-restart. */
  streamSettings: () => call<{ quality: string; autoRestartWolf: boolean }>('GET', '/api/streaming/settings'),
  saveStreamSettings: (s: { quality?: string; autoRestartWolf?: boolean }) => call<{ quality: string; autoRestartWolf: boolean }>('PUT', '/api/streaming/settings', s),
  /** Administrators: what playing in Finesse's page needs. */
  browserCheck: () => call<BrowserCheck>('GET', '/api/streaming/browser/check', undefined, { timeoutMs: 20000 }),
  /** A Steam shortcut's cover art. */
  steamArtUrl: (appId: number) => withToken(finesseApi(`/api/streaming/steam/art/${appId}`)),
  /** Administrators: the games installed in Wolf's Steam, and which are shortcuts already. */
  steamGames: () => call<{ ok: boolean; games: SteamGame[]; sync?: boolean; error?: string }>('GET', '/api/streaming/steam', undefined, { timeoutMs: 60000 }),
  addSteam: (appId: number) => call<{ ok: boolean; title: string }>('POST', '/api/streaming/steam/shortcuts', { appId }, { timeoutMs: 60000 }),
  /** Every installed game that isn't a tile yet. */
  addAllSteam: () => call<{ ok: boolean; added: number }>('POST', '/api/streaming/steam/shortcuts', { all: true }, { timeoutMs: 120000 }),
  /** Keep tiles in step with what's installed (checked every few minutes; once now when turned on). */
  steamSync: (on: boolean) => call<{ ok: boolean; on: boolean; added: number; removed: number }>('PUT', '/api/streaming/steam/sync', { on }, { timeoutMs: 120000 }),
  /** Administrators: hide an app from the Games page, or show it again. */
  setHidden: (title: string, hidden: boolean) => call<{ ok: boolean }>('PUT', '/api/streaming/hidden', { title, hidden }),
  removeSteam: (appId: number) => call<{ ok: boolean }>('DELETE', `/api/streaming/steam/shortcuts/${appId}`, undefined, { timeoutMs: 30000 }),
  admin: () => call<StreamingAdmin>('GET', '/api/streaming/admin'),
  /** Administrators: Wolf's graphics memory and what's running in it. */
  wolf: () =>
    call<{ container: string | null; gpus: { name: string; used: number; total: number; wolf: number }[] | null; games: number; streams: number }>('GET', '/api/streaming/wolf', undefined, { timeoutMs: 20000 }),
  restartWolf: () => call<{ ok: boolean }>('POST', '/api/streaming/wolf/restart', undefined, { timeoutMs: 60000 }),
  pair: (request: string, pin: string, name: string) =>
    call<{ ok: boolean; error?: string; device?: { id: string; name: string } }>('POST', '/api/streaming/pair', { request, pin, name }, { timeoutMs: 30000 }),
  remove: (id: string) => call<{ ok: boolean }>('DELETE', `/api/streaming/devices/${encodeURIComponent(id)}`),
  rename: (id: string, name: string) => call<{ ok: boolean; device: { id: string; name: string } }>('PUT', `/api/streaming/devices/${encodeURIComponent(id)}`, { name }),
  /** Administrators: the emulator apps, their folders, and what each still needs. */
  emulators: () => call<{ settings: EmulatorSettings | null; readiness: EmulatorReadiness[]; profiles: { id: string; name: string }[] }>('GET', '/api/streaming/emulators'),
  saveEmulators: (s: EmulatorSettings) =>
    call<{ ok: boolean; error?: string; profiles?: string[]; changed?: boolean; readiness: EmulatorReadiness[] }>('PUT', '/api/streaming/emulators', s, { timeoutMs: 60000 }),
  /** Moonlight sessions open right now. */
  sessions: () => call<{ ok: boolean; sessions: StreamSession[]; error?: string }>('GET', '/api/streaming/sessions'),
  /** Start one of Wolf's apps (a Steam game, Kodi…) in an open Moonlight session. */
  launch: (app: string, session: string) => call<{ ok: boolean; app: string }>('POST', '/api/streaming/launch', { app, session }, { timeoutMs: 30000 }),
  /** A way into the stream port, to play one of Wolf's apps in this page (Moonlight-Web). */
  browser: (app: string) => call<{ port: number; ticket: string; play: string; join: boolean }>('POST', '/api/streaming/browser', { app }, { timeoutMs: 30000 }),
  /** The page still shows this game (every 30 s); and it's done with it (Wolf's session ends). */
  browserAlive: (play: string) => call<{ ok: boolean }>('POST', '/api/streaming/browser/alive', { play }),
  closeBrowser: (play: string) => call<{ ok: boolean }>('POST', '/api/streaming/browser/close', { play }, { timeoutMs: 15000 }),
  /** Quit game, for a game played in this page. */
  quitBrowser: (play: string) => call<{ ok: boolean }>('POST', '/api/streaming/browser/quit', { play }, { timeoutMs: 30000 }),
  /** Start a RomM game in an open Moonlight session. */
  play: (rom: number, session: string, profile?: string) => call<{ ok: boolean; app: string }>('POST', '/api/streaming/play', { rom, session, profile }, { timeoutMs: 30000 }),
}

// ---------- Browser play (Selkies) ----------

export interface PlaySession {
  id: string
  title: string
  emulator: EmulatorId
  state: 'starting' | 'ready' | 'error'
  detail: string | null
  error: string | null
  /** The player's page on the Finesse server (/play/<id>/). */
  url: string
}

export const playApi = {
  start: (rom: number, profile?: string) => call<PlaySession>('POST', '/api/play', { rom, profile }, { timeoutMs: 30000 }),
  get: (id: string) => call<PlaySession>('GET', `/api/play/${encodeURIComponent(id)}`),
  stop: (id: string) => call<{ ok: boolean }>('DELETE', `/api/play/${encodeURIComponent(id)}`),
  /** Ends the game as the page goes away (a request that outlives the page). */
  stopOnLeave: (id: string) => {
    try {
      void fetch(finesseApi(`/api/play/${encodeURIComponent(id)}`), { method: 'DELETE', keepalive: true, headers: { Authorization: mediaBrowserAuthHeader() } }).catch(() => {})
    } catch {
      /* signed out */
    }
  },
}

// ---------- Where new requests go (Settings → Downloads; server/src/requestDefaults.ts) ----------

export type RequestApp = 'radarr' | 'sonarr' | 'lidarr'

export interface RequestAppConfig {
  app: RequestApp
  profileName?: string
  profileId?: number
  rootFolder?: string
  source: 'settings' | 'setup' | 'none'
  stale?: boolean
}

export const requestDefaultsApi = {
  get: () => call<{ apps: RequestAppConfig[] }>('GET', '/api/requests/defaults'),
  /** Save a quality profile (by the app's id) and folder for one app; null goes back to setup's choice. */
  set: (app: RequestApp, profileId: number | null, rootFolder?: string) =>
    call<{ apps: RequestAppConfig[] }>('PUT', '/api/requests/defaults', { app, profileId, ...(rootFolder ? { rootFolder } : {}) }),
}

// ---------- Quality, made easy (server/src/qualityRules.ts) ----------

export type QualityApp = 'radarr' | 'sonarr'
export type Picture = 480 | 720 | 1080 | 2160
export type LanguageMode = 'original' | 'mine' | 'any'
export interface QualityProfileView {
  id: number
  name: string
  picture: Picture | null
  /** custom: someone's own rules decide (named in otherRules). */
  language: LanguageMode | 'custom'
  /** Someone's own rules that hold other languages back in this profile. */
  otherRules: string[]
}
export interface QualityAppView {
  app: QualityApp
  name: string
  /** The household's language as the apps name it; null when they don't know it. */
  household?: string | null
  bigFiles?: { allowed: boolean; canRestore: boolean }
  profiles?: QualityProfileView[]
  /** Set when the app couldn't be read. */
  error?: string
}

export const qualityApi = {
  get: () => call<{ apps: QualityAppView[] }>('GET', '/api/quality'),
  setProfile: (app: QualityApp, id: number, choice: { picture?: Picture; language?: LanguageMode }) =>
    call<QualityAppView>('PUT', `/api/quality/${app}/profiles/${id}`, choice),
  setBigFiles: (app: QualityApp, allowed: boolean) => call<QualityAppView>('PUT', `/api/quality/${app}/big-files`, { allowed }),
}

// ---------- Connected apps' own health (server/src/connections.ts) ----------

export interface ConnCheck {
  id: string
  name: string
  ok: boolean | null
  summary: string
  problems: string[]
  /** One click puts it right (Jellyfin's card on someone's own Jellyfin). */
  fix?: { label: string; gpu: string }
  /** Repairs Finesse makes in the app itself (server/src/connectionFixes.ts). */
  fixes?: { id: string; label: string; detail: string }[]
  /** Worth knowing, nothing wrong (a newer version of someone's own app). */
  notes?: string[]
  /** Direct link to open this app's own web UI when reachable from the browser. */
  openUrl?: string
}
export interface ConnReport {
  checkedAt: string
  apps: ConnCheck[]
  vpn: { ok: boolean | null; summary: string; source: 'gluetun' | 'inferred' } | null
  /** Repairs Finesse made by itself since the last look (newer servers); nothing to do about them. */
  autoFixed?: ConnAutoFix[]
}
export interface ConnAutoFix {
  app: string
  fix: string
  /** ISO time it was put right. */
  at: string
  /** What was wrong and what Finesse did, in words. */
  message: string
}
export const connectionsApi = {
  get: (refresh = false) => call<ConnReport>('GET', `/api/system/connections${refresh ? '?refresh' : ''}`, undefined, { timeoutMs: 60000 }),
  /** Runs one repair; answers with what it changed. */
  fix: (app: string, fix: string) => call<{ message: string }>('POST', '/api/system/connections/fix', { app, fix }, { timeoutMs: 60000 }),
}

// ---------- Automatic download rescue (server/src/downloadRescue.ts) ----------

export type RescueProblem = 'stalled' | 'slow' | 'failed' | 'import' | 'not-needed' | 'needs-person'

/** One thing the rescuer did (or decided it couldn't), newest first. */
export interface RescueEvent {
  at: string
  /** `movie-12`, `series-4`, `artist-9`: the download queue's keys. */
  key: string
  title: string
  what: 'filed' | 'swapped' | 'dropped' | 'gave-up' | 'unblocked'
  problem: RescueProblem
  reason: string
  via?: string
}

/** A stuck download it's keeping an eye on. */
export interface RescueWatch {
  key: string
  title: string
  problem: RescueProblem
  action: 'file' | 'swap' | 'drop' | 'report'
  reason: string
  dueAt?: string
  swaps: number
  exhausted: boolean
}

export interface RescueStatus {
  enabled: boolean
  stalledMinutes: number
  lastRun: string | null
  maxSwaps: number
  watching: RescueWatch[]
  log: RescueEvent[]
  prefer: 'usenet' | 'torrent' | null
  /** Both a Usenet and a torrent downloader are set up (so "prefer" means something). */
  both: boolean
  /** Search again now and then for what's still missing (server/src/keepLooking.ts). Not on servers before 3.3.1. */
  keepLooking?: boolean
  looked?: { at: string; key: string; title: string }[]
}

/** The server's range for the stalled wait (minutes). */
export const RESCUE_WAIT_RANGE = [15, 24 * 60] as const

export const downloadRescueApi = {
  /** null on a server from before automatic rescue (404). */
  get: async (): Promise<RescueStatus | null> => {
    try {
      return await call<RescueStatus>('GET', '/api/downloads/auto')
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null
      throw e
    }
  },
  set: (change: { enabled?: boolean; stalledMinutes?: number; prefer?: 'usenet' | 'torrent'; keepLooking?: boolean }) => call<RescueStatus>('PUT', '/api/downloads/auto', change),
  check: () => call<RescueStatus>('POST', '/api/downloads/auto/check', undefined, { timeoutMs: 60000 }),
}

// ---------- Library health (read-only; server/src/libraryHealth.ts) ----------

export interface LibraryFinding {
  kind: 'duplicate' | 'unfollowed' | 'short' | 'misfiled'
  title: string
  detail: string
  items: string[]
}
export const libraryHealthApi = {
  get: (refresh = false) => call<{ checkedAt: string; findings: LibraryFinding[]; skipped: string[] }>('GET', `/api/system/library-health${refresh ? '?refresh' : ''}`, undefined, { timeoutMs: 120000 }),
}

// ---------- Graphics (server/src/stack/graphics.ts, graphicsManager.ts) ----------

export interface GpuInfo {
  id: string
  vendor: 'nvidia' | 'intel' | 'amd' | 'other'
  name: string
  integrated: boolean
  pci?: string
  renderNode?: string
  uuid?: string
  vramMiB?: number
  /** Its test conversion worked (true), failed (false), or wasn't tried (null). */
  encodes: boolean | null
  /** Failed tests in a row while an app still uses it. */
  strikes?: number
  problem?: string
  sessionLimit: number | null
  decode: string[]
}
export interface GpuAssignmentInfo {
  gpu: string | null
  name: string | null
  accel: 'nvenc' | 'qsv' | 'vaapi' | 'none'
  why: string
}
export interface GraphicsPlanInfo {
  jellyfin: GpuAssignmentInfo & { maxTranscodes: number | null; shared: boolean; decode: string[] }
  wolf: GpuAssignmentInfo
  clipsNightOnly: boolean
  notes: string[]
}
export interface GraphicsInventoryInfo {
  checkedAt: string
  gpus: GpuInfo[]
  nvidiaRuntime: boolean
}
export type GraphicsStatus =
  | {
      mode: 'bundle'
      inventory: GraphicsInventoryInfo | null
      plan: GraphicsPlanInfo | null
      applied: { at: string; key: string; plan: GraphicsPlanInfo } | null
      pending: boolean
      /** Why part of the plan isn't in effect yet (someone watching, a change that failed). */
      waiting?: string | null
      /** The last look at the cards didn't finish: what's shown is from before. */
      unknown?: boolean
      override: { jellyfin?: string; wolf?: string }
      note: string | null
      /** Jellyfin has video settings of its own: Finesse's can be used in one click. */
      offer?: boolean
      streaming: boolean
      working: boolean
    }
  | {
      mode: 'adopt'
      inventory: GraphicsInventoryInfo | null
      check: ConnCheck | null
      jellyfin: { name: string; encoding: string | null } | null
      reason: string | null
    }
export const graphicsApi = {
  get: (refresh = false) => call<GraphicsStatus>('GET', `/api/system/graphics${refresh ? '?refresh' : ''}`, undefined, { timeoutMs: 180000 }),
  /** null or "auto": Finesse chooses. "cpu" (Jellyfin only): the processor. */
  choose: (pick: { jellyfin?: string | null; wolf?: string | null }) => call<{ override: { jellyfin?: string; wolf?: string } }>('PUT', '/api/system/graphics', pick),
  /** Finesse's video settings in Jellyfin, over Jellyfin's own (servers Finesse set up). */
  useOurEncoding: () => call<{ ok: boolean }>('POST', '/api/system/graphics/encoding', undefined, { timeoutMs: 60000 }),
  fixJellyfin: (gpu: string) => call<{ card: string }>('POST', '/api/system/graphics/jellyfin', { gpu }, { timeoutMs: 180000 }),
}
