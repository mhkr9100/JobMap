"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  Bike,
  Car,
  ChevronDown,
  Footprints,
  Keyboard,
  Layers,
  Map as MapIcon,
  MapPin,
  Minus,
  Moon,
  Navigation,
  Pause,
  Plane,
  Play,
  Plus,
  Search,
  Sun,
  Sunset,
  X,
} from "lucide-react";
import PlaceCard from "@/components/jobs/PlaceCard";
import JobMiniMap from "@/components/flight/JobMiniMap";
import type { Atmosphere, ControlAxes, FlightGame as Game, HudState, TravelMode } from "@/lib/flight/engine";
import type { JobEvent, JobPlace, JobStatus, NearbyPlace, PlaceSummary } from "@/lib/flight/jobs";
import { GROUND_STYLES, type GroundStyle } from "@/lib/flight/world";
import { REGION_NAME } from "@/lib/region";
import { loadRegionJobs } from "@/lib/regionJobs";
import { geocodeStartingLocation } from "@/lib/geocoder";
import type { Job } from "@/types";

const VISITED_KEY = "jobmap-flight-visited-v1";
const GROUND_KEY = "jobmap-flight-ground-v2";
const ATMOSPHERE_KEY = "jobmap-flight-light-v1";
const ATMOSPHERES: Atmosphere[] = ["golden", "dusk", "night", "day"];
const ATMOSPHERE_LABEL: Record<Atmosphere, string> = { day: "Day", golden: "Golden hour", dusk: "Dusk", night: "Night" };
const GROUND_LABEL: Record<GroundStyle, string> = { illustrated: "Illustrated map", satellite: "Satellite", map: "Street map" };
const TRAVEL_MODES: { mode: TravelMode; label: string; Icon: typeof Plane; key: string }[] = [
  { mode: "fly", label: "Fly", Icon: Plane, key: "1" },
  { mode: "drive", label: "Drive", Icon: Car, key: "2" },
  { mode: "bike", label: "Bike", Icon: Bike, key: "3" },
  { mode: "walk", label: "Walk", Icon: Footprints, key: "4" },
];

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
  travelMode: "fly",
  atmosphere: "golden",
  mapLabel: "Loading map…",
  attribution: "",
  lat: 0,
  lon: 0,
  warning: null,
};

const CONTROLS: [string[], string][] = [
  [["↑", "↓"], "Nose up / down"],
  [["←", "→"], "Bank"],
  [["W", "S"], "Faster / slower"],
  [["A", "D"], "Rudder"],
  [["E"], "Nearest jobs"],
  [["Space"], "Hold"],
  [["C"], "Camera"],
  [["M"], "Map of all jobs"],
  [["1", "2", "3", "4"], "Fly / drive / bike / walk"],
  [["T"], "Light"],
  [["R"], "Reset"],
];
const GROUND_CONTROLS: [string[], string][] = [
  [["W", "S"], "Go / brake, reverse"],
  [["A", "D"], "Turn"],
  [["E"], "Nearest jobs"],
  [["Space"], "Pause"],
  [["M"], "Map of all jobs"],
  [["1", "2", "3", "4"], "Fly / drive / bike / walk"],
  [["T"], "Light"],
  [["R"], "Back on the street"],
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
    const stored = window.localStorage.getItem(GROUND_KEY);
    return GROUND_STYLES.find((style) => style === stored) ?? "illustrated";
  } catch {
    return "illustrated";
  }
}

function readAtmosphere(): Atmosphere {
  try {
    const stored = window.localStorage.getItem(ATMOSPHERE_KEY);
    return ATMOSPHERES.find((a) => a === stored) ?? "golden";
  } catch {
    return "golden";
  }
}

function store(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private mode: the choice just is not remembered.
  }
}

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="min-w-5 rounded-md border border-[#fff8ea]/30 bg-[#1c2440]/70 px-1.5 py-0.5 text-center font-sans text-[10px] font-bold text-[#fff8ea]">
      {children}
    </kbd>
  );
}

function RoundButton({ title, onClick, active = false, children }: { title: string; onClick: () => void; active?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
      className={`jf-panel flex size-11 items-center justify-center rounded-full transition hover:bg-[#ff6b3d] ${active ? "bg-[#ff6b3d]" : ""}`}
    >
      {children}
    </button>
  );
}

/** Big italic number with a segmented bar under it. */
function Gauge({ label, value, unit, fraction }: { label: string; value: number; unit: string; fraction: number }) {
  const lit = Math.round(Math.min(1, Math.max(0, fraction)) * 10);
  return (
    <div className="text-[#fff8ea] drop-shadow-[0_2px_4px_rgb(10_12_30/60%)]">
      <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-[#fff8ea]/80">{label}</p>
      <p className="jf-display flex items-baseline gap-1 text-5xl font-extrabold italic leading-none tabular-nums">
        {value.toLocaleString()} <span className="text-sm font-bold not-italic">{unit}</span>
      </p>
      <div className="mt-1.5 flex gap-0.5">
        {Array.from({ length: 10 }, (_, i) => (
          <span key={i} className={`h-1 w-2.5 rounded-full ${i < lit ? "bg-[#ff9b5c]" : "bg-[#fff8ea]/30"}`} />
        ))}
      </div>
    </div>
  );
}

const TAPE_LABELS: [number, string][] = [
  [0, "N"],
  [45, "NE"],
  [90, "E"],
  [135, "SE"],
  [180, "S"],
  [225, "SW"],
  [270, "W"],
  [315, "NW"],
];

/** A compass strip: ±60° around the heading, ticks every 5°, the heading under the marker. */
function Compass({ heading }: { heading: number }) {
  const span = 60;
  const ticks: { deg: number; offset: number }[] = [];
  const start = Math.ceil((heading - span) / 5) * 5;
  for (let d = start; d <= heading + span; d += 5) ticks.push({ deg: ((d % 360) + 360) % 360, offset: (d - heading) / span });
  return (
    <div className="pointer-events-none relative h-11 w-[min(70vw,22rem)] select-none drop-shadow-[0_1px_2px_rgb(10_12_30/70%)]" aria-hidden>
      {ticks.map(({ deg, offset }) => {
        const label = TAPE_LABELS.find(([d]) => d === deg)?.[1];
        return (
          <span key={`${deg}-${offset.toFixed(2)}`} className="absolute top-0 flex -translate-x-1/2 flex-col items-center" style={{ left: `${50 + offset * 50}%`, opacity: 1 - Math.abs(offset) * 0.7 }}>
            <span className="h-3 text-[10px] font-bold leading-none text-[#fff8ea]">{label ?? ""}</span>
            <span className={`mt-0.5 w-px bg-[#fff8ea] ${label ? "h-3" : deg % 15 === 0 ? "h-2" : "h-1"}`} />
          </span>
        );
      })}
      <span className="absolute left-1/2 top-[1.6rem] -translate-x-1/2 border-x-[5px] border-b-[6px] border-x-transparent border-b-[#ff9b5c]" />
      <span className="jf-display absolute left-1/2 top-[2.05rem] -translate-x-1/2 text-sm font-extrabold italic leading-none tabular-nums text-[#fff8ea]">
        {Math.round(heading) % 360}°
      </span>
    </div>
  );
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
      className="jf-panel flex size-7 shrink-0 items-center justify-center rounded-lg transition hover:bg-[#ff6b3d] active:bg-[#ff6b3d]"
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
  const [groundStyle, setGroundStyle] = useState<GroundStyle>("illustrated");
  const [atmosphere, setAtmosphere] = useState<Atmosphere>("golden");
  const [placeOpen, setPlaceOpen] = useState(false);
  const [showControls, setShowControls] = useState(false);
  const cycleAtmosphereRef = useRef<() => void>(() => {});
  const cycleGroundRef = useRef<() => void>(() => {});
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
          atmosphere: readAtmosphere(),
        });
        gameRef.current = game;
        if (jobsRef.current) game.setJobs(jobsRef.current);
        game.setJobFilter(queryRef.current);
        const started = game;
        return game.start().then(() => {
          // Arriving from the jobs map ("3D city" / "Fly here"): take off next to that spot.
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
    setAtmosphere(readAtmosphere());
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
      const key = e.key.toLowerCase();
      if (key === "m") setMapExpanded((open) => !open);
      if (key === "1") gameRef.current?.setTravelMode("fly");
      if (key === "2") gameRef.current?.setTravelMode("drive");
      if (key === "3") gameRef.current?.setTravelMode("bike");
      if (key === "4") gameRef.current?.setTravelMode("walk");
      if (key === "t") cycleAtmosphereRef.current();
      if (key === "g") cycleGroundRef.current();
      if (key === "?") setShowControls((open) => !open);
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

  function cycleGroundStyle() {
    const next = GROUND_STYLES[(GROUND_STYLES.indexOf(groundStyle) + 1) % GROUND_STYLES.length];
    setGroundStyle(next);
    gameRef.current?.setGroundStyle(next);
    store(GROUND_KEY, next);
  }

  function cycleAtmosphere() {
    const next = ATMOSPHERES[(ATMOSPHERES.indexOf(atmosphere) + 1) % ATMOSPHERES.length];
    setAtmosphere(next);
    gameRef.current?.setAtmosphere(next);
    store(ATMOSPHERE_KEY, next);
  }
  cycleAtmosphereRef.current = cycleAtmosphere;
  cycleGroundRef.current = cycleGroundStyle;

  const heading = Math.round(hud.headingDeg) % 360;
  const filtering = query.trim().length > 0;
  const target: NearbyPlace | null = status?.target ?? null;
  const flying = hud.travelMode === "fly";
  const speedMph = Math.round(hud.speedKts * 1.151);
  const maxSpeedMph = flying ? 350 : hud.travelMode === "drive" ? 72 : hud.travelMode === "bike" ? 22 : 13;
  const blurOnEscape = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") e.currentTarget.blur();
  };
  const statusLine =
    flyError ??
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
      `${jobsLabel(status.totalJobs)}${filtering ? " match" : ""} · ${status.totalPlaces.toLocaleString()} places · ${status.collected} visited`
    ));

  return (
    <div
      className="fixed inset-0 overflow-hidden bg-[#294461] font-sans text-[#fff8ea] select-none"
      // Buttons must not keep keyboard focus, or Space/Enter would press them again instead of flying.
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest("button")) return;
        e.preventDefault();
        if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
      }}
    >
      <div ref={containerRef} className="absolute inset-0" />
      <div className="jf-vignette" />
      <div className="jf-grain" />

      {/* Place chip, top-left: where you are; opens the "go to" search */}
      <div className="absolute left-3 top-3 z-30 md:left-5 md:top-5">
        <button
          type="button"
          onClick={() => setPlaceOpen((open) => !open)}
          aria-expanded={placeOpen}
          className="jf-panel flex items-center gap-3 rounded-2xl py-2 pl-2.5 pr-3 text-left"
        >
          <span className="flex size-9 items-center justify-center rounded-full bg-[#ff6b3d] text-[#fff8ea] shadow-inner">
            <MapPin className="size-5" strokeWidth={2.5} />
          </span>
          <span>
            <span className="jf-display block text-2xl font-extrabold italic uppercase leading-none tracking-wide">{REGION_NAME}</span>
            <span className="mt-0.5 block font-mono text-[10px] tracking-wider text-[#fff8ea]/70">
              {hud.lat ? `${Math.abs(hud.lat).toFixed(4)}° ${hud.lat >= 0 ? "N" : "S"} · ${Math.abs(hud.lon).toFixed(4)}° ${hud.lon >= 0 ? "E" : "W"}` : "Locating…"}
            </span>
          </span>
          <ChevronDown className={`size-4 text-[#fff8ea]/70 transition ${placeOpen ? "rotate-180" : ""}`} />
        </button>
        {placeOpen && (
          <form onSubmit={(e) => void submitFlyTo(e)} className="jf-panel mt-2 flex w-[min(86vw,20rem)] items-center gap-2 rounded-2xl p-1.5 pl-3">
            <label className="sr-only" htmlFor="fly-to">
              Go to a place, company, or address
            </label>
            <Navigation className="size-4 shrink-0 text-[#ff6b3d]" />
            <input
              id="fly-to"
              autoFocus
              value={flyTo}
              onChange={(e) => setFlyTo(e.target.value)}
              onKeyDown={blurOnEscape}
              placeholder="Go to: a neighborhood or address…"
              className="w-full min-w-0 bg-transparent py-1.5 text-sm outline-none select-text placeholder:text-[#fff8ea]/45"
            />
            <button
              disabled={flyBusy || !flyTo.trim()}
              className="shrink-0 rounded-xl bg-[#ff6b3d] px-3 py-1.5 text-xs font-extrabold text-white transition hover:bg-[#ff825c] disabled:opacity-40"
            >
              {flyBusy ? "…" : "Go"}
            </button>
          </form>
        )}
      </div>

      {/* Compass tape + job search, top-centre */}
      <div className="absolute left-1/2 top-3 z-20 flex w-[min(92vw,30rem)] -translate-x-1/2 flex-col items-center gap-2 md:top-4">
        <Compass heading={hud.headingDeg} />
        <label className="jf-panel flex w-full items-center gap-2 rounded-full py-0.5 pl-4 pr-1.5">
          <Search className="size-4 shrink-0 text-[#fff8ea]/60" />
          <span className="sr-only">Filter jobs by role or company</span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={blurOnEscape}
            placeholder="Find a role or company…"
            className="w-full min-w-0 bg-transparent py-2 text-sm outline-none select-text placeholder:text-[#fff8ea]/45"
          />
          {query && (
            <button type="button" aria-label="Clear search" onClick={() => setQuery("")} className="rounded-full p-1.5 text-[#fff8ea]/70 hover:bg-white/10">
              <X className="size-3.5" />
            </button>
          )}
        </label>
        <p role="status" className="w-fit max-w-full rounded-full bg-[#1c2440]/60 px-3 py-0.5 text-center text-[11px] font-semibold backdrop-blur-sm">
          {statusLine}
        </p>
        {target && !selected && (
          <button
            type="button"
            onClick={() => gameRef.current?.selectPlace(target.id)}
            className="flex max-w-full items-center gap-2 rounded-full bg-[#ff6b3d] px-3 py-1 text-xs font-bold text-white shadow-lg"
          >
            <BearingArrow bearing={target.bearing} />
            <span className="truncate">{target.name}</span>
            <span className="shrink-0 tabular-nums">{distanceLabel(target.distance)}</span>
          </button>
        )}
      </div>

      {/* Round buttons, top-right */}
      <div className="absolute right-3 top-3 z-20 flex gap-2 md:right-5 md:top-5">
        <RoundButton title={`Light: ${ATMOSPHERE_LABEL[atmosphere]} (T)`} onClick={cycleAtmosphere}>
          {atmosphere === "night" ? <Moon className="size-4.5" /> : atmosphere === "dusk" ? <Sunset className="size-4.5" /> : <Sun className="size-4.5" />}
        </RoundButton>
        <RoundButton title={`Ground: ${GROUND_LABEL[groundStyle]} (G)`} onClick={cycleGroundStyle}>
          <Layers className="size-4.5" />
        </RoundButton>
        <RoundButton title="Controls (?)" onClick={() => setShowControls((open) => !open)} active={showControls}>
          <Keyboard className="size-4.5" />
        </RoundButton>
        <Link
          href="/"
          title="Jobs map"
          className="jf-panel flex size-11 items-center justify-center rounded-full transition hover:bg-[#ff6b3d]"
        >
          <MapIcon className="size-4.5" />
        </Link>
      </div>
      {showControls && (
        <ul className="jf-panel pointer-events-none absolute right-3 top-16 z-20 flex w-56 flex-col gap-1.5 rounded-2xl p-3 text-[11px] font-medium md:right-5 md:top-20">
          {(flying ? CONTROLS : GROUND_CONTROLS).map(([keys, action]) => (
            <li key={action} className="flex items-center justify-between gap-2">
              <span className="text-[#fff8ea]/75">{action === "Camera" ? `Camera · ${hud.cameraMode}` : action}</span>
              <span className="flex gap-1">
                {keys.map((key) => (
                  <Kbd key={key}>{key}</Kbd>
                ))}
              </span>
            </li>
          ))}
        </ul>
      )}

      {hud.warning && (
        <p className="pointer-events-none absolute left-1/2 top-44 -translate-x-1/2 rounded-lg bg-amber-500/90 px-3 py-1 text-sm font-bold text-black">
          {hud.warning}
        </p>
      )}

      {hud.crashed && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <p className="jf-panel jf-display rounded-2xl px-6 py-3 text-2xl font-bold italic">Bumped! Back in the air in a moment…</p>
        </div>
      )}

      {hud.holding && !selected && (
        <button
          type="button"
          onClick={() => gameRef.current?.setHold(false)}
          className="jf-panel absolute left-1/2 top-1/3 flex -translate-x-1/2 items-center gap-2 rounded-2xl px-5 py-2.5 text-lg font-bold"
        >
          <Play className="size-5" /> Paused · Space to go on
        </button>
      )}

      {showHint && !selected && !error && (
        <p className="jf-panel pointer-events-none absolute left-1/2 top-48 w-[min(90vw,27rem)] -translate-x-1/2 rounded-2xl px-4 py-3 text-center text-sm leading-5">
          Every <span className="font-bold text-[#ffb38a]">glowing beam</span> is a building that is hiring. Get close and its sign opens
          into the real job postings; click one to apply. Switch to <b>Drive</b> or <b>Walk</b> to explore the streets.
        </p>
      )}

      {visitedToast && !selected && (
        <button
          type="button"
          onClick={() => gameRef.current?.selectPlace(visitedToast.id)}
          className="animate-enter absolute left-1/2 top-40 z-10 flex max-w-[90vw] -translate-x-1/2 items-center gap-2 rounded-full bg-[#ffcf5c] px-4 py-2 text-xs font-bold text-[#1c2440] shadow-xl"
        >
          <span className="truncate">✓ Passed {visitedToast.name}</span>
          <span className="shrink-0 underline">View {jobsLabel(visitedToast.jobs)}</span>
        </button>
      )}

      {error && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-slate-900/80 p-6 text-center text-sm">
          Could not start the 3D view: {error}
        </div>
      )}

      {/* Round corner map, bottom-left: follows you; click (or M) for the map of all jobs */}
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

      {/* Hiring nearby (desktop), above the corner map */}
      {status && status.nearby.length > 0 && (
        <div className="absolute bottom-56 left-5 hidden md:block">
          <p className="jf-display mb-1 text-xs font-bold uppercase italic tracking-wider text-[#fff8ea]/80 drop-shadow">Hiring nearby</p>
          <ul className="flex w-60 flex-col gap-1">
            {status.nearby.map((place) => (
              <li key={place.id}>
                <button
                  type="button"
                  onClick={() => gameRef.current?.selectPlace(place.id)}
                  className="jf-panel flex w-full items-center gap-2 rounded-xl px-2.5 py-1 text-left text-[11px] font-semibold hover:bg-[#ff6b3d]"
                >
                  <BearingArrow bearing={place.bearing} />
                  <span className="min-w-0 flex-1 truncate">{place.name}</span>
                  <span className={`shrink-0 tabular-nums ${place.collected ? "text-[#ffcf5c]" : "text-[#9fd2ef]"}`}>
                    {place.jobs} · {distanceLabel(place.distance)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Travel mode switcher + key hints, bottom-centre */}
      <div className="absolute bottom-4 left-1/2 z-20 hidden -translate-x-1/2 flex-col items-center gap-2 md:flex">
        <div className="jf-panel flex gap-1 rounded-2xl p-1.5">
          {TRAVEL_MODES.map(({ mode, label, Icon, key }) => (
            <button
              key={mode}
              type="button"
              title={`${label} (${key})`}
              onClick={() => gameRef.current?.setTravelMode(mode)}
              aria-pressed={hud.travelMode === mode}
              className={`flex w-20 flex-col items-center gap-0.5 rounded-xl py-2 transition ${
                hud.travelMode === mode ? "bg-[#fff8ea] text-[#ff6b3d] shadow-[inset_0_-3px_0_#ff6b3d]" : "text-[#fff8ea] hover:bg-white/10"
              }`}
            >
              <Icon className="size-5" />
              <span className="jf-display text-sm font-extrabold uppercase italic tracking-wide">{label}</span>
            </button>
          ))}
        </div>
        <div className="flex items-center gap-3 text-[11px] font-semibold text-[#fff8ea]/90 drop-shadow">
          {flying ? (
            <>
              <span className="flex items-center gap-1">
                <Kbd>←↑↓→</Kbd> Steer
              </span>
              <span className="flex items-center gap-1">
                <Kbd>W</Kbd>
                <Kbd>S</Kbd> Speed
              </span>
            </>
          ) : (
            <span className="flex items-center gap-1">
              <Kbd>WASD</Kbd> Move
            </span>
          )}
          <span className="flex items-center gap-1">
            <Kbd>E</Kbd> Nearest jobs
          </span>
          <span className="flex items-center gap-1">
            <Kbd>1–4</Kbd> Mode
          </span>
        </div>
      </div>

      {/* Speed + altitude, bottom-right */}
      <div className="pointer-events-none absolute bottom-24 right-4 flex items-end gap-5 md:bottom-6 md:right-6">
        <Gauge label="Speed" value={speedMph} unit="mph" fraction={speedMph / maxSpeedMph} />
        {flying && (
          <Gauge
            label="Altitude"
            value={Math.round(hud.altitudeFt)}
            unit="ft"
            fraction={(hud.altitudeFt - hud.minAltitudeFt) / Math.max(1, hud.maxAltitudeFt - hud.minAltitudeFt)}
          />
        )}
        {flying && (
          <div className="pointer-events-auto flex flex-col gap-1 pb-1">
            <ThrottleButton direction={1} game={gameRef} />
            <ThrottleButton direction={-1} game={gameRef} />
          </div>
        )}
      </div>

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

      <p className="pointer-events-none absolute bottom-0.5 right-2 w-max max-w-[70vw] truncate text-[9px] text-[#fff8ea]/70 drop-shadow">
        {hud.mapLabel}
        {hud.attribution ? ` · ${hud.attribution}` : ""}
      </p>
    </div>
  );
}
