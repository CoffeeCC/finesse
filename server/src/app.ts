// Assembles the Finesse server: settings, auth, routes, static web, proxies.
// `createApp()` returns an unstarted http.Server so tests can run it in-process.

import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { Auth, ensureSetupCode, tokenFrom } from './auth.ts'
import { SettingsStore, type Paths, type Settings } from './config.ts'
import { ApiError, readJson, Router, sendError, sendJson } from './http/core.ts'
import { safeFile, sendFile, serveWeb, WebRoot } from './http/static.ts'
import { registerGroups } from './groups.ts'
import { registerMoments } from './moments.ts'
import { openLists } from './lists.ts'
import { registerSmartCollections } from './smartCollections.ts'
import { Parental, registerParental } from './parental.ts'
import { registerQueues } from './queues.ts'
import { openSaves, registerGameSaves } from './gameSaves.ts'
import { registerParties } from './parties.ts'
import { registerMomentCollections } from './momentCollections.ts'
import { Access } from './access.ts'
import { join, posix } from 'node:path'
import { registerStreaming, syncEmulators } from './streaming.ts'
import { downloadsFor, registerConsoles } from './emuapi.ts'
import { Docker } from './stack/docker.ts'
import { caPem } from './tls.ts'
import { savedTailscaleCert } from './tailscale.ts'
import { playState, registerPlay } from './play.ts'
import { InviteStore, registerInvites } from './invites.ts'
import { registerUploads, Uploads } from './uploads.ts'
import { Deleter, registerDeletions } from './deletions.ts'
import { Jellyfin, VERSION } from './jellyfin.ts'
import { logger } from './log.ts'
import { registerReport } from './report.ts'
import { handleUpgrade, registerServiceProxies } from './services.ts'
import { registerRequestDefaults } from './requestDefaults.ts'
import { Roku, registerRoku } from './roku.ts'
import { registerQualityRules } from './qualityRules.ts'
import { registerGameStore, type GameStore } from './gamestore/routes.ts'
import { plugPipeline } from './gamestore/wiring.ts'
import { registerRetro } from './retro/routes.ts'
import { registerAlbumRequests } from './albumRequests.ts'
import { checkConnections, type ConnCheck, type ConnReport } from './connections.ts'
import { ConnectionRepairLoop, FixError } from './connectionFixes.ts'
import { registerDownloadRescue } from './downloadRescue.ts'
import { libraryHealth, type LibraryHealth } from './libraryHealth.ts'
import { GitHubReleases, registerWebUpdate, WebUpdater } from './update.ts'

const log = logger('http')

export interface AppDeps {
  settings: SettingsStore
  jf: Jellyfin
  auth: Auth
  web: WebRoot
  router: Router
  releases: GitHubReleases
  invites: InviteStore
  updater?: WebUpdater
  /** Playing Wolf games in Finesse's page (Moonlight-Web on FINESSE_STREAM_PORT). */
  browserStream?: import('./browserStream.ts').BrowserStream
  /** The game store: its catalogue and requests; the pipeline plugs in here. */
  gameStore?: GameStore
  /** More rows for Connected apps (the system plugin adds Jellyfin's video conversion). */
  connectionChecks?: ((refresh: boolean) => Promise<ConnCheck | null>)[]
  connectionRepairs?: ConnectionRepairLoop
  downloadRescue?: ReturnType<typeof registerDownloadRescue>
}

/** Hook for later phases (setup, stack, system) to add routes. */
export type Plugin = (deps: AppDeps) => void

// The games API lives under /games/api, /games/assets and /games/sgdb; other
// /games/… paths are app pages (a game, the player) that must reload fine.
const CORS_PREFIXES = ['/api/', '/arr/', '/invite-api/', '/games/api/', '/games/assets/', '/games/sgdb/']

function features(s: Settings) {
  const svc = s.services
  return {
    requests: Boolean(svc.radarr?.url || svc.sonarr?.url || svc.lidarr?.url),
    movies: Boolean(svc.radarr?.url),
    shows: Boolean(svc.sonarr?.url),
    music: Boolean(svc.lidarr?.url),
    usenet: Boolean(svc.sabnzbd?.url),
    torrents: Boolean(svc.qbittorrent?.url),
    games: Boolean(svc.romm?.url),
    /** SteamGridDB has a key (extra box art); without one the app doesn't ask it. */
    sgdb: Boolean(svc.steamgriddb?.apiKey),
    streaming: Boolean(s.streaming?.socket),
    /** Browser play (Selkies): emulators set up and Docker reachable. */
    play: playState.available,
    invites: true,
    email: Boolean(s.email?.host),
    webUpdates: true,
    system: s.mode === 'bundle',
    /** Drop files on the app and they land in the libraries (servers Finesse set up). */
    addMedia: s.mode === 'bundle' && Boolean(s.stack) && s.setup.state === 'ready',
    /** Flag a moment / recommend a title to people here and friends' servers. */
    moments: true,
    /** Rule-based collections each person keeps (smartCollections.ts). */
    smartCollections: true,
    /** Shortlists to pick something to watch together (queues.ts). */
    queues: true,
    /** Moments kept in collections, shared with chosen people (momentCollections.ts). */
    momentCollections: true,
    /** Per-profile rating limits (parental.ts). */
    parental: true,
    /** Watching one title together, in step (parties.ts). */
    parties: true,
    /** The game store (gamestore/): an administrator turned it on. */
    gameStore: s.gameStore?.enabled === true,
  }
}

export function createApp(opts: { paths?: Paths; plugins?: Plugin[] } = {}): { server: Server; deps: AppDeps } {
  const settings = new SettingsStore(opts.paths)
  settings.ensureSaved()
  const jf = new Jellyfin(settings)
  const auth = new Auth(settings, jf)
  const p = settings.paths
  const web = new WebRoot({ baked: p.bakedWeb, updated: p.updatedWeb, legacy: p.legacyDist })
  const releases = new GitHubReleases(settings)
  const invites = new InviteStore(p.invitesDb)
  const router = new Router()
  const deps: AppDeps = { settings, jf, auth, web, router, releases, invites }

  // Discovery: lets the app (and the TV) learn what it's talking to.
  router.get('/api/finesse', ({ req, res }) => {
    const s = settings.get()
    // This machine's address at home (the Windows installer sets it). Only said to someone already on a local address, so it never leaves the house.
    const asked = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase()
    const onLocalNetwork = /^(localhost|\[?::1\]?|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(asked) || asked.endsWith('.local')
    const lanHost = onLocalNetwork ? process.env.FINESSE_LAN_HOST || null : null
    sendJson(res, 200, {
      name: 'finesse',
      version: VERSION,
      web: web.current().version,
      mode: s.mode,
      instanceId: s.instanceId,
      jellyfin: s.jellyfin.url ? { path: '/jellyfin' } : null,
      // host: what runs the apps (the Windows service sets FINESSE_HOST=native), so help text names commands that exist there.
      setup: { state: s.setup.state, needsCode: s.mode === 'bundle' && s.setup.state !== 'ready', host: process.env.FINESSE_HOST === 'native' ? 'native' : 'docker' },
      features: features(s),
      publicUrl: s.publicUrl ?? null,
      lanHost,
      /** Finesse's own HTTPS port (FINESSE_HTTPS_PORT), for features that need a secure page. */
      httpsPort: Number(process.env.FINESSE_HTTPS_PORT || 0) || null,
      /** Where Wolf games play in Finesse's page (FINESSE_STREAM_PORT, https), when it's set up. */
      streamPort: Number(process.env.FINESSE_STREAM_PORT || 0) || null,
      requests: s.requests ? { profiles: s.requests.profiles } : undefined,
    })
  })
  router.get('/api/health', ({ res }) => sendJson(res, 200, { status: 'ok', version: VERSION }))

  // One-time HTTP → HTTPS session handoff (60 s TTL, consumed on first read) so switching to the
  // HTTPS port for in-browser game streaming never dumps the user back to the sign-in screen.
  const handoffs = new Map<string, { payload: Record<string, unknown>; expiresAt: number }>()
  router.post('/api/handoff', async ({ req, res }) => {
    const user = await auth.requireUser(req)
    const body = await readJson<Record<string, unknown>>(req)
    if (typeof body.token !== 'string' || !body.token || typeof body.userId !== 'string' || body.userId !== user.id || typeof body.server !== 'string') {
      throw new ApiError(400, 'Invalid session handoff payload')
    }
    const now = Date.now()
    for (const [k, v] of handoffs) if (v.expiresAt <= now) handoffs.delete(k)
    if (handoffs.size >= 100) {
      const oldest = handoffs.keys().next().value
      if (oldest) handoffs.delete(oldest)
    }
    const code = randomBytes(32).toString('hex')
    handoffs.set(code, {
      payload: {
        server: body.server,
        token: body.token,
        userId: user.id,
        userName: typeof body.userName === 'string' ? body.userName : user.name,
        isAdmin: user.isAdmin,
      },
      expiresAt: now + 60_000,
    })
    res.setHeader('Cache-Control', 'no-store')
    sendJson(res, 200, { code })
  })
  router.get('/api/handoff/:code', ({ params, res }) => {
    res.setHeader('Cache-Control', 'no-store')
    const code = params.code ?? ''
    const entry = handoffs.get(code)
    handoffs.delete(code)
    if (!entry || entry.expiresAt <= Date.now()) throw new ApiError(404, 'Handoff expired')
    sendJson(res, 200, entry.payload)
  })

  // Secure connection: Finesse's certificate authority (a public certificate: safe to hand to anyone at
  // home; it's what a device installs to trust Finesse), and the Tailscale address with a real certificate.
  router.get('/api/tls', ({ res }) => {
    const port = Number(process.env.FINESSE_HTTPS_PORT || 0) || null
    const ts = savedTailscaleCert(settings.paths.configDir)
    sendJson(res, 200, { httpsPort: port, ca: Boolean(port && caPem(settings.paths.configDir)), tailscaleUrl: port && ts ? `https://${ts.name}:${port}/finesse/` : null })
  })
  router.get('/api/tls/ca.crt', ({ res }) => {
    const ca = caPem(settings.paths.configDir)
    if (!ca) throw new ApiError(404, 'Finesse hasn’t made its certificate yet (FINESSE_HTTPS_PORT isn’t set)')
    res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="finesse-ca.crt"', 'Cache-Control': 'no-store' })
    res.end(ca)
  })
  registerReport(router, { settings, auth, info: () => ({ version: VERSION, web: web.current().version ?? 'unknown', features: features(settings.get()) }) })

  registerInvites(router, { store: invites, jf, auth, settings })
  const parental = new Parental({ settings, jf, auth })
  const groups = registerGroups(router, { settings, jf, auth, parental })
  registerParental(router, { settings, auth, parental, jf })
  const lists = openLists(join(p.configDir, 'lists.db'))
  const access = new Access({ jf, groups, settings })
  access.limited = (userId) => parental.limitOf(userId) !== null
  access.ratingAllows = (userId, raw) => parental.allows(userId, raw)
  const moments = registerMoments(router, { settings, jf, auth, groups, parental, access })
  registerSmartCollections(router, { auth, db: lists })
  registerQueues(router, { auth, settings, db: lists, access })
  registerGameSaves(router, { auth, db: openSaves(join(p.configDir, 'saves.db'), lists) })
  registerParties(router, { auth, settings, access })
  registerMomentCollections(router, { auth, settings, db: lists, access, momentFor: moments.momentFor })
  deps.browserStream = registerStreaming(router, { settings, auth })
  const uploads = new Uploads(settings)
  registerUploads(router, { uploads, auth })
  registerDeletions(router, { deleter: new Deleter(settings), auth })
  registerRequestDefaults(router, { settings, auth })
  registerRoku(router, { auth, roku: new Roku(jf) })
  registerQualityRules(router, { settings, auth })
  deps.gameStore = registerGameStore(router, { settings, auth })
  plugPipeline(deps.gameStore, settings, { log: (t) => log.warn(t) })
  registerRetro(router, { settings, auth })
  registerAlbumRequests(router, { settings, auth, parental })
  deps.downloadRescue = registerDownloadRescue(router, { settings, auth })
  // Each connected app's own health (Settings → Server, finesse doctor): bundle and adopt alike.
  let conns: { at: number; report: Promise<ConnReport> } | null = null
  const repairs = new ConnectionRepairLoop(settings, { docker: new Docker(), changed: () => { conns = null } })
  deps.connectionRepairs = repairs
  router.get('/api/system/connections', async ({ req, res, url }) => {
    await auth.requireAdmin(req)
    // Its tests ask indexers and download clients: at most once a minute unless asked.
    if (!conns || url.searchParams.has('refresh') || Date.now() - conns.at > 60_000) {
      const refresh = url.searchParams.has('refresh')
      const report = Promise.all([checkConnections(settings.get()), ...(deps.connectionChecks ?? []).map((f) => f(refresh).catch(() => null))]).then(([r, ...more]) => ({
        ...r,
        apps: [...r.apps, ...more.filter((x): x is ConnCheck => Boolean(x))],
      }))
      const entry = { at: Date.now(), report }
      conns = entry
      void report.catch(() => { if (conns === entry) conns = null })
    }
    sendJson(res, 200, { ...await conns.report, autoFixed: repairs.autoFixed })
  })
  // One-click repairs for what that finds (connectionFixes.ts).
  router.post('/api/system/connections/fix', async ({ req, res }) => {
    await auth.requireAdmin(req)
    const body = await readJson<{ app?: unknown; fix?: unknown } | null>(req)
    const { app, fix } = body ?? {}
    if (typeof app !== 'string' || typeof fix !== 'string' || !app || !fix) throw new ApiError(400, 'Say which app and which fix')
    try {
      const message = await repairs.fix(app, fix)
      log.info(`connections: ${fix} for ${app}`)
      sendJson(res, 200, { message })
    } catch (e) {
      if (e instanceof FixError) throw new ApiError(409, e.message)
      throw new ApiError(502, 'The connected app did not finish the repair. Check its status, then try again.')
    } finally {
      conns = null // the next look is a fresh one
    }
  })
  // Library health: read-only (libraryHealth.ts). It reads whole libraries, so at most every 5 minutes unless asked.
  let libHealth: { at: number; report: Promise<LibraryHealth> } | null = null
  router.get('/api/system/library-health', async ({ req, res, url }) => {
    await auth.requireAdmin(req)
    if (!libHealth || url.searchParams.has('refresh') || Date.now() - libHealth.at > 300_000) {
      const report = libraryHealth(settings.get(), (path) => jf.request(path, { timeoutMs: 60000 }))
      libHealth = { at: Date.now(), report }
      report.catch(() => (libHealth = null))
    }
    try {
      sendJson(res, 200, await libHealth.report)
    } catch {
      throw new ApiError(502, 'Couldn’t read the library from Jellyfin. Check Jellyfin is running, then try again.')
    }
  })
  setInterval(() => uploads.sweep(), 3600e3).unref()
  const play = registerPlay(router, { settings, auth })
  registerConsoles(router, {
    settings,
    auth,
    docker: new Docker(),
    downloads: downloadsFor(p.configDir),
    // Moonlight gets the apps too, when game streaming is on.
    sync: async (e) => {
      const socket = settings.get().streaming?.socket
      if (socket) await syncEmulators(socket, e, { uid: settings.get().stack?.puid ?? 1000, gid: settings.get().stack?.pgid ?? 1000 })
    },
  })
  const updater = new WebUpdater(web, releases, VERSION)
  deps.updater = updater
  registerWebUpdate(router, { auth, updater })
  for (const plugin of opts.plugins ?? []) plugin(deps)
  registerServiceProxies(router, { settings, auth, parental })

  // Whether a viewer may see an item, asked of Jellyfin with their own sign-in (its library rules apply).
  const seen = new Map<string, { ok: boolean; at: number }>()
  const inFlight = new Map<string, Promise<boolean>>()
  const canSee = async (token: string, userId: string, itemId: string) => {
    const key = `${userId}:${itemId}`
    const hit = seen.get(key)
    if (hit && Date.now() - hit.at < 10 * 60000) return hit.ok
    let pending = inFlight.get(key)
    if (!pending) {
      pending = jf.request(`/Items/${itemId}?userId=${userId}`, { token })
        .then(() => true, () => false)
        .then((ok) => {
          seen.delete(key)
          if (seen.size >= 20000) {
            const oldest = seen.keys().next()
            if (!oldest.done) seen.delete(oldest.value)
          }
          seen.set(key, { ok, at: Date.now() })
          return ok
        })
        .finally(() => inFlight.delete(key))
      inFlight.set(key, pending)
    }
    return pending
  }

  const server = createServer(async (req, res) => {
    const started = Date.now()
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      return sendJson(res, 400, { error: 'Invalid request URL' })
    }
    const raw = url.pathname
    // The app lives under /finesse/ (its build base). Bare "/" goes there.
    if (raw === '/' || raw === '') {
      res.writeHead(302, { Location: '/finesse/' })
      return void res.end()
    }
    let path = raw === '/finesse' ? '/' : raw.startsWith('/finesse/') ? raw.slice('/finesse'.length) : raw
    const isApi = CORS_PREFIXES.some((pre) => path.startsWith(pre)) || path === '/invite-api'
    const isPreview = path.startsWith('/previews/')
    if (isApi || isPreview) {
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Emby-Token, X-Emby-Authorization, X-Finesse-Setup-Code, If-Match, If-None-Match')
      // Headers the app reads from another origin (the TV app runs from file://).
      res.setHeader('Access-Control-Expose-Headers', 'ETag, X-Saved-At')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        return void res.end()
      }
    }
    if (isApi && path.length > 1 && path.endsWith('/') && !path.startsWith('/arr/') && !path.startsWith('/games/')) path = path.replace(/\/+$/, '')
    try {
      const handled = await router.dispatch({ req, res, path, url })
      if (!handled) {
        // Preview clips: the config dir first, then whatever the web root carries.
        // They're clips of your library, so for signed-in viewers only.
        if (isPreview) {
          // A <video> can't send a header: the app's cookie (same origin) or, from another origin, ApiKey.
          const who = await auth.requireUser(req, { cookie: 'finesse_media_token', query: url.searchParams })
          // Checked as the file that would be served (decoded, normalised), and only in its one
          // canonical form: "/previews//<id>.mp4" or "%62…" can't slip past the checks below.
          let clean: string
          try {
            clean = posix.normalize(decodeURIComponent(path))
          } catch {
            throw new ApiError(404, 'Not found')
          }
          const clip = /^\/previews\/([0-9a-f]{32})(?:\.(?:720|1080))?\.mp4$/.exec(clean)
          if (!clip && clean !== '/previews/manifest.json' && clean !== '/previews/manifest-hd.json') throw new ApiError(404, 'Not found')
          path = clean
          // A clip is of one item: someone who can't see that item (a library they're not in) can't see its clip.
          if (clip && !who.Policy?.IsAdministrator && !(await canSee(tokenFrom(req, { cookie: 'finesse_media_token', query: url.searchParams })!, who.Id, clip[1]!))) {
            throw new ApiError(404, 'Not found')
          }
          // A limited profile (parental.ts) doesn't get clips of titles over its limit.
          if (clip && !(await parental.allows(who.Id, clip[1]!))) throw new ApiError(404, 'Not found')
          const hit = safeFile(p.previews, path.slice('/previews'.length))
          // A browser may cache a clip for its signed-in viewer.
          if (hit) return void sendFile(req, res, hit.file, hit.stat, path, { 'Cache-Control': clip ? 'private, max-age=86400' : 'private, no-store', Vary: 'Cookie, Authorization' })
          // No clips made yet (a fresh server): an empty list, not an error.
          if (path === '/previews/manifest.json') return void sendJson(res, 200, [])
          if (path === '/previews/manifest-hd.json') return void sendJson(res, 200, {})
        }
        if (isApi || path.startsWith('/jellyfin')) throw new ApiError(404, 'Not found')
        if (!serveWeb(req, res, web, path)) sendJson(res, 404, { error: 'Not found' })
      }
    } catch (e) {
      if (!(e instanceof ApiError) || e.status >= 500) log.warn(`${req.method} ${raw} → ${e instanceof ApiError ? e.status : 500}`, e instanceof ApiError ? e.message : e)
      sendError(res, e)
    } finally {
      const ms = Date.now() - started
      if (ms > 5000 && !path.startsWith('/jellyfin')) log.debug(`${req.method} ${raw} took ${ms}ms`)
    }
  })

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    try {
      if (!play.upgrade(req, socket, head) && !handleUpgrade(settings, req, socket, head, parental)) socket.destroy()
    } catch {
      socket.destroy()
    }
  })

  // Keep-alive sockets shouldn't hold shutdown open for long.
  server.keepAliveTimeout = 65000
  server.headersTimeout = 66000
  // Receiving a request (not answering it: a film can stream for hours) has a limit, so a client
  // that dribbles bytes can't hold a connection forever. Generous: a 16 MB upload chunk on a slow line.
  server.requestTimeout = 15 * 60000

  return { server, deps }
}

export { ensureSetupCode }
