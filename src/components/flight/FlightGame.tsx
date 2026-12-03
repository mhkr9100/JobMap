"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Keyboard, Layers, Map as MapIcon, MapPin, Minus, Navigation, Pause, Play, Plus, Search } from "lucide-react";
import PlaceCard from "@/components/jobs/PlaceCard";
import JobMiniMap from "@/components/flight/JobMiniMap";
import type { ControlAxes, FlightGame as Game, HudState } from "@/lib/flight/engine";
import type { JobEvent, JobPlace, JobStatus, NearbyPlace, PlaceSummary } from "@/lib/flight/jobs";
import type { GroundStyle } from "@/lib/flight/world";
import { REGION_NAME } from "@/lib/region";
import { loadRegionJobs } from "@/lib/regionJobs";
import { geocodeStartingLocation } from "@/lib/geocoder";
import type { Job } from "@/types";

const VISITED_KEY = "jobmap-flight-visited-v1";
const GROUND_KEY = "jobmap-flight-ground-v1";

const INITIAL_HUD: HudState = {
  speedKts: 0,
  altitudeFt: 0,
  minAltitudeFt: 0,
  maxAltitudeFt: 1,
  headingDeg: 90,
  throttle: 0.55,
  crashed: false,
  holding: false,
  cameraMode: "chase",
  mapLabel: "Loading map…",
  attribution: "",
  lat: 0,
  lon: 0,
  warning: null,
};

const CARDINALS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const CONTROLS: [string[], string][] = [
  [["↑", "↓"], "Nose up / down"],
  [["←", "→"], "Bank"],
  [["W", "S"], "Faster / slower"],
  [["A", "D"], "Rudder"],
  [["E"], "Nearest jobs"],
  [["Space"], "Hold"],
  [["C"], "Camera"],
  [["M"], "Map of all jobs"],
  [["R"], "Reset"],
];

function readVisited(): string[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(VISITED_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function readGroundStyle(): GroundStyle {
  try {
    return window.localStorage.getItem(GROUND_KEY) === "satellite" ? "satellite" : "map";
  } catch {
    return "map";
  }
}

function jobsLabel(n: number): string {
  return `${n.toLocaleString()} job${n === 1 ? "" : "s"}`;
}

function distanceLabel(meters: number): string {
  const miles = meters / 1609.344;
  return miles < 0.1 ? `${Math.round(meters * 3.281)} ft` : `${miles.toFixed(1)} mi`;
}

function HoldButton({
  label,
  axis,
  value,
  game,
  className = "",
}: {
  label: string;
  axis: keyof ControlAxes;
  value: number;
  game: React.RefObject<Game | null>;
  className?: string;
}) {
  const set = (v: number) => game.current?.setTouchAxes({ [axis]: v });
  return (
    <button
      type="button"
      aria-label={label}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        set(value);
      }}
      onPointerUp={() => set(0)}
      onPointerCancel={() => set(0)}
      onLostPointerCapture={() => set(0)}
      onContextMenu={(e) => e.preventDefault()}
      className={`flex size-14 select-none items-center justify-center rounded-2xl bg-black/35 text-xl font-bold text-white backdrop-blur-sm active:bg-white/40 ${className}`}
    >
      {label}
    </button>
  );
}

function Readout({ label, value, unit }: { label: string; value: string; unit: string }) {
  return (
    <div>
      <dt className="text-[10px] font-semibold uppercase tracking-wider text-white/55">{label}</dt>
      <dd className="text-lg font-bold leading-tight tabular-nums">
        {value} <span className="text-[11px] font-medium text-white/60">{unit}</span>
      </dd>
    </div>
  );
}

/** One click changes the power by a clear step; holding keeps changing it. */
function ThrottleButton({ direction, game }: { direction: 1 | -1; game: React.RefObject<Game | null> }) {
  const holdTimer = useRef<number | undefined>(undefined);
  const release = () => {
    window.clearTimeout(holdTimer.current);
    game.current?.setTouchAxes({ throttle: 0 });
  };
  return (
    <button
      type="button"
      aria-label={direction > 0 ? "Faster" : "Slower"}
      title={direction > 0 ? "Faster (W)" : "Slower (S)"}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        game.current?.nudgeThrottle(direction * 0.1);
        holdTimer.current = window.setTimeout(() => game.current?.setTouchAxes({ throttle: direction }), 350);
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onLostPointerCapture={release}
      onContextMenu={(e) => e.preventDefault()}
      className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-white/25 bg-white/10 transition hover:bg-white/25 active:bg-amber-400 active:text-slate-950"
    >
      {direction > 0 ? <Plus className="size-4" /> : <Minus className="size-4" />}
    </button>
  );
}

function BearingArrow({ bearing }: { bearing: number }) {
  return <Navigation className="size-3.5 shrink-0" style={{ transform: `rotate(${bearing - 45}deg)` }} aria-hidden />;
}

export default function FlightGame() {
  const containerRef = useRef<HTMLDivElement>(null);
  const gameRef = useRef<Game | null>(null);
  const jobsRef = useRef<Job[] | null>(null);
  const queryRef = useRef("");
  const [hud, setHud] = useState<HudState>(INITIAL_HUD);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<JobStatus | null>(null);
  const [selected, setSelected] = useState<{ place: JobPlace; matches: Job[] } | null>(null);
  const [visitedToast, setVisitedToast] = useState<{ id: string; name: string; jobs: number } | null>(null);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [jobsAttempt, setJobsAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [flyTo, setFlyTo] = useState("");
  const [flyBusy, setFlyBusy] = useState(false);
  const [flyError, setFlyError] = useState<string | null>(null);
  const [showHint, setShowHint] = useState(true);
  const [places, setPlaces] = useState<PlaceSummary[]>([]);
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());
  const [mapExpanded, setMapExpanded] = useState(false);
  const [groundStyle, setGroundStyle] = useState<GroundStyle>("map");
  const [showControls, setShowControls] = useState(false);
  const overlayRef = useRef({ mapExpanded, cardOpen: false });
  overlayRef.current = { mapExpanded, cardOpen: selected !== null };

  const onJobEvent = useCallback((event: JobEvent) => {
    if (event.type === "status") {
      setStatus(event.status);
    } else if (event.type === "places") {
      setPlaces(event.places);
    } else if (event.type === "select") {
      setSelected(event.place ? { place: event.place, matches: event.matches } : null);
    } else {
      setVisitedToast({ id: event.place.id, name: event.place.companies[0]?.name ?? event.place.label, jobs: event.matches.length });
      setVisited((current) => new Set(current).add(event.place.id));
      try {
        const stored = new Set(readVisited()).add(event.place.id);
        window.localStorage.setItem(VISITED_KEY, JSON.stringify([...stored]));
      } catch {
        // Private mode: progress just is not remembered.
      }
    }
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let game: Game | null = null;
    let cancelled = false;

    void import("@/lib/flight/engine")
      .then(({ FlightGame: Engine }) => {
        if (cancelled) return;
        game = new Engine({
          container,
          mapboxToken: process.env.NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN ?? "",
          googleKey: process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY || undefined,
          onHud: setHud,
          onJobEvent,
          visited: readVisited(),
          groundStyle: readGroundStyle(),
        });
        gameRef.current = game;
        if (jobsRef.current) game.setJobs(jobsRef.current);
        game.setJobFilter(queryRef.current);
        const started = game;
        return game.start().then(() => {
          // Arriving from the jobs map ("Fly over" / "Fly here"): take off next to that spot.
          const params = new URLSearchParams(window.location.search);
          const lat = Number(params.get("lat"));
          const lon = Number(params.get("lon"));
          if (!cancelled && params.has("lat") && Number.isFinite(lat) && Number.isFinite(lon)) started.approach(lat, lon);
        });
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));

    return () => {
      cancelled = true;
      game?.dispose();
      gameRef.current = null;
    };
  }, [onJobEvent]);

  useEffect(() => {
    setVisited(new Set(readVisited()));
    setGroundStyle(readGroundStyle());
    const q = new URLSearchParams(window.location.search).get("q");
    if (q) setQuery(q);
  }, []);

  // The full-screen map freezes the flight; closing it (with no job card open) resumes.
  useEffect(() => {
    if (mapExpanded) gameRef.current?.setHold(true);
    else if (!selected) gameRef.current?.setHold(false);
  }, [mapExpanded, selected]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.toLowerCase() === "m") setMapExpanded((open) => !open);
      // With a job card open, Esc closes the card first (handled by the game).
      if (e.key === "Escape" && overlayRef.current.mapExpanded && !overlayRef.current.cardOpen) setMapExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadRegionJobs(controller.signal)
      .then((jobs) => {
        if (controller.signal.aborted) return;
        jobsRef.current = jobs;
        setJobsError(null);
        gameRef.current?.setJobs(jobs);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setJobsError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [jobsAttempt]);

  useEffect(() => {
    queryRef.current = query;
    const timer = window.setTimeout(() => gameRef.current?.setJobFilter(query), 150);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!visitedToast) return;
    const timer = window.setTimeout(() => setVisitedToast(null), 4500);
    return () => window.clearTimeout(timer);
  }, [visitedToast]);

  useEffect(() => {
    if (!showHint) return;
    const dismiss = () => setShowHint(false);
    const timer = window.setTimeout(dismiss, 12_000);
    window.addEventListener("keydown", dismiss, { once: true });
    window.addEventListener("pointerdown", dismiss, { once: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", dismiss);
      window.removeEventListener("pointerdown", dismiss);
    };
  }, [showHint]);

  async function submitFlyTo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const place = flyTo.trim();
    if (!place || flyBusy) return;
    setFlyBusy(true);
    setFlyError(null);
    try {
      const result = await geocodeStartingLocation(place);
      if (!result) {
        setFlyError(`Could not find that place around ${REGION_NAME}.`);
      } else if (!gameRef.current?.startAt(result.coords[1], result.coords[0])) {
        setFlyError(`That is outside the ${REGION_NAME} area.`);
      } else {
        setFlyTo("");
        (document.activeElement as HTMLElement | null)?.blur();
      }
    } finally {
      setFlyBusy(false);
    }
  }

  function toggleGroundStyle() {
    const next: GroundStyle = groundStyle === "map" ? "satellite" : "map";
    setGroundStyle(next);
    gameRef.current?.setGroundStyle(next);
    try {
      window.localStorage.setItem(GROUND_KEY, next);
    } catch {
      // Private mode: the choice just is not remembered.
    }
  }

  const heading = Math.round(hud.headingDeg) % 360;
  const heightRange = Math.max(1, hud.maxAltitudeFt - hud.minAltitudeFt);
  const heightFraction = Math.min(1, Math.max(0, (hud.altitudeFt - hud.minAltitudeFt) / heightRange));
  const atHeightLimit = heightFraction < 0.01 || heightFraction > 0.99;
  const filtering = query.trim().length > 0;
  const target: NearbyPlace | null = status?.target ?? null;
  const blurOnEscape = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") e.currentTarget.blur();
  };

  return (
    <div
      className="fixed inset-0 overflow-hidden bg-sky-200 font-sans text-white select-none"
      // Buttons must not keep keyboard focus, or Space/Enter would press them again instead of flying.
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest("button")) return;
        e.preventDefault();
        if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
      }}
    >
      <div ref={containerRef} className="absolute inset-0" />

      {/* Job filter + fly-to, top-centre */}
      <div className="absolute left-1/2 top-3 z-30 w-[min(94vw,34rem)] -translate-x-1/2 font-sans">
        <div className="flex items-center rounded-full bg-white/95 text-sm text-slate-900 shadow-xl">
          <label className="flex min-w-0 flex-1 items-center gap-2 pl-4">
            <Search className="size-4 shrink-0 text-slate-400" />
            <span className="sr-only">Filter jobs by role or company</span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={blurOnEscape}
              placeholder="Role or company"
              className="w-full min-w-0 bg-transparent py-2.5 outline-none select-text placeholder:text-slate-400"
            />
          </label>
          <form onSubmit={(e) => void submitFlyTo(e)} className="flex min-w-0 flex-1 items-center gap-2 border-l border-slate-200 pl-3 pr-1.5">
            <MapPin className="size-4 shrink-0 text-slate-400" />
            <label className="sr-only" htmlFor="fly-to">
              Fly to a city, company, or address
            </label>
            <input
              id="fly-to"
              value={flyTo}
              onChange={(e) => setFlyTo(e.target.value)}
              onKeyDown={blurOnEscape}
              placeholder="Fly to: a city or address…"
              className="w-full min-w-0 bg-transparent py-2.5 outline-none select-text placeholder:text-slate-400"
            />
            <button
              disabled={flyBusy || !flyTo.trim()}
              className="shrink-0 rounded-full bg-blue-600 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-blue-700 disabled:opacity-40"
            >
              {flyBusy ? "…" : "Go"}
            </button>
          </form>
        </div>
        <p role="status" className="mx-auto mt-1.5 w-fit max-w-full rounded-full bg-slate-950/60 px-3 py-0.5 text-center text-xs font-semibold backdrop-blur-sm">
          {flyError ??
            (jobsError ? (
              <>
                Jobs could not be loaded ({jobsError}).{" "}
                <button type="button" className="underline" onClick={() => setJobsAttempt((n) => n + 1)}>
                  Retry
                </button>
              </>
            ) : !status ? (
              `Loading ${REGION_NAME} jobs…`
            ) : status.totalJobs === 0 ? (
              filtering ? "No jobs match that search." : "No jobs are listed right now."
            ) : (
              `${jobsLabel(status.totalJobs)}${filtering ? " match" : ""} in ${status.totalPlaces.toLocaleString()} places · ${status.collected} visited`
            ))}
        </p>
      </div>

      {/* Flight instruments */}
      <div className="pointer-events-none absolute left-4 top-20 w-48 rounded-2xl border border-white/15 bg-slate-950/55 p-3 shadow-xl backdrop-blur-md xl:top-4">
        <p className="flex items-center gap-1.5 text-sm font-extrabold tracking-tight">
          <span className="flex size-5 items-center justify-center rounded-full bg-amber-400 text-slate-950">
            <MapPin className="size-3" strokeWidth={3} />
          </span>
          JobMap
          <span className="font-medium text-white/60">{REGION_NAME}</span>
        </p>
        <dl className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-2">
          <Readout label="Speed" value={Math.round(hud.speedKts * 1.151).toLocaleString()} unit="mph" />
          <Readout label="Height" value={Math.round(hud.altitudeFt).toLocaleString()} unit="ft" />
          <div className="col-span-2">
            <dt className="flex justify-between text-[10px] font-semibold uppercase tracking-wider text-white/55">
              <span>Speed control</span>
              <span>{Math.round(hud.throttle * 100)}%</span>
            </dt>
            <dd className="pointer-events-auto mt-1 flex items-center gap-2">
              <ThrottleButton direction={-1} game={gameRef} />
              <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/15">
                <span className="block h-full rounded-full bg-amber-400 transition-[width]" style={{ width: `${Math.round(hud.throttle * 100)}%` }} />
              </span>
              <ThrottleButton direction={1} game={gameRef} />
            </dd>
          </div>
          <div className="col-span-2">
            <dt className="flex justify-between text-[10px] font-semibold uppercase tracking-wider text-white/55">
              <span>{atHeightLimit ? (heightFraction > 0.5 ? "Max height" : "Min height") : "Height range"}</span>
              <span>
                {Math.round(hud.minAltitudeFt).toLocaleString()}–{Math.round(hud.maxAltitudeFt).toLocaleString()} ft
              </span>
            </dt>
            <dd className="relative mt-1.5 h-1.5 rounded-full bg-white/15">
              <span
                className={`absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${atHeightLimit ? "bg-rose-400" : "bg-white"}`}
                style={{ left: `${Math.round(heightFraction * 100)}%` }}
              />
            </dd>
          </div>
          <div className="col-span-2 flex items-center justify-between">
            <dt className="text-[10px] font-semibold uppercase tracking-wider text-white/55">Heading</dt>
            <dd className="flex items-center gap-1.5 text-sm font-bold tabular-nums">
              <Navigation className="size-3.5 text-amber-300" style={{ transform: `rotate(${heading - 45}deg)` }} aria-hidden />
              {CARDINALS[Math.round(heading / 45) % 8]} {String(heading).padStart(3, "0")}°
            </dd>
          </div>
        </dl>
      </div>

      {/* Minimap, top-right: follows the plane; click to open the map of all jobs */}
      {hud.lat !== 0 && (
        <JobMiniMap
          places={places}
          visited={visited}
          targetId={target?.id ?? null}
          plane={{ lat: hud.lat, lon: hud.lon, headingDeg: hud.headingDeg }}
          expanded={mapExpanded}
          onExpandedChange={setMapExpanded}
          onSelectPlace={(id) => gameRef.current?.selectPlace(id)}
        />
      )}

      {/* Ground style + controls help, under the minimap */}
      <div className="absolute right-4 top-[13.5rem] z-10 flex flex-col items-end gap-2 md:top-[16.5rem] xl:top-[12.5rem]">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={toggleGroundStyle}
            title="Switch the ground between street map and satellite photos"
            className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-slate-950/60 px-2.5 py-1.5 text-[11px] font-bold backdrop-blur-md hover:bg-slate-950/85"
          >
            <Layers className="size-3.5" /> {groundStyle === "map" ? "Satellite" : "Street map"}
          </button>
          <Link
            href="/"
            className="flex items-center gap-1.5 rounded-xl border border-white/15 bg-slate-950/60 px-2.5 py-1.5 text-[11px] font-bold backdrop-blur-md hover:bg-slate-950/85"
          >
            <MapIcon className="size-3.5" /> Jobs map
          </Link>
          <button
            type="button"
            onClick={() => setShowControls((open) => !open)}
            aria-expanded={showControls}
            className="hidden items-center gap-1.5 rounded-xl border border-white/15 bg-slate-950/60 px-2.5 py-1.5 text-[11px] font-bold backdrop-blur-md hover:bg-slate-950/85 md:flex"
          >
            <Keyboard className="size-3.5" /> Keys
          </button>
        </div>
        {showControls && (
          <ul className="pointer-events-none hidden w-48 flex-col gap-1.5 rounded-2xl border border-white/15 bg-slate-950/70 p-3 text-[11px] font-medium shadow-xl backdrop-blur-md md:flex">
            {CONTROLS.map(([keys, action]) => (
              <li key={action} className="flex items-center justify-between gap-2">
                <span className="text-white/75">{action === "Camera" ? `Camera · ${hud.cameraMode}` : action}</span>
                <span className="flex gap-1">
                  {keys.map((key) => (
                    <kbd key={key} className="min-w-5 rounded-md border border-white/25 bg-white/10 px-1.5 py-0.5 text-center font-sans text-[10px] font-bold">
                      {key}
                    </kbd>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Guidance to the last opened workplace */}
      {target && !selected && (
        <button
          type="button"
          onClick={() => gameRef.current?.selectPlace(target.id)}
          className="absolute left-1/2 top-[5.25rem] z-10 flex max-w-[90vw] -translate-x-1/2 items-center gap-2 rounded-full bg-cyan-500/90 px-3 py-1 font-sans text-xs font-bold text-slate-950 shadow-lg"
        >
          <BearingArrow bearing={target.bearing} />
          <span className="truncate">{target.name}</span>
          <span className="shrink-0 tabular-nums">{distanceLabel(target.distance)}</span>
        </button>
      )}

      {hud.warning && (
        <p className="pointer-events-none absolute left-1/2 top-28 -translate-x-1/2 rounded-lg bg-amber-500/90 px-3 py-1 text-sm font-bold text-black">
          {hud.warning}
        </p>
      )}

      {hud.crashed && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <p className="rounded-2xl border border-white/15 bg-slate-950/60 px-6 py-3 text-xl font-bold backdrop-blur-md">
            Bumped! Back in the air in a moment…
          </p>
        </div>
      )}

      {hud.holding && !selected && (
        <button
          type="button"
          onClick={() => gameRef.current?.setHold(false)}
          className="absolute left-1/2 top-1/3 flex -translate-x-1/2 items-center gap-2 rounded-2xl bg-black/55 px-5 py-2.5 text-lg font-bold"
        >
          <Play className="size-5" /> Holding — Space to resume
        </button>
      )}

      {showHint && !selected && !error && (
        <p className="pointer-events-none absolute left-1/2 top-36 w-[min(90vw,26rem)] -translate-x-1/2 rounded-2xl bg-slate-950/75 px-4 py-3 text-center font-sans text-sm leading-5 shadow-xl">
          Steer with the arrow keys toward the <span className="font-bold text-blue-300">blue beams</span> — each one is a
          building that is hiring. Click a pin to open its jobs, or click the corner map to see them all.
        </p>
      )}

      {visitedToast && !selected && (
        <button
          type="button"
          onClick={() => gameRef.current?.selectPlace(visitedToast.id)}
          className="animate-enter absolute left-1/2 top-32 z-10 flex max-w-[90vw] -translate-x-1/2 items-center gap-2 rounded-full bg-amber-400 px-4 py-2 font-sans text-xs font-bold text-slate-950 shadow-xl"
        >
          <span className="truncate">✓ Flew over {visitedToast.name}</span>
          <span className="shrink-0 underline">View {jobsLabel(visitedToast.jobs)}</span>
        </button>
      )}

      {error && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-slate-900/80 p-6 text-center text-sm">
          Could not start the flight: {error}
        </div>
      )}

      {/* Closest hiring buildings (desktop) */}
      {status && status.totalPlaces > 0 && (
        <div className="absolute bottom-6 left-4 hidden font-sans md:block">
          {status.nearby.length > 0 && (
            <ul className="flex w-64 flex-col gap-1">
              {status.nearby.map((place) => (
                <li key={place.id}>
                  <button
                    type="button"
                    onClick={() => gameRef.current?.selectPlace(place.id)}
                    className="flex w-full items-center gap-2 rounded-lg bg-slate-950/60 px-2 py-1 text-left text-[11px] font-semibold backdrop-blur-sm hover:bg-slate-950/85"
                  >
                    <BearingArrow bearing={place.bearing} />
                    <span className="min-w-0 flex-1 truncate">{place.name}</span>
                    <span className={`shrink-0 tabular-nums ${place.collected ? "text-amber-300" : "text-blue-300"}`}>
                      {place.jobs} · {distanceLabel(place.distance)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Touch controls (mobile) */}
      <div className="absolute bottom-6 left-4 grid grid-cols-3 gap-2 md:hidden">
        <span />
        <HoldButton label="↑" axis="pitch" value={1} game={gameRef} />
        <span />
        <HoldButton label="←" axis="roll" value={-1} game={gameRef} />
        <HoldButton label="↓" axis="pitch" value={-1} game={gameRef} />
        <HoldButton label="→" axis="roll" value={1} game={gameRef} />
      </div>
      <div className="absolute bottom-6 right-4 grid grid-cols-2 gap-2 md:hidden">
        <button
          type="button"
          onClick={() => gameRef.current?.selectNearestPlace()}
          className="flex size-14 items-center justify-center rounded-2xl bg-blue-600/80 text-xs font-bold backdrop-blur-sm"
        >
          JOBS
        </button>
        <button
          type="button"
          aria-label={hud.holding ? "Resume flight" : "Hold flight"}
          onClick={() => gameRef.current?.setHold(!hud.holding)}
          className="flex size-14 items-center justify-center rounded-2xl bg-black/35 backdrop-blur-sm"
        >
          {hud.holding ? <Play className="size-5" /> : <Pause className="size-5" />}
        </button>
        <button
          type="button"
          onClick={() => gameRef.current?.cycleCamera()}
          className="col-span-2 flex h-11 items-center justify-center rounded-2xl bg-black/35 text-xs font-bold backdrop-blur-sm"
        >
          CAM
        </button>
      </div>

      {selected && (
        <PlaceCard
          key={selected.place.id}
          place={selected.place}
          jobs={selected.matches}
          onClose={() => gameRef.current?.selectPlace(null)}
          onFlyHere={() => {
            setMapExpanded(false);
            gameRef.current?.approach(selected.place.lngLat[1], selected.place.lngLat[0]);
          }}
          className="absolute inset-x-2 bottom-2 z-40 max-h-[62%] md:inset-x-auto md:bottom-auto md:right-4 md:top-20 md:max-h-[calc(100%-6rem)] md:w-[23rem]"
        />
      )}

      <p className="pointer-events-none absolute bottom-1 left-1/2 w-max max-w-[96vw] -translate-x-1/2 truncate text-[10px] text-white/80 drop-shadow">
        {hud.mapLabel}
        {hud.attribution ? ` · ${hud.attribution}` : ""}
      </p>
    </div>
  );
}
