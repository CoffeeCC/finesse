import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { SelectMenu } from '../components/Menu'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { copyText } from '../lib/clipboard'
import { IS_TV, TOUCH_UI } from '../lib/device'
import { requestTiltPermission } from '../lib/depth'
import { BITRATE_OPTIONS, PREVIEW_QUALITY_OPTIONS, UI_SCALE_OPTIONS, applyReduceMotion, applyUiScale, getPrefs, setPrefs, type Prefs } from '../lib/settings'
import { useAuth } from '../auth/AuthContext'
import { useToast } from '../components/Toast'
import { createUser, ApiError, getSession, setAccentPref, setPreviewQualityPref } from '../api/client'
import { rememberOpenProfile } from '../lib/openProfiles'
import { ACCENT_PRESETS, applyAccent, getStoredAccent, setStoredAccent } from '../lib/accent'
import { currentVersion } from '../lib/webosUpdate'
import { applyClientUpdate, beginServerUpdate, useClientUpdate, useServerRun, useServerUpdate } from '../lib/appUpdate'
import { SparkIcon } from '../components/Update'
import { playSelect, playNav } from '../lib/sound'
import { useFinesse } from '../lib/finesseServer'
import { DONATE_URL, PROJECT_URL } from '../lib/project'
import SystemPanel, { TvServerAddress } from './settings/SystemPanel'
import GameStoreAdmin from './settings/GameStoreAdmin'
import ConnectDevices from '../components/ConnectDevices'
import ReportProblem from '../components/ReportProblem'
import GroupsAdmin from './settings/GroupsAdmin'
import DownloadsSettings, { DownloadRescue } from './settings/DownloadsSettings'
import QualitySettings from './settings/QualitySettings'
import ConnectionsHealth, { connectionProblems, useConnections } from './settings/ConnectionsHealth'
import { searchSettings, slug, visibleSections, type Ctx, type Entry, type SectionDef, type SectionId } from './settings/catalog'
import LibraryHealth from './settings/LibraryHealth'
import PreviewClips from './settings/PreviewClips'
import GraphicsAdmin from './settings/GraphicsAdmin'
import ParentalAdmin from './settings/ParentalAdmin'
import { StreamingSettings } from './settings/StreamingAdmin'
import SecureConnection from './settings/SecureConnection'
import {
  createInvite,
  deleteInvite,
  emailInvite,
  getServerUpdate,
  inviteShareUrls,
  listInviteLibraries,
  listInvites,
  InviteError,
  type InviteAdmin,
} from '../api/invite'

const inputClass =
  'w-full rounded-lg bg-ink-800 border border-white/10 px-3 py-2 text-sm outline-none focus:border-accent-500 transition-colors'

function CreateUserForm() {
  const toast = useToast()
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const mismatch = password !== '' && password !== confirm

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (mismatch) {
      setError('Passwords don’t match')
      return
    }
    setError('')
    setBusy(true)
    try {
      const user = await createUser({ name: name.trim(), password: password || undefined })
      // Jellyfin no longer says which accounts have no password: remember this one on this
      // device so its profile opens with one click, as promised above.
      const server = getSession()?.server
      if (!password && server) rememberOpenProfile(localStorage, server, user.Id, true)
      toast(`Account "${name.trim()}" created`)
      setName('')
      setPassword('')
      setConfirm('')
    } catch (err) {
      setError(err instanceof ApiError && err.status === 400 ? 'That username is already taken' : 'Could not create the account')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit}>
      <label className="block text-sm font-medium text-ink-200 mb-1">Create account</label>
      <p className="text-xs text-ink-400 mb-3">
        Adds a new sign-in to this server. Leave the password blank for a one-click
        profile, like the others on the login screen.
      </p>
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Username"
        autoComplete="off"
        className={inputClass}
      />
      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder="Password (optional)"
        autoComplete="new-password"
        className={`${inputClass} mt-2`}
      />
      {password && (
        <input
          type="password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          placeholder="Confirm password"
          autoComplete="new-password"
          className={`${inputClass} mt-2`}
        />
      )}
      {error && <p className="mt-2 text-sm text-red-400">{error}</p>}
      <button
        type="submit"
        disabled={busy || !name.trim() || mismatch}
        className="mt-3 rounded-lg bg-accent-fill hover:brightness-110 disabled:opacity-50 px-4 py-2 text-sm font-semibold text-white active:scale-[0.98] transition-all"
      >
        {busy ? 'Creating…' : 'Create account'}
      </button>
    </form>
  )
}

type Scope = 'device' | 'account'

/** "This device" / "Your account": what follows you, and what stays put. */
function ScopeTag({ scope }: { scope: Scope }) {
  return (
    <span className={`mt-1 inline-block text-[11px] font-semibold ${scope === 'account' ? 'text-accent-300' : 'text-ink-400'}`}>
      {scope === 'account' ? 'Your account · syncs everywhere' : 'This device'}
    </span>
  )
}

function Toggle({
  label,
  hint,
  checked,
  onChange,
  scope,
}: {
  label: string
  hint?: string
  checked: boolean
  onChange: (v: boolean) => void
  scope?: Scope
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-setting={slug(label)}
      onClick={() => onChange(!checked)}
      className="w-full flex items-center justify-between gap-4 py-3.5 text-left"
    >
      <span>
        <span className="block text-sm font-semibold text-white">{label}</span>
        {hint && <span className="block text-[13px] leading-snug text-ink-400 mt-0.5">{hint}</span>}
        {scope && <ScopeTag scope={scope} />}
      </span>
      <span
        className={`shrink-0 h-7 w-12 rounded-full p-1 transition-colors ${
          checked ? 'bg-accent-fill' : 'bg-ink-700'
        }`}
      >
        <span
          className={`block h-5 w-5 rounded-full bg-white transition-transform ${
            checked ? 'translate-x-5' : ''
          }`}
        />
      </span>
    </button>
  )
}

/** A labelled setting with a control underneath (menus, swatches, sliders). */
function Field({ label, hint, scope, children }: { label: string; hint?: string; scope?: Scope; children: ReactNode }) {
  return (
    <div className="py-4" data-setting={slug(label)}>
      <p className="text-sm font-semibold text-white">{label}</p>
      {hint && <p className="text-[13px] leading-snug text-ink-400 mt-0.5">{hint}</p>}
      {scope && <ScopeTag scope={scope} />}
      <div className="mt-3">{children}</div>
    </div>
  )
}

const WIDE_TRIGGER =
  'w-full sm:w-80 flex items-center justify-between gap-3 h-10 rounded-lg bg-ink-800 border border-white/10 px-3 text-sm text-ink-200 hover:border-white/20 transition-colors'

const SECTION_CARD = 'rounded-2xl bg-ink-900/60 border border-white/5 px-5 divide-y divide-white/5'

/** The accent, live, on the parts it actually colours. */
function AccentPreview() {
  return (
    <div className="flex items-center gap-4 rounded-xl bg-ink-950/60 border border-white/5 p-4">
      <div className="relative h-24 w-16 shrink-0 rounded-lg bg-ink-700 ring-2 ring-accent-400 ring-offset-2 ring-offset-ink-950 overflow-hidden">
        <div className="absolute bottom-0 inset-x-0 h-1 bg-black/50">
          <div className="h-full w-3/5 bg-accent-400" />
        </div>
      </div>
      <div className="min-w-0 space-y-2.5">
        <div className="flex flex-wrap gap-2">
          <span className="inline-flex h-8 items-center rounded-lg bg-white px-3 text-xs font-semibold text-ink-950">Resume</span>
          <span className="inline-flex h-8 items-center rounded-lg bg-accent-fill px-3 text-xs font-semibold text-white">Request</span>
          <span className="inline-flex h-8 items-center rounded-full bg-accent-500/15 border border-accent-400/50 px-3 text-xs text-accent-300">Genre: Mystery</span>
        </div>
        <p className="text-xs text-ink-400">
          Focus rings, progress, links like <span className="text-accent-300 font-semibold">See all</span>, and filled buttons.
        </p>
      </div>
    </div>
  )
}

/** This device's version (web: reloads into what the NAS serves; TV: pulls its
 *  OTA bundle from GitHub) and, for admins, the server's (installs the latest
 *  GitHub release on the NAS). See lib/appUpdate. */
function UpdatesSection({ isAdmin }: { isAdmin: boolean }) {
  const toast = useToast()
  const client = useClientUpdate()
  const server = useServerUpdate()
  const run = useServerRun()
  const [busy, setBusy] = useState(false)
  const [showNotes, setShowNotes] = useState(false)
  const running = __WEBOS__ ? currentVersion() : __APP_VERSION__
  const ready = client.data

  const queryClient = useQueryClient()
  const check = async () => {
    // "This app" only compares this browser with what the server serves. An admin
    // also needs to hear about a release the server hasn't installed yet.
    const [r, s] = await Promise.all([
      client.refetch(),
      isAdmin && !__WEBOS__ ? getServerUpdate(true).catch(() => null) : Promise.resolve(null),
    ])
    if (s) queryClient.setQueryData(['serverUpdate'], s)
    if (r.error) toast(r.error instanceof Error ? r.error.message : 'Couldn’t check for updates', 'error')
    else if (r.data) return
    else if (s?.available && s.latest) toast(`Finesse ${s.latest} is out — update the server just below`)
    // The server couldn't ask GitHub: say so, rather than "latest" on a guess.
    else if (s?.error) toast(`Couldn’t check for a new Finesse: ${s.error}`, 'error')
    else toast('You’re on the latest version')
  }
  const install = async () => {
    if (!ready) return
    setBusy(true)
    try {
      await applyClientUpdate(ready)
    } catch (e) {
      setBusy(false)
      toast(e instanceof Error ? e.message : 'Update failed', 'error')
    }
  }

  const btn =
    'inline-flex h-10 items-center gap-2 rounded-lg px-4 text-sm font-semibold transition-colors disabled:opacity-50'
  const primary = `${btn} bg-accent-fill text-white hover:brightness-110`
  const secondary = `${btn} bg-white/10 border border-white/15 text-white hover:bg-white/15`
  const s = server.data
  const noEndpoint = server.error instanceof InviteError && server.error.status === 404

  return (
    <div className={SECTION_CARD}>
      <div className="py-4" data-setting="updates-app">
        <p className="text-sm font-semibold text-white">{__WEBOS__ ? 'This TV' : 'This app'}</p>
        <p className="text-[13px] text-ink-400 mt-0.5">
          Version <span className="font-mono text-ink-200">{running}</span>
          {' · '}
          {client.isFetching
            ? 'checking…'
            : ready
              ? <span className="text-accent-300 font-semibold">Finesse {ready.version} is ready</span>
              : client.isError
                ? 'couldn’t check'
                : 'up to date'}
        </p>
        <div className="mt-3">
          {ready ? (
            <button type="button" onClick={install} disabled={busy} className={primary}>
              <SparkIcon />
              {busy ? (ready.kind === 'ota' ? 'Downloading…' : 'Updating…') : `Update to ${ready.version}`}
            </button>
          ) : (
            <button type="button" onClick={check} disabled={client.isFetching} className={secondary}>
              {client.isFetching ? 'Checking…' : 'Check for updates'}
            </button>
          )}
        </div>
      </div>

      {isAdmin && !__WEBOS__ && (
        <div className="py-4" data-setting="updates-server">
          <p className="text-sm font-semibold text-white">Server</p>
          {noEndpoint ? (
            <p className="text-[13px] leading-snug text-ink-400 mt-0.5">
              This server doesn’t have the update service enabled yet. Update Finesse the way it was installed to enable one-click updates here.
            </p>
          ) : server.isError ? (
            <p className="text-[13px] text-ink-400 mt-0.5">
              {server.error instanceof Error ? server.error.message : 'Couldn’t reach the update service'}
            </p>
          ) : (
            <>
              <p className="text-[13px] text-ink-400 mt-0.5">
                Serving <span className="font-mono text-ink-200">{s?.current ?? (s ? 'an older build' : '…')}</span>
                {s?.latest && (
                  <>
                    {' · latest release '}
                    <span className="font-mono text-ink-200">{s.latest}</span>
                  </>
                )}
                {s?.error && ` · ${s.error}`}
              </p>
              {s?.serverBehind && (
                <div role="status" className="mt-3 rounded-xl border border-amber-400/30 bg-amber-400/[0.07] px-4 py-3 text-[13px] leading-relaxed text-amber-100">
                  <p className="font-semibold text-amber-200">The server is behind{s.server ? ` (it’s on ${s.server})` : ''}</p>
                  <p className="mt-1 text-amber-100/90">
                    Only these screens update from here, so newer features won’t work until the server does.{' '}
                    {s.stuck ? (
                      <>
                        This server was built on its own machine, so it can’t update itself. Switch its image to{' '}
                        <code className="rounded bg-white/10 px-1 py-0.5 font-mono text-[12px]">ghcr.io/coffeecc/finesse:latest</code>; after that, updates here
                        include the server.
                      </>
                    ) : (
                      'Update the server the way it was installed.'
                    )}
                  </p>
                </div>
              )}
              {s?.available && s.notes && (
                <div className="mt-2">
                  <p className={`text-[13px] leading-relaxed text-ink-300 whitespace-pre-line ${showNotes ? '' : 'line-clamp-4'}`}>{s.notes}</p>
                  {(s.notes.length > 220 || s.notes.split('\n').length > 4) && (
                    <button
                      type="button"
                      onClick={() => setShowNotes((v) => !v)}
                      className="mt-1 text-xs font-medium text-accent-300 hover:text-accent-200"
                    >
                      {showNotes ? 'Show less' : 'Show more'}
                    </button>
                  )}
                </div>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                {s?.available ? (
                  <button
                    type="button"
                    onClick={() => void beginServerUpdate(s.latest, s.kind)}
                    disabled={run.phase === 'running'}
                    className={primary}
                  >
                    <SparkIcon />
                    Update everyone to {s.latest}
                  </button>
                ) : (
                  <button type="button" onClick={() => void server.refetch()} disabled={server.isFetching} className={secondary}>
                    {server.isFetching ? 'Checking…' : 'Check GitHub'}
                  </button>
                )}
              </div>
              <p className="mt-2 text-[12px] text-ink-400">
                Installs the latest GitHub release on this server. Everyone gets an “Update” button; TVs update themselves.
              </p>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** Light up the setting a search (or a link) jumped to, and put focus on it for the remote. */
function flashSetting(el: HTMLElement) {
  const reduce = document.documentElement.classList.contains('reduce-motion') || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  el.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' })
  const target = el.matches('button, a, input, select, textarea') ? el : el.querySelector<HTMLElement>('button, a[href], input, select, textarea')
  target?.focus({ preventScroll: true })
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--color-accent-400').trim() || '#7589d8'
  el.animate?.(
    [
      { outline: `2px solid ${accent}`, outlineOffset: '4px', borderRadius: '12px' },
      { outline: `2px solid ${accent}`, outlineOffset: '4px', borderRadius: '12px', offset: 0.6 },
      { outline: '2px solid transparent', outlineOffset: '4px', borderRadius: '12px' },
    ],
    { duration: reduce ? 1200 : 2200, easing: 'ease-out' },
  )
}

/** Old links (/settings#settings-server) → the page and the setting they meant. */
const LEGACY: Record<string, [SectionId, string?]> = {
  'settings-server': ['health'],
  'settings-streaming': ['games', 'streaming'],
  'settings-consoles': ['games', 'streaming'],
  'settings-groups': ['people', 'groups'],
  'settings-downloads': ['downloads'],
}

const AdminTag = () => <span className="rounded bg-ink-800 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-ink-400">Admin</span>

export default function SettingsPage() {
  const { session, logout } = useAuth()
  const toast = useToast()
  const [prefs, setLocal] = useState<Prefs>(getPrefs())
  const [accent, setAccent] = useState(getStoredAccent())
  const { info: finesseInfo } = useFinesse()
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const [query, setQuery] = useState('')
  const admin = !!session?.isAdmin

  const ctx: Ctx = { admin, tv: IS_TV, webos: __WEBOS__, touch: TOUCH_UI, features: finesseInfo?.features ?? {} }
  const sections = visibleSections(ctx)
  const legacy = LEGACY[location.hash.replace(/^#/, '')]
  const wanted = params.get('s') ?? legacy?.[0]
  const active: SectionId = sections.find((x) => x.id === wanted)?.id ?? (sections.some((x) => x.id === 'playback') ? 'playback' : sections[0]!.id)
  const at = params.get('at') ?? legacy?.[1] ?? null
  const page = sections.find((x) => x.id === active)!

  const conns = useConnections(admin)
  const attention = admin ? connectionProblems(conns.data) : 0

  const update = (patch: Partial<Prefs>) => {
    const next = setPrefs(patch)
    setLocal(next)
  }

  const chooseAccent = (name: string) => {
    setAccent(name)
    applyAccent(name)
    setStoredAccent(name)
    setAccentPref(name).catch(() => {})
  }

  /** Opens a page (and lights up one setting on it). Back goes to the page you were on. */
  const open = (id: SectionId, anchor?: string) => {
    setQuery('')
    const next = new URLSearchParams()
    next.set('s', id)
    if (anchor) next.set('at', anchor)
    setParams(next, { replace: !params.get('s') && !location.hash })
    if (!anchor) window.scrollTo({ top: 0 })
  }

  // After the page draws (panels load on their own), find the setting and light it up.
  useEffect(() => {
    if (!at) return
    let tries = 0
    const t = window.setInterval(() => {
      const el = document.querySelector<HTMLElement>(`[data-setting="${at}"]`)
      if (!el && ++tries < 30) return
      window.clearInterval(t)
      if (el) flashSetting(el)
    }, 100)
    return () => window.clearInterval(t)
  }, [at, active])

  // Phones: keep the open page's chip in view in the scrolling row (centred, gliding there).
  const chipRow = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const row = chipRow.current
    const el = row?.querySelector<HTMLElement>('[aria-current="page"]')
    if (!el || !row || row.scrollWidth <= row.clientWidth) return
    const left = el.offsetLeft - row.offsetLeft - (row.clientWidth - el.clientWidth) / 2
    const reduce = document.documentElement.classList.contains('reduce-motion') || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    if (typeof row.scrollTo === 'function') row.scrollTo({ left, behavior: reduce ? 'auto' : 'smooth' })
    else row.scrollLeft = left
  }, [active])
  const searchBox = useRef<HTMLInputElement>(null)

  const results = searchSettings(query, ctx)
  const searching = query.trim().length > 0
  const pick = (e: Entry) => open(e.section, e.anchor ?? slug(e.label))

  // Phones: chips (the open one solid). Desktop: a quiet list whose open page gets a soft pill
  // and an accent bar at its edge. One look for every page, the server ones included.
  const navButton = (x: SectionDef) => {
    const on = !searching && active === x.id
    return (
    <button
      key={x.id}
      type="button"
      onClick={() => open(x.id)}
      aria-current={on ? 'page' : undefined}
      className={`relative shrink-0 flex items-center gap-2 h-9 lg:h-10 px-3.5 rounded-full lg:rounded-lg text-sm text-left transition active:scale-[0.97] lg:active:scale-100 ${
        on
          ? 'bg-white text-ink-950 font-semibold lg:bg-white/[0.08] lg:text-white lg:before:absolute lg:before:left-0 lg:before:top-2 lg:before:bottom-2 lg:before:w-[3px] lg:before:rounded-full lg:before:bg-accent-400'
          : 'border border-white/10 bg-white/[0.04] text-ink-200 font-medium hover:text-white hover:bg-white/[0.07] lg:border-transparent lg:bg-transparent lg:hover:bg-white/[0.04]'
      }`}
    >
      <span className="flex-1 whitespace-nowrap">{x.label}</span>
      {x.id === 'health' && attention > 0 && (
        <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-amber-300/20 px-1.5 text-[11px] font-semibold text-amber-200" aria-label={`${attention} need attention`}>
          {attention}
        </span>
      )}
    </button>
    )
  }
  const mine = sections.filter((x) => !x.admin)
  const server = sections.filter((x) => x.admin)

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-12 py-8">
      <h1 className="page-title mb-5">Settings</h1>

      {/* The wrapper draws the focus (one ring, no second outline on the input: .search-field). */}
      <div className="relative mb-6 flex max-w-xl items-center h-11 rounded-xl bg-ink-900/80 border border-white/10 transition-colors focus-within:border-accent-400/80 focus-within:bg-ink-900">
        <svg aria-hidden viewBox="0 0 24 24" className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" fill="none" stroke="currentColor" strokeWidth={2}>
          <circle cx="11" cy="11" r="7" />
          <path strokeLinecap="round" d="m20 20-3.5-3.5" />
        </svg>
        <input
          ref={searchBox}
          type="search"
          enterKeyHint="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && results[0]) {
              e.preventDefault()
              pick(results[0])
            } else if (e.key === 'Escape' && query) {
              e.stopPropagation()
              setQuery('')
            }
          }}
          placeholder="Search settings"
          aria-label="Search settings"
          className="search-field h-full min-w-0 flex-1 rounded-xl bg-transparent pl-10 pr-2 text-sm text-white placeholder:text-ink-400 outline-none"
        />
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery('')
              searchBox.current?.focus()
            }}
            aria-label="Clear the search"
            className="mr-1.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg text-ink-400 transition hover:bg-white/10 hover:text-white active:scale-95"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2} aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
            </svg>
          </button>
        )}
      </div>

      <div className="lg:grid lg:grid-cols-[13rem_1fr] lg:gap-10">
        {/* Pages: a sticky sidebar on desktop, a chip row on phones */}
        {/* Phones: the chip row stays under the navbar while the page scrolls (solid, not blurred:
            it sits over everything), clear of the notch at its sides. */}
        <nav
          aria-label="Settings pages"
          className="mb-6 lg:mb-0 lg:sticky lg:top-24 lg:self-start max-lg:sticky max-lg:top-16 max-lg:z-20 max-lg:-mx-4 max-lg:sm:-mx-6 max-lg:bg-ink-950/95 max-lg:border-b max-lg:border-white/5 max-lg:supports-[top:max(0px,env(safe-area-inset-top))]:top-[calc(4rem+env(safe-area-inset-top))]"
        >
          <div
            ref={chipRow}
            className="flex lg:flex-col gap-1.5 overflow-x-auto lg:overflow-visible no-scrollbar max-lg:px-4 max-lg:sm:px-6 max-lg:py-2.5 max-lg:supports-[top:max(0px,env(safe-area-inset-top))]:pl-[max(1rem,env(safe-area-inset-left))] max-lg:supports-[top:max(0px,env(safe-area-inset-top))]:pr-[max(1rem,env(safe-area-inset-right))]"
          >
            <p className="hidden lg:block mb-1 px-3.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-400">You</p>
            {mine.map(navButton)}
            {server.length > 0 && (
              <>
                <p className="hidden lg:flex items-center gap-2 mt-5 mb-1 px-3.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-400">
                  Server <AdminTag />
                </p>
                <span aria-hidden className="lg:hidden shrink-0 my-1.5 ml-1 w-px bg-white/15" />
                <span className="lg:hidden shrink-0 self-center rounded-md bg-ink-800/90 border border-white/10 px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-ink-400">
                  Server
                </span>
                {server.map(navButton)}
              </>
            )}
          </div>
        </nav>

        <div className="min-w-0">
          {searching ? (
            <section aria-label="Search results">
              <p className="mb-3 text-sm text-ink-400">
                {results.length ? `${results.length} setting${results.length > 1 ? 's' : ''} match “${query.trim()}”` : `Nothing matches “${query.trim()}”. Try another word, like “subtitles”, “quality” or “theme”.`}
              </p>
              {results.length > 0 && (
                <ul className="rounded-2xl bg-ink-900/60 border border-white/5 divide-y divide-white/5">
                  {results.map((e) => (
                    <li key={`${e.section}-${e.label}`}>
                      <button type="button" onClick={() => pick(e)} className="group w-full flex items-center justify-between gap-4 px-5 py-3.5 text-left hover:bg-white/[0.03] transition-colors">
                        <span className="min-w-0">
                          <span className="block text-sm font-semibold text-white">{e.label}</span>
                          {e.hint && <span className="mt-0.5 block truncate text-[12.5px] text-ink-400">{e.hint}</span>}
                        </span>
                        <span className="shrink-0 rounded-full border border-white/10 px-2.5 py-0.5 text-[11.5px] text-ink-300 group-hover:text-white">{e.sectionLabel}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : (
            <section aria-labelledby="settings-page-title">
              {admin && attention > 0 && active !== 'health' && (
                <button
                  type="button"
                  onClick={() => open('health', 'connected-apps')}
                  className="mb-5 w-full flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-300/20 bg-amber-300/[0.07] px-5 py-3 text-left hover:bg-amber-300/[0.11] transition active:scale-[0.99]"
                >
                  <span className="text-sm text-amber-100">
                    {attention} connected app{attention > 1 ? 's' : ''} need{attention > 1 ? '' : 's'} attention.
                  </span>
                  <span className="text-sm font-semibold text-white">Review and fix</span>
                </button>
              )}
              <div className="mb-4">
                <h2 id="settings-page-title" className="flex items-center gap-2 text-xl font-semibold text-white tracking-tight">
                  {page.label}
                  {page.admin && <AdminTag />}
                </h2>
                <p className="mt-0.5 text-sm text-ink-400">{page.blurb}</p>
              </div>

              {active === 'devices' && (
                <div data-setting="connect-devices">
                  <ConnectDevices />
                </div>
              )}

              {active === 'playback' && (
            <div className={SECTION_CARD}>
              <Field
                label="Maximum streaming quality"
                hint="Caps what the server transcodes to. Lower it when you're watching away from home. On Auto, music plays in its original quality (lossless included)."
                scope="device"
              >
                <SelectMenu
                  label="Maximum streaming quality"
                  value={prefs.maxBitrate}
                  options={BITRATE_OPTIONS}
                  onChange={(v) => {
                    update({ maxBitrate: v })
                    toast('Quality preference saved')
                  }}
                  triggerClassName={WIDE_TRIGGER}
                />
              </Field>
              <Toggle
                label="Subtitles on by default"
                hint="Turn on the first subtitle track when there is one."
                checked={prefs.subtitlesDefault}
                onChange={(v) => update({ subtitlesDefault: v })}
                scope="device"
              />
              <Toggle
                label="Auto-play next episode"
                hint="Start the next episode when one ends."
                checked={prefs.autoPlayNext}
                onChange={(v) => update({ autoPlayNext: v })}
                scope="device"
              />
              {!IS_TV && (
                <Toggle
                  label="Ambient glow"
                  hint="The scene's colors softly fill the black bars around the picture."
                  checked={prefs.ambient}
                  onChange={(v) => update({ ambient: v })}
                  scope="device"
                />
              )}
              <Toggle
                label="Moment pop-ups"
                hint="When you reach a moment someone sent you, their note pops up for a few seconds (spoilers stay hidden until you tap). Your own moments show a quieter “Your note”. Off: they still show on the progress bar and in the bell."
                checked={prefs.momentPopups}
                onChange={(v) => update({ momentPopups: v })}
                scope="device"
              />
            </div>
              )}

              {active === 'appearance' && (
            <div className={SECTION_CARD}>
              <Field label="Accent color" scope="account">
                <div role="radiogroup" aria-label="Accent color" className="flex flex-wrap gap-3">
                  {ACCENT_PRESETS.map((p) => (
                    <button
                      key={p.name}
                      type="button"
                      role="radio"
                      aria-checked={accent === p.name}
                      onClick={() => chooseAccent(p.name)}
                      title={p.label}
                      aria-label={p.label}
                      className={`h-10 w-10 rounded-full transition-transform hover:scale-110 active:scale-95 ring-2 ring-offset-2 ring-offset-ink-900 ${
                        accent === p.name ? 'ring-white' : 'ring-transparent'
                      }`}
                      style={{ backgroundColor: p.shades[500] }}
                    >
                      {accent === p.name && (
                        <svg className="h-5 w-5 mx-auto text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
                        </svg>
                      )}
                    </button>
                  ))}
                </div>
                <div className="mt-4">
                  <AccentPreview />
                </div>
              </Field>
              <Field label="Display size" hint="Scale everything up for couch distance." scope="device">
                <SelectMenu
                  label="Display size"
                  value={prefs.uiScale}
                  options={UI_SCALE_OPTIONS}
                  onChange={(v) => {
                    update({ uiScale: v })
                    applyUiScale(v)
                    toast('Display size updated')
                  }}
                  triggerClassName={WIDE_TRIGGER}
                />
              </Field>
              <Field label="Preview quality" hint="Resolution of hover and detail previews. Higher looks sharper but uses more bandwidth." scope="account">
                <SelectMenu
                  label="Preview quality"
                  value={prefs.previewQuality}
                  options={PREVIEW_QUALITY_OPTIONS}
                  onChange={(v) => {
                    update({ previewQuality: v })
                    setPreviewQualityPref(v).catch(() => {})
                    toast('Preview quality saved')
                  }}
                  triggerClassName={WIDE_TRIGGER}
                />
              </Field>
              {__WEBOS__ ? (
                <Toggle
                  label="Preview clips"
                  hint="Rest on a title and its clip plays in the card. Moving around is quicker with this off."
                  checked={prefs.focusPreviews}
                  onChange={(v) => update({ focusPreviews: v })}
                  scope="device"
                />
              ) : (
                <Toggle
                  label="Thumbnail previews"
                  hint="When a title has no preview clip, hovering its card flips through its scrub thumbnails instead."
                  checked={prefs.thumbPreviews}
                  onChange={(v) => update({ thumbPreviews: v })}
                  scope="device"
                />
              )}
              <Toggle
                label="Reduce motion"
                hint="Stills animations, page transitions, previews and drifting art. Always on when your device asks for less motion."
                checked={prefs.reduceMotion}
                onChange={(v) => {
                  update({ reduceMotion: v })
                  applyReduceMotion(v)
                }}
                scope="device"
              />
              <Toggle
                label="Screensaver"
                hint="When idle, library art drifts by with a clock. Any input dismisses it; never during playback."
                checked={prefs.screensaver}
                onChange={(v) => update({ screensaver: v })}
                scope="device"
              />
              {TOUCH_UI && (
                <Toggle
                  label="Tilt parallax"
                  hint="Tilt your phone and the artwork shifts in depth (your phone may ask for motion access)."
                  checked={prefs.tiltParallax}
                  onChange={async (v) => {
                    if (v && !(await requestTiltPermission())) return
                    update({ tiltParallax: v })
                  }}
                  scope="device"
                />
              )}
            </div>
              )}

              {active === 'sound' && (
            <div className={SECTION_CARD}>
              <Toggle
                label="Interface sounds"
                hint="A soft note as you move around, pitched by the poster's color, and a confirm on select. Silent while something plays."
                checked={prefs.uiSounds}
                onChange={(v) => {
                  update({ uiSounds: v })
                  if (v) playSelect()
                }}
                scope="device"
              />
              {prefs.uiSounds && (
                <>
                  <Field label="Sound volume" hint="Drag to hear the level.">
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={prefs.uiSoundsVolume}
                      onChange={(e) => {
                        update({ uiSoundsVolume: Number(e.target.value) })
                        playNav() // live feedback as you slide
                      }}
                      className="w-full sm:w-80 accent-accent-500 cursor-pointer"
                      aria-label="Interface sound volume"
                    />
                  </Field>
                  <Toggle
                    label="Sound on mouse hover"
                    hint="Also play the nav note when your mouse passes over cards, not just with the keyboard or remote."
                    checked={prefs.uiSoundsHover}
                    onChange={(v) => update({ uiSoundsHover: v })}
                    scope="device"
                  />
                </>
              )}
              <Toggle
                label="Preview sound"
                hint="Play audio on hover previews. Only one plays at a time."
                checked={prefs.previewSound}
                onChange={(v) => update({ previewSound: v })}
                scope="device"
              />
              <Toggle
                label="Find lyrics online"
                hint="When a song in your library has no lyrics, look up synced ones on LRCLIB (sends only the song, artist, album and length)."
                checked={prefs.onlineLyrics}
                onChange={(v) => update({ onlineLyrics: v })}
                scope="device"
              />
            </div>
              )}

              {active === 'account' && (
                <>
                  <div data-setting="account" className="rounded-2xl bg-ink-900/60 border border-white/5 px-5 py-4 text-sm">
                    <div className="flex justify-between gap-4 py-1.5">
                      <span className="text-ink-400">Signed in as</span>
                      <span className="text-ink-200 font-medium">{session?.userName}</span>
                    </div>
                    <div className="flex justify-between gap-4 py-1.5">
                      <span className="text-ink-400">Server</span>
                      <span className="text-ink-200 font-mono text-xs break-all text-right">{session?.server}</span>
                    </div>
                    <button
                      type="button"
                      onClick={logout}
                      className="mt-3 inline-flex h-10 items-center rounded-lg bg-white/10 border border-white/15 px-4 text-sm font-semibold text-white hover:bg-white/15 transition-colors"
                    >
                      Switch profile / sign out
                    </button>
                  </div>
                  {/* TV app: anyone can point it at a different server, not just admins. */}
                  <div data-setting="tv-server">
                    <TvServerAddress className="mt-3" />
                  </div>
                  {!IS_TV && (
                    <div data-setting="secure-connection">
                      <SecureConnection className="mt-3" />
                    </div>
                  )}
                </>
              )}

              {active === 'updates' && <UpdatesSection isAdmin={admin} />}

              {active === 'about' && (
                <>
                  <div data-setting="about">
                    <AboutSection />
                  </div>
                  {/* A TV can't open GitHub or type much: report from a phone or computer instead. */}
                  {!IS_TV && (
                    <div data-setting="report-problem">
                      <ReportProblem isAdmin={admin} />
                    </div>
                  )}
                </>
              )}

              {admin && active === 'health' && (
                <div className="space-y-8">
                  <SystemPanel parts={['summary', 'apps', 'vpn-storage']} />
                  <div data-setting="connected-apps">
                    <ConnectionsHealth />
                  </div>
                  <div data-setting="library-health">
                    <LibraryHealth />
                  </div>
                  <SystemPanel parts={['activity']} />
                </div>
              )}

              {admin && active === 'downloads' && (
                <div className="space-y-8">
                  {finesseInfo?.features?.requests && (
                    <div data-setting="download-rescue">
                      <h3 className="mb-3 text-[15px] font-semibold text-white">Automatic download rescue</h3>
                      <DownloadRescue />
                    </div>
                  )}
                  {finesseInfo?.features?.requests && (
                    <div data-setting="request-defaults">
                      <DownloadsSettings />
                    </div>
                  )}
                  {finesseInfo?.features?.requests && (finesseInfo.features.movies || finesseInfo.features.shows) && (
                    <div data-setting="quality-rules">
                      <QualitySettings />
                    </div>
                  )}
                  <SystemPanel parts={['setup-change']} />
                </div>
              )}

              {admin && active === 'media' && (
                <div className="space-y-8">
                  <div data-setting="preview-clips">
                    <PreviewClips />
                  </div>
                  <div data-setting="graphics">
                    <GraphicsAdmin />
                  </div>
                </div>
              )}

              {admin && active === 'people' && (
                <div className="space-y-8">
                  <div className="rounded-2xl bg-ink-900/60 border border-white/5 px-5 py-4 space-y-8">
                    <div data-setting="create-account">
                      <CreateUserForm />
                    </div>
                    <div data-setting="invites" className="border-t border-white/5 pt-6">
                      <InvitesAdmin />
                    </div>
                  </div>
                  <div data-setting="groups">
                    <GroupsAdmin />
                  </div>
                  <div data-setting="parental">
                    <ParentalAdmin />
                  </div>
                </div>
              )}

              {admin && active === 'games' && (
                <div className="space-y-8">
                  <SystemPanel parts={['games']} />
                  <div data-setting="streaming">
                    <StreamingSettings />
                  </div>
                  <div data-setting="game-store">
                    <GameStoreAdmin />
                  </div>
                </div>
              )}

              {admin && active === 'server' && <SystemPanel parts={['app-updates', 'backups', 'sharing']} />}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

const TIP_ADDRESS = '0xfe70da78fd755baae45389662f3c71825dfc55f7'

/** About Finesse, and a way to support it (including an optional crypto tip jar).
 *  On a TV (which can't open links or copy to a clipboard), show QR codes instead. */
function AboutSection() {
  const toast = useToast()
  const [qr, setQr] = useState(false)
  const [tipQr, setTipQr] = useState(IS_TV)
  const [copied, setCopied] = useState(false)
  const btn = 'inline-flex h-10 items-center gap-2 rounded-lg px-4 text-sm font-semibold transition-colors'
  const primary = `${btn} bg-accent-fill text-white hover:brightness-110`
  const secondary = `${btn} bg-white/10 border border-white/15 text-white hover:bg-white/15`
  const heart = (
    <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden>
      <path d="M12 21s-7.5-4.6-9.6-9.2C.9 8.4 3 4.5 6.8 4.5c2.1 0 3.5 1.1 4.2 2.3h2c.7-1.2 2.1-2.3 4.2-2.3 3.8 0 5.9 3.9 4.4 7.3C19.5 16.4 12 21 12 21z" />
    </svg>
  )
  const copyTip = async () => {
    const ok = await copyText(TIP_ADDRESS)
    if (ok) {
      setCopied(true)
      toast('Tip address copied')
      window.setTimeout(() => setCopied(false), 2000)
    } else {
      toast('Could not copy. Select the address and copy it yourself.', 'error')
    }
  }
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
      <p className="text-[15px] font-semibold text-white">Finesse is free and open source.</p>
      <p className="mt-1.5 max-w-xl text-sm leading-relaxed text-ink-300">
        It’s made in spare time and will always be free. If it makes movie night better, you can chip in to keep it going.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        {DONATE_URL &&
          (IS_TV ? (
            <button type="button" onClick={() => setQr((v) => !v)} className={primary}>
              {heart} {qr ? 'Hide support QR' : 'Support Finesse'}
            </button>
          ) : (
            <a href={DONATE_URL} target="_blank" rel="noopener noreferrer" className={primary}>
              {heart} Support Finesse
            </a>
          ))}
        {!IS_TV && (
          <a href={PROJECT_URL} target="_blank" rel="noopener noreferrer" className={secondary}>
            Source code
          </a>
        )}
      </div>
      {IS_TV && qr && DONATE_URL && (
        <div>
          <InviteQr url={DONATE_URL} />
          <p className="mt-2 text-xs text-ink-400">Scan with your phone’s camera.</p>
        </div>
      )}

      <div data-setting="tip-jar" className="mt-5 border-t border-white/10 pt-4">
        <p className="text-[13.5px] font-medium text-white">Or tip with crypto</p>
        <p className="mt-1 text-[12.5px] leading-relaxed text-ink-400">ETH or any Ethereum-network token — appreciated, never expected.</p>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <code className="select-all break-all rounded-lg bg-white/[0.06] px-2.5 py-1.5 font-mono text-[12px] text-ink-200">{TIP_ADDRESS}</code>
          {!IS_TV && (
            <button type="button" onClick={() => void copyTip()} className="h-8 rounded-lg bg-white/[0.08] px-3 text-[12.5px] font-medium text-ink-100 hover:bg-white/[0.14]">
              {copied ? 'Copied!' : 'Copy'}
            </button>
          )}
          <button type="button" onClick={() => setTipQr((v) => !v)} className="h-8 rounded-lg px-3 text-[12.5px] font-medium text-ink-300 hover:bg-white/[0.06] hover:text-white">
            {tipQr ? 'Hide QR code' : 'Show QR code'}
          </button>
        </div>
        {tipQr && (
          <div className="mt-3">
            <div className="inline-block rounded-xl bg-white p-2">
              <img decoding="async" src={`${import.meta.env.BASE_URL}donate-eth.svg`} alt="QR code of the tip address" className="h-36 w-36" />
            </div>
            {IS_TV && <p className="mt-1.5 text-xs text-ink-400">Scan with your phone’s camera.</p>}
          </div>
        )}
      </div>
    </div>
  )
}

/** QR of an invite link — point a phone camera at the screen instead of typing.
 *  The encoder is lazy-imported so it never weighs on app startup. */
function InviteQr({ url }: { url: string }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    import('qrcode')
      .then((QR) =>
        QR.toDataURL(url, { width: 320, margin: 1, color: { dark: '#0b0d12', light: '#ffffff' } }),
      )
      .then((d) => {
        if (alive) setSrc(d)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [url])
  if (!src) return <p className="text-xs text-ink-400 mt-2">Generating…</p>
  return (
    <div className="mt-3 inline-block rounded-xl bg-white p-2 shadow-lg">
      <img decoding="async" src={src} alt={`QR code for ${url}`} className="h-40 w-40" />
    </div>
  )
}

const INVITE_EXPIRY_OPTIONS: { value: 'never' | '7' | '30'; label: string }[] = [
  { value: '7', label: 'Link expires in 7 days' },
  { value: '30', label: 'Link expires in 30 days' },
  { value: 'never', label: 'Link never expires' },
]

function InvitesAdmin() {
  const toast = useToast()
  const [invites, setInvites] = useState<InviteAdmin[] | null>(null)
  const [qrFor, setQrFor] = useState<number | null>(null)
  const [libs, setLibs] = useState<{ id: string; name: string }[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [preset, setPreset] = useState<'standard' | 'family' | 'custom'>('standard')
  const [code, setCode] = useState('')
  const [expiry, setExpiry] = useState<'never' | '7' | '30'>('7')
  const [selectedLibs, setSelectedLibs] = useState<string[]>([])
  const [liveTv, setLiveTv] = useState(false)
  const { info: finesse } = useFinesse()
  const [emailFor, setEmailFor] = useState<number | null>(null)
  const [emailTo, setEmailTo] = useState('')
  const [emailBusy, setEmailBusy] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<{ id: number; code: string } | null>(null)
  const [revoking, setRevoking] = useState(false)
  const canEmail = Boolean(finesse?.features.email)

  const sendEmail = async (inv: InviteAdmin) => {
    setEmailBusy(true)
    try {
      const r = await emailInvite(inv.code, emailTo.trim())
      toast(`Invite sent to ${r.to}`)
      setEmailFor(null)
      setEmailTo('')
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not send the email', 'error')
    } finally {
      setEmailBusy(false)
    }
  }

  const refresh = useCallback(async () => {
    try {
      const [inv, lib] = await Promise.all([listInvites(), listInviteLibraries()])
      setInvites(inv.invites)
      setLibs(lib.libraries)
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load invites')
      setInvites([])
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (!libs.length) return
    if (preset === 'standard') {
      setSelectedLibs(
        libs.filter((l) => /movie|show|series|tv/i.test(l.name)).map((l) => l.id),
      )
      setLiveTv(false)
    } else if (preset === 'family') {
      setSelectedLibs(libs.map((l) => l.id))
      setLiveTv(true)
    }
  }, [preset, libs])

  const create = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const inv = await createInvite({
        code: code.trim() || undefined,
        label: preset === 'family' ? 'Family' : preset === 'standard' ? 'Standard' : undefined,
        library_ids: selectedLibs,
        expires_in_days: expiry === 'never' ? null : Number(expiry),
        unlimited: false,
        allow_downloads: true,
        allow_live_tv: liveTv,
      })
      toast(`Invite ${inv.code} created`)
      setCode('')
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Create failed')
    } finally {
      setBusy(false)
    }
  }

  const copy = async (text: string, label: string) => {
    const ok = await copyText(text)
    if (ok) toast(`Copied ${label}`)
    else toast('Could not copy. Select the link and copy it yourself.', 'error')
  }

  const confirmRevoke = async () => {
    if (!revokeTarget) return
    setRevoking(true)
    try {
      await deleteInvite(revokeTarget.id)
      toast(`Revoked ${revokeTarget.code}`)
      setRevokeTarget(null)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Revoke failed')
      setRevokeTarget(null)
    } finally {
      setRevoking(false)
    }
  }

  const selectedLibNames = libs.filter((l) => selectedLibs.includes(l.id)).map((l) => l.name)

  return (
    <div>
      <label className="block text-sm font-medium text-ink-200 mb-1">Invites</label>
      <p className="text-xs text-ink-400 mb-4">
        Share a link{canEmail ? ' or send an email' : ''} — they create their own account and land in the app.
        {!finesse?.publicUrl && ' Links use this address; set a public address in Settings → Server to invite people away from home.'}
      </p>

      <form onSubmit={create} className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {(['standard', 'family', 'custom'] as const).map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setPreset(p)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium capitalize transition-colors ${
                preset === p
                  ? 'bg-[#f5f3ee] text-ink-950'
                  : 'bg-ink-800 text-ink-300 border border-white/10 hover:border-accent-500/50'
              }`}
            >
              {p}
            </button>
          ))}
        </div>

        {preset !== 'custom' && libs.length > 0 && (
          <p className="text-xs text-ink-400">
            Includes:{' '}
            <span className="text-ink-200">
              {selectedLibNames.length > 0
                ? `${selectedLibNames.join(' · ')}${liveTv ? ' · Live TV' : ''}`
                : 'No matching libraries (switch to Custom to pick manually)'}
            </span>
          </p>
        )}

        <input
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          placeholder="Custom code (optional)"
          className={inputClass}
          autoComplete="off"
        />

        <SelectMenu
          label="Invite expiration"
          value={expiry}
          options={INVITE_EXPIRY_OPTIONS}
          onChange={setExpiry}
          triggerClassName={WIDE_TRIGGER}
        />

        {preset === 'custom' && (
          <div className="flex flex-wrap gap-2">
            {libs.map((l) => {
              const on = selectedLibs.includes(l.id)
              return (
                <button
                  key={l.id}
                  type="button"
                  onClick={() =>
                    setSelectedLibs((prev) =>
                      on ? prev.filter((x) => x !== l.id) : [...prev, l.id],
                    )
                  }
                  className={`rounded-full px-3 py-1 text-xs border transition-colors ${
                    on
                      ? 'border-accent-400 bg-accent-500/20 text-ink-100'
                      : 'border-white/10 text-ink-400'
                  }`}
                >
                  {l.name}
                </button>
              )
            })}
          </div>
        )}

        {error && <p className="text-sm text-red-400">{error}</p>}

        <button
          type="submit"
          disabled={busy || selectedLibs.length === 0}
          className="rounded-lg bg-accent-fill hover:brightness-110 disabled:opacity-50 px-4 py-2 text-sm font-semibold text-white active:scale-[0.98] transition-all"
        >
          {busy ? 'Creating…' : 'Create invite'}
        </button>
      </form>

      <div className="mt-6 space-y-3">
        {invites === null && <p className="text-xs text-ink-400">Loading…</p>}
        {invites?.length === 0 && <p className="text-xs text-ink-400">No invites yet.</p>}
        {invites?.map((inv) => {
          const urls = inviteShareUrls(inv.code, finesse?.publicUrl)
          const link = urls.public ?? urls.home
          const expiresDate = inv.expires_at ? new Date(inv.expires_at).toLocaleDateString(undefined, { dateStyle: 'medium' }) : null
          return (
            <div
              key={inv.id}
              className="rounded-xl border border-white/5 bg-ink-950/40 px-4 py-3 text-sm"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="font-mono font-semibold text-ink-100">{inv.code}</span>
                  <span
                    className={`text-[10px] uppercase tracking-wider ${
                      inv.status === 'pending'
                        ? 'text-accent-400'
                        : inv.status === 'used'
                          ? 'text-ink-400'
                          : 'text-red-400'
                    }`}
                  >
                    {inv.status}
                  </span>
                  {inv.label && (
                    <span className="text-xs text-ink-400">{inv.label}</span>
                  )}
                  {inv.used_by_username && (
                    <span className="text-xs text-ink-300">· used by {inv.used_by_username}</span>
                  )}
                  {expiresDate && inv.status !== 'used' && (
                    <span className="text-xs text-ink-400">
                      · {inv.status === 'expired' ? `expired ${expiresDate}` : `expires ${expiresDate}`}
                    </span>
                  )}
                </div>
                {inv.status === 'pending' && (
                  <button
                    type="button"
                    onClick={() => setRevokeTarget({ id: inv.id, code: inv.code })}
                    className="text-xs text-ink-400 hover:text-red-400"
                  >
                    Revoke
                  </button>
                )}
              </div>
              <p className="mt-1 text-xs text-ink-400">
                {inv.libraries.join(' · ') || 'No libraries'}
              </p>
              {inv.status === 'pending' && (
                <>
                  <p className="mt-1.5 font-mono text-[11.5px] text-accent-300/90 break-all select-all">{link}</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void copy(link, 'invite link')}
                      className="rounded-lg bg-ink-800 border border-white/10 px-2.5 py-1 text-[11px] text-ink-200 hover:border-accent-500/50"
                    >
                      Copy link
                    </button>
                    {urls.public && urls.public !== urls.home && (
                      <button
                        type="button"
                        onClick={() => void copy(urls.home, 'home link')}
                        className="rounded-lg bg-ink-800 border border-white/10 px-2.5 py-1 text-[11px] text-ink-200 hover:border-accent-500/50"
                      >
                        Copy home link
                      </button>
                    )}
                    {canEmail && (
                      <button
                        type="button"
                        onClick={() => setEmailFor((q) => (q === inv.id ? null : inv.id))}
                        className={`rounded-lg px-2.5 py-1 text-[11px] transition-colors ${
                          emailFor === inv.id ? 'bg-[#f5f3ee] text-ink-950' : 'bg-ink-800 border border-white/10 text-ink-200 hover:border-accent-500/50'
                        }`}
                      >
                        Email
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setQrFor((q) => (q === inv.id ? null : inv.id))}
                      className={`rounded-lg px-2.5 py-1 text-[11px] transition-colors ${
                        qrFor === inv.id
                          ? 'bg-[#f5f3ee] text-ink-950'
                          : 'bg-ink-800 border border-white/10 text-ink-200 hover:border-accent-500/50'
                      }`}
                    >
                      QR
                    </button>
                  </div>
                </>
              )}
              {emailFor === inv.id && inv.status === 'pending' && (
                <form
                  className="mt-3 flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void sendEmail(inv)
                  }}
                >
                  <input
                    type="email"
                    value={emailTo}
                    onChange={(e) => setEmailTo(e.target.value)}
                    placeholder="friend@example.com"
                    autoFocus
                    className={inputClass}
                  />
                  <button type="submit" disabled={emailBusy || !emailTo.includes('@')} className="shrink-0 rounded-lg bg-accent-fill px-3 text-xs font-semibold text-white disabled:opacity-50">
                    {emailBusy ? 'Sending…' : 'Send'}
                  </button>
                </form>
              )}
              {qrFor === inv.id && inv.status === 'pending' && <InviteQr url={link} />}
            </div>
          )
        })}
      </div>

      {revokeTarget && (
        <ConfirmDialog
          title={`Revoke invite ${revokeTarget.code}?`}
          confirmLabel={revoking ? 'Revoking…' : 'Revoke'}
          busy={revoking}
          onCancel={() => setRevokeTarget(null)}
          onConfirm={() => void confirmRevoke()}
        >
          <p>Anyone with this link won’t be able to create an account with it anymore.</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
