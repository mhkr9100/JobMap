"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bookmark, CheckCircle2, List, Loader2, Map as MapIcon, MapPin, Plane, Search, SlidersHorizontal, X } from "lucide-react";
import ExploreMap, { type Bounds, type MapPlace, type MapTarget } from "@/components/explore/ExploreMap";
import PlaceCard from "@/components/jobs/PlaceCard";
import {
  DEFAULT_FILTERS,
  JOB_TYPES,
  PAY_OPTIONS,
  POSTED_OPTIONS,
  countActiveFilters,
  filterJobs,
  filtersFromParams,
  filtersToParams,
  isNewJob,
  jobPay,
  postedLabel,
  type JobFilters,
} from "@/lib/jobFilters";
import { geocodeStartingLocation } from "@/lib/geocoder";
import { groupJobPlaces, placeName, type JobPlace } from "@/lib/places";
import { REGION_NAME } from "@/lib/region";
import { lastJobSource, loadRegionJobs } from "@/lib/regionJobs";
import { setJobStatus, useTracker } from "@/lib/tracker";
import { cn } from "@/lib/utils";
import type { Job } from "@/types";

type Sort = "newest" | "pay" | "company";
const PAGE = 40;
const STALE_AFTER_DAYS = 2;

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-semibold transition",
        active ? "border-blue-600 bg-blue-600 text-white" : "border-slate-200 bg-white text-slate-700 hover:border-slate-400",
      )}
    >
      {children}
    </button>
  );
}

function SelectChip<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: [T, string][];
  onChange: (value: T) => void;
}) {
  const active = value !== options[0][0];
  return (
    <label
      className={cn(
        "relative flex shrink-0 items-center rounded-full border text-xs font-semibold transition",
        active ? "border-blue-600 bg-blue-600 text-white" : "border-slate-200 bg-white text-slate-700 hover:border-slate-400",
      )}
    >
      <span className="sr-only">{label}</span>
      <select
        value={String(value)}
        onChange={(e) => {
          const picked = options.find(([option]) => String(option) === e.target.value);
          if (picked) onChange(picked[0]);
        }}
        className="cursor-pointer appearance-none bg-transparent py-1.5 pl-3 pr-7 outline-none"
      >
        {options.map(([option, text]) => (
          <option key={String(option)} value={String(option)} className="text-slate-900">
            {text}
          </option>
        ))}
      </select>
      <span aria-hidden className="pointer-events-none absolute right-2.5 text-[9px]">
        ▼
      </span>
    </label>
  );
}

function JobListItem({
  job,
  place,
  status,
  active,
  onOpen,
  onHover,
}: {
  job: Job;
  place: JobPlace;
  status: "saved" | "applied" | undefined;
  active: boolean;
  onOpen: () => void;
  onHover: (hovering: boolean) => void;
}) {
  const posted = postedLabel(job.postedAt);
  return (
    <li>
      <div
        role="button"
        tabIndex={0}
        onClick={onOpen}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onOpen();
          }
        }}
        onMouseEnter={() => onHover(true)}
        onMouseLeave={() => onHover(false)}
        className={cn(
          "group flex cursor-pointer gap-3 rounded-2xl border p-3 text-left transition focus-visible:outline-2 focus-visible:outline-blue-500",
          active ? "border-cyan-500 bg-cyan-50" : "border-slate-200 bg-white hover:border-blue-300 hover:bg-blue-50/40",
        )}
      >
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold leading-snug text-slate-900">{job.title}</p>
          <p className="mt-0.5 truncate text-xs text-slate-600">
            {job.company}
            <span className="text-slate-400"> · {place.kind === "area" ? `${place.label} (area)` : place.label}</span>
          </p>
          <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
            {status === "applied" && (
              <span className="flex items-center gap-1 rounded-full bg-emerald-100 px-1.5 py-px font-bold text-emerald-700">
                <CheckCircle2 className="size-3" /> Applied
              </span>
            )}
            {isNewJob(job) && <span className="rounded-full bg-blue-100 px-1.5 py-px font-bold text-blue-700">New</span>}
            {job.salary && <span className="font-semibold text-slate-800">{job.salary}</span>}
            {job.jobType && <span className="text-slate-500">{job.jobType}</span>}
            {posted && <span className="text-slate-400">· {posted}</span>}
          </p>
        </div>
        {status !== "applied" && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setJobStatus(job.id, status === "saved" ? null : "saved");
            }}
            aria-pressed={status === "saved"}
            aria-label={status === "saved" ? "Remove from saved" : "Save job"}
            title={status === "saved" ? "Remove from saved" : "Save job"}
            className={cn(
              "h-fit rounded-lg p-1.5 transition",
              status === "saved" ? "bg-amber-100 text-amber-600" : "text-slate-300 hover:bg-slate-100 hover:text-slate-700",
            )}
          >
            <Bookmark className="size-4" fill={status === "saved" ? "currentColor" : "none"} />
          </button>
        )}
      </div>
    </li>
  );
}

export default function JobExplorer() {
  const router = useRouter();
  const tracker = useTracker();
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sampleData, setSampleData] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [filters, setFilters] = useState<JobFilters>(DEFAULT_FILTERS);
  const [urlReady, setUrlReady] = useState(false);
  const [bounds, setBounds] = useState<Bounds | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [target, setTarget] = useState<MapTarget | null>(null);
  const [sort, setSort] = useState<Sort>("newest");
  const [limit, setLimit] = useState(PAGE);
  const [mobileView, setMobileView] = useState<"map" | "list">("map");
  const [showFilters, setShowFilters] = useState(false);
  const [place, setPlace] = useState("");
  const [placeBusy, setPlaceBusy] = useState(false);
  const [placeError, setPlaceError] = useState<string | null>(null);
  const [now, setNow] = useState(0);

  // ---- Data ----
  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    void loadRegionJobs(controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setNow(Date.now());
        setJobs(loaded);
        setSampleData(lastJobSource() === "sample");
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => controller.abort();
  }, [attempt]);

  // ---- Filters and the open place live in the URL, so a search can be bookmarked or shared ----
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setFilters(filtersFromParams(params));
    setSelectedId(params.get("place"));
    setUrlReady(true);
  }, []);
  useEffect(() => {
    if (!urlReady) return;
    const params = new URLSearchParams(window.location.search);
    filtersToParams(filters, params);
    if (selectedId) params.set("place", selectedId);
    else params.delete("place");
    const query = params.toString();
    window.history.replaceState(null, "", query ? `?${query}` : window.location.pathname);
  }, [urlReady, filters, selectedId]);

  const allPlaces = useMemo(() => (jobs ? groupJobPlaces(jobs) : []), [jobs]);
  const placeById = useMemo(() => new Map(allPlaces.map((p) => [p.id, p])), [allPlaces]);
  const placeOfJob = useMemo(() => {
    const byJob = new Map<string, JobPlace>();
    for (const p of allPlaces) for (const job of p.jobs) byJob.set(job.id, p);
    return byJob;
  }, [allPlaces]);

  const filtered = useMemo(() => (jobs ? filterJobs(jobs, filters, tracker, now || undefined) : []), [jobs, filters, tracker, now]);
  const matchesByPlace = useMemo(() => {
    const byPlace = new Map<string, Job[]>();
    for (const job of filtered) {
      const p = placeOfJob.get(job.id);
      if (!p) continue;
      const list = byPlace.get(p.id);
      if (list) list.push(job);
      else byPlace.set(p.id, [job]);
    }
    return byPlace;
  }, [filtered, placeOfJob]);

  const mapPlaces = useMemo<MapPlace[]>(
    () =>
      [...matchesByPlace].map(([id, matches]) => {
        const p = placeById.get(id)!;
        const statuses = new Set(p.jobs.map((job) => tracker[job.id]?.status));
        return {
          id,
          name: placeName(p),
          lngLat: p.lngLat,
          jobs: matches.length,
          state: statuses.has("applied") ? "applied" : statuses.has("saved") ? "saved" : p.kind === "area" ? "area" : "place",
        };
      }),
    [matchesByPlace, placeById, tracker],
  );

  const inView = useMemo(() => {
    const inside = (p: JobPlace) => {
      if (!bounds) return true;
      const [lng, lat] = p.lngLat;
      return lng >= bounds[0] && lng <= bounds[2] && lat >= bounds[1] && lat <= bounds[3];
    };
    const list = filtered.filter((job) => {
      const p = placeOfJob.get(job.id);
      return p ? inside(p) : false;
    });
    const time = (job: Job) => (job.postedAt ? Date.parse(job.postedAt) : 0);
    return list.sort((a, b) =>
      sort === "pay"
        ? jobPay(b) - jobPay(a) || time(b) - time(a)
        : sort === "company"
          ? a.company.localeCompare(b.company) || a.title.localeCompare(b.title)
          : time(b) - time(a) || a.title.localeCompare(b.title),
    );
  }, [filtered, placeOfJob, bounds, sort]);

  useEffect(() => setLimit(PAGE), [filters, bounds, sort]);

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const job of jobs ?? []) if (job.jobFunction) counts.set(job.jobFunction, (counts.get(job.jobFunction) ?? 0) + 1);
    return [...counts].sort((a, b) => a[0].localeCompare(b[0]));
  }, [jobs]);

  const counts = useMemo(() => {
    let saved = 0;
    let applied = 0;
    for (const entry of Object.values(tracker)) {
      if (entry.status === "saved") saved++;
      else applied++;
    }
    return { saved, applied };
  }, [tracker]);

  const latestPosted = useMemo(() => {
    let latest = 0;
    for (const job of jobs ?? []) if (job.postedAt) latest = Math.max(latest, Date.parse(job.postedAt));
    return latest;
  }, [jobs]);
  const staleDays = latestPosted && now ? Math.floor((now - latestPosted) / 86_400_000) : 0;

  const selected = selectedId ? placeById.get(selectedId) : undefined;
  const selectedMatches = selectedId ? matchesByPlace.get(selectedId) : undefined;

  // A shared link to a place flies the map there once the jobs have loaded.
  const [flewToShared, setFlewToShared] = useState(false);
  useEffect(() => {
    if (flewToShared || !selected) return;
    setFlewToShared(true);
    setTarget({ center: selected.lngLat, zoom: 14.5, nonce: Date.now() });
  }, [selected, flewToShared]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelectedId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const update = useCallback((patch: Partial<JobFilters>) => setFilters((current) => ({ ...current, ...patch })), []);
  const openPlace = useCallback((id: string, fly: boolean) => {
    setSelectedId(id);
    setMobileView("map");
    if (fly) {
      const p = placeById.get(id);
      if (p) setTarget({ center: p.lngLat, zoom: p.kind === "area" ? 12.5 : 15, nonce: Date.now() });
    }
  }, [placeById]);

  async function goToPlace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = place.trim();
    if (!query || placeBusy) return;
    setPlaceBusy(true);
    setPlaceError(null);
    try {
      const result = await geocodeStartingLocation(query);
      if (!result) {
        setPlaceError(`Could not find that place around ${REGION_NAME}.`);
      } else {
        setTarget({ center: result.coords, zoom: result.isCityOnly ? 12.5 : 14.5, nonce: Date.now() });
        setMobileView("map");
        setPlace("");
      }
    } finally {
      setPlaceBusy(false);
    }
  }

  const flyHref = (() => {
    const params = new URLSearchParams();
    const center = selected?.lngLat ?? (bounds ? [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2] : null);
    if (center) {
      params.set("lat", center[1].toFixed(5));
      params.set("lon", center[0].toFixed(5));
    }
    if (filters.query.trim()) params.set("q", filters.query.trim());
    const query = params.toString();
    return query ? `/fly?${query}` : "/fly";
  })();

  const activeFilters = countActiveFilters(filters);
  const resultsLabel = jobs ? `${inView.length.toLocaleString()} job${inView.length === 1 ? "" : "s"} in this area` : "Loading jobs…";

  const filterBar = (
    <>
      <SelectChip
        label="Category"
        value={filters.category}
        options={[["", "All categories"], ...categories.map(([name, n]): [string, string] => [name, `${name} (${n})`])]}
        onChange={(category) => update({ category })}
      />
      {JOB_TYPES.map((type) => (
        <Chip
          key={type}
          active={filters.types.includes(type)}
          onClick={() =>
            update({ types: filters.types.includes(type) ? filters.types.filter((t) => t !== type) : [...filters.types, type] })
          }
        >
          {type}
        </Chip>
      ))}
      <SelectChip label="Pay" value={filters.minPay} options={PAY_OPTIONS} onChange={(minPay) => update({ minPay })} />
      <SelectChip label="Posted" value={filters.postedWithin} options={POSTED_OPTIONS} onChange={(postedWithin) => update({ postedWithin })} />
      <span className="mx-1 hidden h-5 w-px shrink-0 bg-slate-200 sm:block" />
      <Chip active={filters.list === "saved"} onClick={() => update({ list: filters.list === "saved" ? "all" : "saved" })}>
        <Bookmark className="size-3.5" /> Saved {counts.saved}
      </Chip>
      <Chip active={filters.list === "applied"} onClick={() => update({ list: filters.list === "applied" ? "all" : "applied" })}>
        <CheckCircle2 className="size-3.5" /> Applied {counts.applied}
      </Chip>
      {(activeFilters > 0 || filters.query) && (
        <button
          type="button"
          onClick={() => setFilters(DEFAULT_FILTERS)}
          className="shrink-0 px-2 text-xs font-semibold text-slate-500 underline hover:text-slate-900"
        >
          Clear all
        </button>
      )}
    </>
  );

  return (
    <div className="fixed inset-0 flex flex-col bg-slate-50 font-sans text-slate-900">
      {/* ---- Top bar ---- */}
      <header className="z-20 flex items-center gap-2 border-b border-slate-200 bg-white px-3 py-2.5 sm:gap-3 sm:px-4">
        <Link href="/" className="flex shrink-0 items-center gap-1.5 text-base font-extrabold tracking-tight">
          <span className="flex size-7 items-center justify-center rounded-full bg-blue-600 text-white">
            <MapPin className="size-4" strokeWidth={2.75} />
          </span>
          <span className="hidden sm:inline">JobMap</span>
          <span className="hidden font-medium text-slate-400 lg:inline">{REGION_NAME}</span>
        </Link>
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 focus-within:border-blue-500 focus-within:bg-white md:max-w-md">
          <Search className="size-4 shrink-0 text-slate-400" />
          <span className="sr-only">Search jobs</span>
          <input
            value={filters.query}
            onChange={(e) => update({ query: e.target.value })}
            placeholder="Job title, company, or keyword"
            className="w-full min-w-0 bg-transparent py-2 text-sm outline-none placeholder:text-slate-400"
          />
          {filters.query && (
            <button type="button" onClick={() => update({ query: "" })} aria-label="Clear search" className="text-slate-400 hover:text-slate-700">
              <X className="size-4" />
            </button>
          )}
        </label>
        <form onSubmit={(e) => void goToPlace(e)} className="hidden min-w-0 flex-1 items-center gap-2 rounded-full border border-slate-200 bg-slate-50 pl-3 pr-1 focus-within:border-blue-500 focus-within:bg-white md:flex md:max-w-xs">
          <MapPin className="size-4 shrink-0 text-slate-400" />
          <label htmlFor="go-to" className="sr-only">
            Show jobs near a place
          </label>
          <input
            id="go-to"
            value={place}
            onChange={(e) => setPlace(e.target.value)}
            placeholder="Near: a city, ZIP code or address…"
            className="w-full min-w-0 bg-transparent py-2 text-sm outline-none placeholder:text-slate-400"
          />
          <button
            disabled={placeBusy || !place.trim()}
            className="shrink-0 rounded-full bg-slate-900 px-3 py-1 text-xs font-bold text-white disabled:opacity-30"
          >
            {placeBusy ? <Loader2 className="size-3.5 animate-spin" /> : "Go"}
          </button>
        </form>
        <button
          type="button"
          onClick={() => setShowFilters((open) => !open)}
          aria-expanded={showFilters}
          className="relative flex shrink-0 items-center gap-1 rounded-full border border-slate-200 p-2 text-slate-700 sm:hidden"
          aria-label="Filters"
        >
          <SlidersHorizontal className="size-4" />
          {activeFilters > 0 && (
            <span className="absolute -right-1 -top-1 flex size-4 items-center justify-center rounded-full bg-blue-600 text-[10px] font-bold text-white">
              {activeFilters}
            </span>
          )}
        </button>
        <Link
          href={flyHref}
          title="Explore these jobs from the air"
          className="flex shrink-0 items-center gap-1.5 rounded-full bg-amber-400 px-3 py-2 text-xs font-bold text-slate-950 transition hover:bg-amber-300"
        >
          <Plane className="size-4" /> <span className="hidden sm:inline">Fly over</span>
        </Link>
      </header>

      {/* ---- Filters ---- */}
      <div
        className={cn(
          "z-10 gap-2 border-b border-slate-200 bg-white px-3 py-2 sm:flex sm:overflow-x-auto sm:px-4",
          showFilters ? "flex flex-wrap" : "hidden",
        )}
      >
        {filterBar}
      </div>
      {placeError && (
        <p role="alert" className="border-b border-rose-200 bg-rose-50 px-4 py-1.5 text-xs text-rose-800">
          {placeError}
        </p>
      )}
      {sampleData && (
        <p className="border-b border-sky-200 bg-sky-50 px-4 py-1.5 text-xs text-sky-900">
          Sample data: these companies and jobs are made up. Put your own jobs in a JSON file to replace them (see the README).
        </p>
      )}
      {staleDays >= STALE_AFTER_DAYS && (
        <p className="border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-900">
          Newest listings were added {staleDays} days ago — some jobs may already be filled.
        </p>
      )}

      {/* ---- List + map ---- */}
      <main className="relative flex min-h-0 flex-1">
        <aside
          className={cn(
            "z-10 flex-col border-r border-slate-200 bg-white md:flex md:w-[25rem] md:shrink-0",
            mobileView === "list" ? "absolute inset-0 flex" : "hidden",
          )}
        >
          <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3">
            <p className="text-sm font-bold" role="status">
              {resultsLabel}
            </p>
            <SelectChip
              label="Sort"
              value={sort}
              options={[
                ["newest", "Newest"],
                ["pay", "Highest pay"],
                ["company", "Company A–Z"],
              ]}
              onChange={setSort}
            />
          </div>
          <div className="job-scrollbar flex-1 overflow-y-auto px-3 pb-20 md:pb-4">
            {loadError ? (
              <div className="p-6 text-center text-sm text-slate-600">
                Jobs could not be loaded ({loadError}).
                <button type="button" onClick={() => setAttempt((n) => n + 1)} className="ml-1 font-semibold text-blue-600 underline">
                  Try again
                </button>
              </div>
            ) : !jobs ? (
              <ul className="flex flex-col gap-2" aria-hidden>
                {Array.from({ length: 6 }, (_, i) => (
                  <li key={i} className="h-[84px] animate-pulse rounded-2xl bg-slate-100" />
                ))}
              </ul>
            ) : inView.length === 0 ? (
              <div className="px-4 py-10 text-center text-sm text-slate-600">
                <p className="font-semibold text-slate-900">No jobs match here.</p>
                <p className="mt-1">Zoom out or drag the map{activeFilters || filters.query ? ", or clear some filters" : ""}.</p>
                {(activeFilters > 0 || filters.query) && (
                  <button type="button" onClick={() => setFilters(DEFAULT_FILTERS)} className="mt-3 font-semibold text-blue-600 underline">
                    Clear all filters
                  </button>
                )}
              </div>
            ) : (
              <>
                <ul className="flex flex-col gap-2">
                  {inView.slice(0, limit).map((job) => {
                    const p = placeOfJob.get(job.id)!;
                    return (
                      <JobListItem
                        key={job.id}
                        job={job}
                        place={p}
                        status={tracker[job.id]?.status}
                        active={p.id === selectedId}
                        onOpen={() => openPlace(p.id, true)}
                        onHover={(hovering) => setHoveredId(hovering ? p.id : null)}
                      />
                    );
                  })}
                </ul>
                {inView.length > limit && (
                  <button
                    type="button"
                    onClick={() => setLimit((n) => n + PAGE)}
                    className="mt-3 w-full rounded-xl border border-slate-200 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    Show more ({(inView.length - limit).toLocaleString()} left)
                  </button>
                )}
              </>
            )}
          </div>
        </aside>

        <section className="relative min-w-0 flex-1" aria-label="Map of jobs">
          <ExploreMap
            places={mapPlaces}
            selectedId={selectedId}
            hoveredId={hoveredId}
            target={target}
            onSelect={(id) => openPlace(id, false)}
            onBoundsChange={setBounds}
          />
          <div className="pointer-events-none absolute left-3 top-3 flex flex-wrap gap-1.5 text-[11px] font-semibold">
            {[
              ["#2563eb", "Hiring here"],
              ["#9333ea", "City only"],
              ["#f59e0b", "Saved"],
              ["#10b981", "Applied"],
            ].map(([color, label]) => (
              <span key={label} className="flex items-center gap-1 rounded-full bg-white/90 px-2 py-1 shadow-sm">
                <span className="size-2.5 rounded-full" style={{ background: color }} />
                {label}
              </span>
            ))}
          </div>
          {selected && (
            <PlaceCard
              key={selected.id}
              place={selected}
              jobs={selectedMatches ?? selected.jobs}
              onClose={() => setSelectedId(null)}
              onFlyHere={() => {
                const params = new URLSearchParams({ lat: selected.lngLat[1].toFixed(5), lon: selected.lngLat[0].toFixed(5) });
                if (filters.query.trim()) params.set("q", filters.query.trim());
                router.push(`/fly?${params}`);
              }}
              className="absolute inset-x-2 bottom-2 z-20 max-h-[75%] md:inset-x-auto md:bottom-3 md:right-3 md:top-3 md:max-h-none md:w-[23rem]"
            />
          )}
        </section>

        {/* Mobile: switch between map and list */}
        {!selected && (
          <button
            type="button"
            onClick={() => setMobileView((view) => (view === "map" ? "list" : "map"))}
            className="absolute bottom-5 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full bg-slate-900 px-5 py-3 text-sm font-bold text-white shadow-2xl md:hidden"
          >
            {mobileView === "map" ? (
              <>
                <List className="size-4" /> List · {inView.length.toLocaleString()}
              </>
            ) : (
              <>
                <MapIcon className="size-4" /> Map
              </>
            )}
          </button>
        )}
      </main>
    </div>
  );
}
