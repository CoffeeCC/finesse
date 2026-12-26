import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { useWindowVirtualizer } from '@tanstack/react-virtual'
import { useQuery } from '@tanstack/react-query'
import * as api from '../api/client'
import {
  itemTypesForCollection,
  useGenres,
  useItemPages,
  useLibraryIndex,
  useViews,
} from '../api/queries'
import MediaCard from '../components/MediaCard'
import AlphabetRail from '../components/AlphabetRail'
import { CardSkeleton } from '../components/Skeletons'
import { MultiSelectMenu, SelectMenu } from '../components/Menu'
import { DiceIcon, useSurprise } from '../lib/surprise'
import { formatRuntime } from '../api/types'
import type { JfItem } from '../api/types'
import { peerOf } from '../lib/peers'
import { uiZoom } from '../lib/screen'
import { IS_TV } from '../lib/device'

const TEXT_BLOCK = 56
const ROW_GAP = 8
const NAV_OFFSET = 88

const SORT_OPTIONS = [
  { label: 'Title A–Z', sortBy: 'SortName', sortOrder: 'Ascending' },
  { label: 'Recently added', sortBy: 'DateCreated,SortName', sortOrder: 'Descending' },
  { label: 'Release date', sortBy: 'ProductionYear,SortName', sortOrder: 'Descending' },
  { label: 'Rating', sortBy: 'CommunityRating,SortName', sortOrder: 'Descending' },
  { label: 'Runtime', sortBy: 'Runtime,SortName', sortOrder: 'Ascending' },
]

/** Watch state: one segmented choice instead of a lone "Unwatched" chip. */
const WATCH_STATES = [
  { key: 'all', label: 'All', filters: undefined },
  { key: 'unwatched', label: 'Unwatched', filters: 'IsUnplayed' },
  { key: 'progress', label: 'In progress', filters: 'IsResumable' },
  { key: 'favorites', label: 'Favorites', filters: 'IsFavorite' },
] as const
type WatchState = (typeof WATCH_STATES)[number]['key']

const LIST_ROW = 104

/** List layout: poster, title, year · runtime · rating, and watch state. */
function ListRow({ item }: { item: JfItem }) {
  const played = item.UserData?.Played
  const pos = item.UserData?.PlaybackPositionTicks ?? 0
  const pct = pos && item.RunTimeTicks ? Math.min(100, (pos / item.RunTimeTicks) * 100) : 0
  const meta = [item.ProductionYear, item.RunTimeTicks ? formatRuntime(item.RunTimeTicks) : null, item.OfficialRating]
    .filter(Boolean)
    .join(' · ')
  return (
    <Link
      to={`/item/${item.Id}`}
      className="group flex items-center gap-4 w-full h-[96px] rounded-xl px-2 hover:bg-white/5 focus-visible:bg-white/10 outline-none transition-colors"
    >
      <span className="relative h-[84px] w-14 shrink-0 rounded-lg overflow-hidden bg-ink-800 ring-1 ring-white/5">
        {api.posterUrl(item, 120) && <img src={api.posterUrl(item, 120)!} alt="" loading="lazy" className="h-full w-full object-cover" />}
        {pct > 0 && (
          <span className="absolute bottom-0 inset-x-0 h-1 bg-black/60">
            <span className="block h-full bg-accent-400" style={{ width: `${pct}%` }} />
          </span>
        )}
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-[15px] font-semibold text-white truncate">{item.Name}</span>
        <span className="block text-sm text-ink-400 truncate">{meta}</span>
      </span>
      {item.CommunityRating ? <span className="hidden sm:block text-sm text-ink-300 tabular-nums">★ {item.CommunityRating.toFixed(1)}</span> : null}
      <span className="w-24 text-right text-xs text-ink-400">{played ? 'Watched' : pct > 0 ? 'In progress' : ''}</span>
    </Link>
  )
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return debounced
}

function parseWatchState(raw: string | null): WatchState {
  return WATCH_STATES.some((w) => w.key === raw) ? (raw as WatchState) : 'all'
}

function parseSortIdx(raw: string | null): number {
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 && n < SORT_OPTIONS.length ? n : 0
}

export default function LibraryPage() {
  const { viewId } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  // A friend's library (Groups) is described by their server, not ours.
  const friend = peerOf(viewId)
  const { data: ownViews } = useViews()
  const { data: friendViews } = useQuery({ queryKey: ['friend', friend, 'views'], queryFn: () => api.getViews(friend!), enabled: Boolean(friend), staleTime: 5 * 60_000 })
  const views = friend ? friendViews : ownViews
  const view = views?.Items.find((v) => v.Id === viewId)
  const includeItemTypes = itemTypesForCollection(view?.CollectionType)

  // Filters live in URL search params so clicking a title and pressing Back restores them.
  const sortIdx = parseSortIdx(searchParams.get('sort'))
  const watchState = parseWatchState(searchParams.get('watch'))
  const genresRaw = searchParams.get('genres') ?? ''
  const selectedGenres = useMemo(
    () => new Set(genresRaw ? genresRaw.split('|').filter(Boolean) : []),
    [genresRaw],
  )
  const urlQuery = searchParams.get('q') ?? ''
  const [filter, setFilter] = useState(urlQuery)
  const lastSyncedQ = useRef(urlQuery)

  useEffect(() => {
    if (urlQuery !== lastSyncedQ.current) {
      lastSyncedQ.current = urlQuery
      setFilter(urlQuery)
    }
  }, [urlQuery])

  const updateParams = useCallback(
    (mutate: (next: URLSearchParams) => void) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          mutate(next)
          return next
        },
        { replace: true },
      )
    },
    [setSearchParams],
  )

  const setSortIdx = useCallback(
    (idx: number) =>
      updateParams((p) => {
        if (idx > 0) p.set('sort', String(idx))
        else p.delete('sort')
      }),
    [updateParams],
  )
  const setWatchState = useCallback(
    (w: WatchState) =>
      updateParams((p) => {
        if (w !== 'all') p.set('watch', w)
        else p.delete('watch')
      }),
    [updateParams],
  )
  const setSelectedGenres = useCallback(
    (next: Set<string>) =>
      updateParams((p) => {
        if (next.size > 0) p.set('genres', [...next].join('|'))
        else p.delete('genres')
      }),
    [updateParams],
  )

  const [layout, setLayout] = useState<'grid' | 'list'>(() => {
    try {
      return localStorage.getItem('finesse.libraryLayout') === 'list' ? 'list' : 'grid'
    } catch {
      return 'grid'
    }
  })
  const { surprise, busy: surprising } = useSurprise()
  const debouncedFilter = useDebounced(filter, 300)
  const sort = SORT_OPTIONS[sortIdx]
  const isNameSort = sortIdx === 0

  useEffect(() => {
    const trimmed = debouncedFilter.trim()
    if (trimmed === lastSyncedQ.current) return
    lastSyncedQ.current = trimmed
    updateParams((p) => {
      if (trimmed) p.set('q', trimmed)
      else p.delete('q')
    })
  }, [debouncedFilter, updateParams])

  useEffect(() => {
    try {
      localStorage.setItem('finesse.libraryLayout', layout)
    } catch {
      /* private mode */
    }
  }, [layout])

  const genresParam = selectedGenres.size ? [...selectedGenres].join('|') : undefined
  const filtersParam = WATCH_STATES.find((w) => w.key === watchState)?.filters

  const { data: genreList } = useGenres(viewId)
  const {
    data: index,
    isLoading: indexLoading,
    isError: indexError,
    refetch: refetchIndex,
  } = useLibraryIndex(viewId, includeItemTypes, genresParam, filtersParam)
  const total = index?.total ?? 0

  // Floating letter chip while scrolling the name-sorted grid
  const [scrolling, setScrolling] = useState(false)
  useEffect(() => {
    // A TV scrolls on every press (this would redraw the page twice more each time), and its A–Z rail shows the letter.
    if (IS_TV) return
    let timer: ReturnType<typeof setTimeout>
    const onScroll = () => {
      setScrolling(true)
      clearTimeout(timer)
      timer = setTimeout(() => setScrolling(false), 700)
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
      clearTimeout(timer)
    }
  }, [])

  // --- Search within library ---
  const searching = debouncedFilter.trim().length > 1
  // Within the chosen genres, watch state and sort order, like the rest of the page.
  const { data: searchResults, isLoading: searchLoading } = useQuery({
    queryKey: ['libSearch', viewId, debouncedFilter, genresParam, filtersParam, sort.sortBy, sort.sortOrder],
    enabled: searching && !!viewId,
    queryFn: () =>
      api.getItems({
        parentId: viewId,
        includeItemTypes,
        recursive: true,
        searchTerm: debouncedFilter.trim(),
        genres: genresParam,
        filters: filtersParam,
        sortBy: sort.sortBy,
        sortOrder: sort.sortOrder,
        limit: 100,
        fields: 'PrimaryImageAspectRatio,ProductionYear',
      }),
  })

  // --- Responsive columns ---
  const gridRef = useRef<HTMLDivElement>(null)
  const [gridWidth, setGridWidth] = useState(0)
  const gridMounted = !searching && !indexLoading && !indexError && total > 0
  useLayoutEffect(() => {
    const el = gridRef.current
    if (!el) return
    setGridWidth(el.clientWidth)
    const ro = new ResizeObserver((entries) => setGridWidth(entries[0].contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [searching, total === 0, gridMounted])

  // Phones in portrait get 2 columns, so titles stay readable (about the 180px cards larger
  // screens get); wider phones and small tablets 3 compact ones; larger screens ~180px cards.
  // Same steps as the CSS grids elsewhere (grid-cols-2 min-[480px]:grid-cols-3).
  const compact = gridWidth > 0 && gridWidth < 600
  const narrow = gridWidth > 0 && gridWidth < 450
  const GAP = compact ? 10 : 16
  const minCard = compact ? 104 : 180
  const listMode = layout === 'list'
  const columns = listMode ? 1 : narrow ? 2 : Math.max(compact ? 3 : 2, Math.floor((gridWidth + GAP) / (minCard + GAP)))
  const cardWidth = columns > 0 ? (gridWidth - (columns - 1) * GAP) / columns : minCard
  const rowHeight = listMode ? LIST_ROW : cardWidth * 1.5 + TEXT_BLOCK + ROW_GAP
  const rowCount = Math.ceil(total / columns)

  // --- Virtualizer (window scroll) ---
  // The page scrolls in screen px and the grid is laid out in layout px: with the UI zoomed (the TV
  // starts at 130%) they differ, and the rows it drew ran ahead of the screen until a long library
  // went blank half way down. The virtualizer works in screen px throughout; the grid divides back.
  const zoom = uiZoom()
  const [scrollMargin, setScrollMargin] = useState(0)
  useLayoutEffect(() => {
    if (gridRef.current) setScrollMargin(gridRef.current.offsetTop)
  }, [gridWidth, total, gridMounted])

  const virtualizer = useWindowVirtualizer({
    count: rowCount,
    estimateSize: () => rowHeight * zoom,
    // A remote moves one row at a time: fewer cards to keep alive on a TV.
    overscan: IS_TV ? 2 : 4,
    scrollMargin: scrollMargin * zoom,
  })
  // Recompute row sizes when layout changes
  useEffect(() => {
    virtualizer.measure()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowHeight, rowCount, zoom])

  const virtualRows = virtualizer.getVirtualItems()
  const visibleStart = virtualRows.length ? virtualRows[0].index * columns : 0
  const visibleEnd = virtualRows.length
    ? (virtualRows[virtualRows.length - 1].index + 1) * columns - 1
    : 0

  const itemMap = useItemPages(
    viewId,
    includeItemTypes,
    sort.sortBy,
    sort.sortOrder,
    visibleStart,
    visibleEnd,
    genresParam,
    filtersParam,
  )

  // --- Alphabet rail ---
  // Use the actual scroll position (not overscanned virtual rows) so the
  // active letter matches what's at the top of the viewport.
  const scrollOffset = (virtualizer.scrollOffset ?? 0) / zoom
  const topIndex =
    rowHeight > 0
      ? Math.max(0, Math.floor((scrollOffset - scrollMargin + NAV_OFFSET) / rowHeight)) * columns
      : 0
  const activeLetter = useMemo(() => {
    if (!index || !isNameSort) return undefined
    let current: string | undefined
    for (const [letter, offset] of index.letterOffsets) {
      if (offset <= topIndex) current = letter
      else break
    }
    return current
  }, [index, topIndex, isNameSort])

  const jumpToLetter = (letter: string) => {
    const offset = index?.letterOffsets.get(letter)
    if (offset == null) return
    const rowIndex = Math.floor(offset / columns)
    window.scrollTo({ top: (scrollMargin + rowIndex * rowHeight - NAV_OFFSET) * zoom, behavior: 'instant' as ScrollBehavior })
  }

  const availableLetters = useMemo(() => new Set(index?.letters ?? []), [index])
  const searchCount = searchResults ? (searchResults.TotalRecordCount ?? searchResults.Items.length) : undefined
  const narrowed = Boolean(filtersParam || genresParam)

  return (
    <div className={`px-4 sm:px-6 lg:px-12 pb-16 ${__WEBOS__ && isNameSort ? 'lg:pr-14' : ''}`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 pt-5 sm:pt-6 pb-3">
        <h1 className="page-title">{view?.Name ?? 'Library'}</h1>
        {searching && searchCount !== undefined ? (
          <span className="text-sm text-ink-400">
            {searchCount.toLocaleString()} of {total.toLocaleString()} {narrowed ? 'filtered titles' : 'titles'}
          </span>
        ) : (
          total > 0 && (
            <span className="text-sm text-ink-400">
              {total.toLocaleString()}{' '}
              {narrowed ? (total === 1 ? 'match' : 'matches') : total === 1 ? 'title' : 'titles'}
            </span>
          )
        )}
        <div className="flex-1" />
        <div className="flex w-full sm:w-auto items-center gap-2">
          <div className="relative flex-1 min-w-0 sm:flex-none sm:w-52">
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={`Filter ${view?.Name?.toLowerCase() ?? ''}…`}
              aria-label={`Filter ${view?.Name ?? 'library'} by title`}
              enterKeyHint="search"
              className="w-full h-9 rounded-full bg-ink-800/80 border border-white/10 pl-4 pr-8 text-sm outline-none focus:border-accent-500 placeholder:text-ink-400"
            />
            {filter && (
              <button
                type="button"
                onClick={() => setFilter('')}
                aria-label="Clear filter"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 h-6 w-6 rounded-full flex items-center justify-center text-ink-400 hover:text-white hover:bg-white/10 transition-colors"
              >
                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => surprise({ parentId: viewId, includeItemTypes })}
            disabled={surprising}
            aria-label="Surprise me"
            title="Surprise me"
            className="shrink-0 inline-flex h-9 items-center gap-2 rounded-full bg-ink-800/80 border border-white/10 px-3.5 text-sm text-ink-200 hover:text-white hover:border-white/20 disabled:opacity-60 transition-colors"
          >
            <DiceIcon spinning={surprising} />
            <span className="hidden sm:inline">Surprise me</span>
          </button>
          <div role="group" aria-label="Layout" className="shrink-0 inline-flex p-0.5 rounded-full bg-ink-800/80 border border-white/10">
            {(['grid', 'list'] as const).map((l) => (
              <button
                key={l}
                type="button"
                aria-label={l === 'grid' ? 'Grid' : 'List'}
                aria-pressed={layout === l}
                onClick={() => setLayout(l)}
                className={`h-8 w-9 rounded-full flex items-center justify-center transition-colors ${layout === l ? 'bg-white/15 text-white' : 'text-ink-400 hover:text-white'}`}
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                  {l === 'grid' ? (
                    <path strokeLinejoin="round" d="M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z" />
                  ) : (
                    <path strokeLinecap="round" d="M8.5 6H20M8.5 12H20M8.5 18H20M4 6h.01M4 12h.01M4 18h.01" />
                  )}
                </svg>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Filters: watch state, genres, sort — the app's own menus, not native selects. On a
          phone they wrap: Genre and Sort get a row of their own instead of hiding off screen. */}
      <div className="flex flex-wrap items-center gap-2 pb-4">
        <div role="group" aria-label="Watch state" className="inline-flex max-w-full shrink-0 overflow-x-auto no-scrollbar p-0.5 rounded-full bg-ink-800/80 border border-white/10">
          {WATCH_STATES.map((w) => (
            <button
              key={w.key}
              type="button"
              aria-pressed={watchState === w.key}
              onClick={() => setWatchState(w.key)}
              className={`h-8 px-3.5 rounded-full text-sm whitespace-nowrap transition-colors ${
                watchState === w.key ? 'bg-white text-ink-950 font-semibold' : 'text-ink-200 hover:text-white font-medium'
              }`}
            >
              {w.label}
            </button>
          ))}
        </div>
        {genreList && genreList.Items.length > 0 && (
          <MultiSelectMenu
            label="Genre"
            values={selectedGenres}
            options={genreList.Items.map((g) => g.Name)}
            onChange={setSelectedGenres}
          />
        )}
        <div className="flex-1" />
        <SelectMenu
          label="Sort by"
          prefix="Sort:"
          value={sortIdx}
          options={SORT_OPTIONS.map((o, i) => ({ value: i, label: o.label }))}
          onChange={setSortIdx}
          align="right"
        />
      </div>

      {searching ? (
        // Same Grid / List choice as the whole library.
        <div className={listMode ? 'grid gap-2.5' : 'grid gap-2.5 sm:gap-4 grid-cols-2 min-[480px]:grid-cols-3 sm:grid-cols-[repeat(auto-fill,minmax(180px,1fr))]'}>
          {searchLoading
            ? Array.from({ length: 12 }).map((_, i) => (listMode ? <div key={i} className="h-[96px] w-full rounded-xl shimmer" /> : <CardSkeleton key={i} />))
            : searchResults?.Items.map((item) =>
                listMode ? (
                  <div key={item.Id} className="cv-card">
                    <ListRow item={item} />
                  </div>
                ) : (
                  <div key={item.Id} className="cv-card">
                    <MediaCard item={item} />
                  </div>
                ),
              )}
          {!searchLoading && searchResults?.Items.length === 0 && (
            <p className="col-span-full text-ink-400 py-12 text-center">
              Nothing matches “{debouncedFilter}”
            </p>
          )}
        </div>
      ) : indexError && !index ? (
        <div className="py-16 text-center">
          <p className="text-lg font-semibold text-white">Couldn’t load {view?.Name?.toLowerCase() ?? 'this library'}</p>
          <p className="mt-1 text-sm text-ink-400">Check your connection and try again.</p>
          <button
            type="button"
            onClick={() => void refetchIndex()}
            className="mt-5 inline-flex h-10 items-center rounded-full bg-white px-5 text-sm font-semibold text-ink-950 hover:bg-ink-200 transition-colors"
          >
            Try again
          </button>
        </div>
      ) : indexLoading && !index ? (
        <div className={listMode ? 'grid gap-2.5' : 'grid gap-2.5 sm:gap-4 grid-cols-2 min-[480px]:grid-cols-3 sm:grid-cols-[repeat(auto-fill,minmax(180px,1fr))]'}>
          {Array.from({ length: 18 }).map((_, i) =>
            listMode ? <div key={i} className="h-[96px] w-full rounded-xl shimmer" /> : <CardSkeleton key={i} />,
          )}
        </div>
      ) : index && total === 0 && (filtersParam || genresParam) ? (
        <div className="py-16 text-center">
          <p className="text-lg font-semibold text-white">Nothing matches these filters</p>
          <p className="mt-1 text-sm text-ink-400">Try another genre or watch state.</p>
          <button
            type="button"
            onClick={() => {
              setWatchState('all')
              setSelectedGenres(new Set())
            }}
            className="mt-5 inline-flex h-10 items-center rounded-lg bg-white px-4 text-sm font-semibold text-ink-950 hover:bg-ink-200 transition-colors"
          >
            Clear filters
          </button>
        </div>
      ) : index && total === 0 ? (
        <div className="py-16 text-center">
          <p className="text-lg font-semibold text-white">This library is empty</p>
          <p className="mt-1 text-sm text-ink-400">Titles show up here as soon as they’re added.</p>
          <Link to="/" className="mt-5 inline-flex h-10 items-center rounded-lg bg-white px-4 text-sm font-semibold text-ink-950 hover:bg-ink-200 transition-colors">
            Back to Home
          </Link>
        </div>
      ) : (
        <>
          <div ref={gridRef} className="relative" style={{ height: virtualizer.getTotalSize() / zoom }}>
            {gridWidth > 0 &&
              virtualRows.map((vRow) => (
                <div
                  key={vRow.key}
                  // Grid, not flex + gap: flex gap is ignored on older TV engines
                  // (LG CX = Chromium 68), which butted every poster together.
                  className="absolute left-0 w-full grid"
                  style={{
                    transform: `translateY(${vRow.start / zoom - scrollMargin}px)`,
                    gap: GAP,
                    gridTemplateColumns: listMode ? '1fr' : `repeat(${columns}, ${cardWidth}px)`,
                  }}
                >
                  {Array.from({ length: columns }).map((_, col) => {
                    const itemIndex = vRow.index * columns + col
                    if (itemIndex >= total) return <div key={col} style={{ width: cardWidth }} />
                    const item = itemMap.get(itemIndex)
                    if (listMode) {
                      return item ? (
                        <ListRow key={item.Id} item={item} />
                      ) : (
                        <div key={`s${col}`} className="h-[96px] w-full rounded-xl shimmer" />
                      )
                    }
                    return item ? (
                      <MediaCard key={item.Id} item={item} width={cardWidth} autoFocus={itemIndex === 0} />
                    ) : (
                      <CardSkeleton key={`s${col}`} width={cardWidth} />
                    )
                  })}
                </div>
              ))}
          </div>

          {index && isNameSort && index.letters.length > 1 && (
            <AlphabetRail
              available={availableLetters}
              active={activeLetter}
              onJump={jumpToLetter}
            />
          )}

          {/* Floating letter chip while fast-scrolling. Portaled for the same
              reason as AlphabetRail: position:fixed breaks inside the animated
              .page-enter wrapper (transform = containing block). */}
          {scrolling &&
            isNameSort &&
            activeLetter &&
            createPortal(
              <div className="letter-pop fixed right-16 top-1/2 -translate-y-1/2 z-40 hidden lg:flex h-16 w-16 items-center justify-center rounded-2xl bg-ink-900/85 backdrop-blur-xl border border-white/10 shadow-2xl text-3xl font-bold text-white pointer-events-none">
                {activeLetter}
              </div>,
              document.body,
            )}
        </>
      )}
    </div>
  )
}
