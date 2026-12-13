"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Map as MapLibreMap, Marker, setWorkerUrl, type GeoJSONSource } from "maplibre-gl";
import type { FeatureCollection, Point } from "geojson";
import { Maximize2, Plane } from "lucide-react";
import type { PlaceSummary } from "@/lib/flight/jobs";
import { REGION_MAP_BOUNDS } from "@/lib/region";

/**
 * The corner minimap: a real street map that follows the plane, with a dot for every
 * hiring place. Clicking it opens the same map full screen, where dots and the list
 * beside it open the jobs — the "see everything at once" view the flight cannot give.
 * Tiles and style come from OpenFreeMap (free, no key).
 */

// The bundler does not follow MapLibre's own worker reference, so point it at the copy in /public
// (kept in sync by the "postinstall" script).
setWorkerUrl("/maplibre-gl-worker.mjs");

const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
const MINI_ZOOM = 12.4;
const LIST_LIMIT = 60;
const COLORS = { place: "#2563eb", area: "#a855f7", visited: "#f59e0b", target: "#06b6d4" };

interface PlaceProps {
  id: string;
  jobs: number;
  state: keyof typeof COLORS;
}

export interface JobMiniMapProps {
  places: PlaceSummary[];
  visited: ReadonlySet<string>;
  targetId: string | null;
  plane: { lat: number; lon: number; headingDeg: number };
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onSelectPlace: (id: string) => void;
}

function toGeoJSON(places: PlaceSummary[], visited: ReadonlySet<string>, targetId: string | null): FeatureCollection<Point, PlaceProps> {
  return {
    type: "FeatureCollection",
    features: places.map((place) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: place.lngLat },
      properties: {
        id: place.id,
        jobs: place.jobs,
        state: place.id === targetId ? "target" : visited.has(place.id) ? "visited" : place.kind === "area" ? "area" : "place",
      },
    })),
  };
}

function planeMarkerEl(): HTMLElement {
  const el = document.createElement("div");
  el.className = "jf-map-plane";
  return el;
}

export default function JobMiniMap({ places, visited, targetId, plane, expanded, onExpandedChange, onSelectPlace }: JobMiniMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markerRef = useRef<Marker | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [inView, setInView] = useState<PlaceSummary[]>([]);
  const [inViewJobs, setInViewJobs] = useState(0);

  const placesRef = useRef(places);
  const expandedRef = useRef(expanded);
  const planeRef = useRef(plane);
  const onSelectRef = useRef(onSelectPlace);
  placesRef.current = places;
  expandedRef.current = expanded;
  planeRef.current = plane;
  onSelectRef.current = onSelectPlace;

  const refreshList = () => {
    const map = mapRef.current;
    if (!map || !expandedRef.current) return;
    const bounds = map.getBounds();
    const visible = placesRef.current.filter((place) => bounds.contains(place.lngLat));
    setInViewJobs(visible.reduce((sum, place) => sum + place.jobs, 0));
    setInView(visible.sort((a, b) => b.jobs - a.jobs || a.name.localeCompare(b.name)).slice(0, LIST_LIMIT));
  };
  const refreshListRef = useRef(refreshList);
  refreshListRef.current = refreshList;

  // ---- Map initialisation ----
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container,
        style: STYLE_URL,
        center: [planeRef.current.lon, planeRef.current.lat],
        zoom: MINI_ZOOM,
        maxBounds: REGION_MAP_BOUNDS,
        minZoom: 8,
        attributionControl: { compact: true },
        dragRotate: false,
        pitchWithRotate: false,
      });
    } catch {
      setFailed(true);
      return;
    }
    mapRef.current = map;
    map.touchZoomRotate.disableRotation();

    map.on("load", () => {
      map.addSource("places", {
        type: "geojson",
        data: toGeoJSON([], new Set(), null),
        cluster: true,
        clusterMaxZoom: 11,
        clusterRadius: 44,
        // Cluster bubbles show the number of JOBS, not the number of places.
        clusterProperties: { jobs: ["+", ["get", "jobs"]] },
      });
      map.addLayer({
        id: "clusters",
        type: "circle",
        source: "places",
        filter: ["has", "point_count"],
        paint: {
          "circle-color": COLORS.place,
          "circle-radius": ["step", ["get", "jobs"], 13, 25, 17, 100, 22, 400, 27],
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 2.5,
        },
      });
      map.addLayer({
        id: "cluster-count",
        type: "symbol",
        source: "places",
        filter: ["has", "point_count"],
        layout: { "text-field": ["to-string", ["get", "jobs"]], "text-font": ["Noto Sans Bold"], "text-size": 12, "text-allow-overlap": true },
        paint: { "text-color": "#ffffff" },
      });
      map.addLayer({
        id: "place-dots",
        type: "circle",
        source: "places",
        filter: ["!", ["has", "point_count"]],
        paint: {
          "circle-color": [
            "match",
            ["get", "state"],
            "target",
            COLORS.target,
            "visited",
            COLORS.visited,
            "area",
            COLORS.area,
            COLORS.place,
          ],
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 4, 13, 6, 16, ["step", ["get", "jobs"], 10, 5, 13, 20, 16]],
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 1.5,
        },
      });
      map.addLayer({
        id: "place-count",
        type: "symbol",
        source: "places",
        filter: ["!", ["has", "point_count"]],
        minzoom: 14,
        layout: { "text-field": ["to-string", ["get", "jobs"]], "text-font": ["Noto Sans Bold"], "text-size": 10 },
        paint: { "text-color": "#ffffff" },
      });

      map.on("click", "place-dots", (event) => {
        const id = event.features?.[0]?.properties?.id;
        if (typeof id === "string") onSelectRef.current(id);
      });
      map.on("click", "clusters", (event) => {
        const feature = event.features?.[0];
        const clusterId = feature?.properties?.cluster_id;
        const source = map.getSource("places") as GeoJSONSource | undefined;
        if (!feature || clusterId == null || !source) return;
        void source.getClusterExpansionZoom(clusterId).then((zoom) => {
          map.easeTo({ center: (feature.geometry as Point).coordinates as [number, number], zoom: zoom + 0.4, duration: 500 });
        });
      });
      for (const layer of ["place-dots", "clusters"]) {
        map.on("mouseenter", layer, () => (map.getCanvas().style.cursor = "pointer"));
        map.on("mouseleave", layer, () => (map.getCanvas().style.cursor = ""));
      }
      map.on("moveend", () => refreshListRef.current());

      markerRef.current = new Marker({ element: planeMarkerEl(), rotationAlignment: "map" })
        .setLngLat([planeRef.current.lon, planeRef.current.lat])
        .addTo(map);
      setReady(true);
    });

    return () => {
      markerRef.current = null;
      mapRef.current = null;
      map.remove();
    };
  }, []);

  // ---- Data ----
  useEffect(() => {
    if (!ready) return;
    const source = mapRef.current?.getSource("places") as GeoJSONSource | undefined;
    source?.setData(toGeoJSON(places, visited, targetId));
    refreshListRef.current();
  }, [ready, places, visited, targetId]);

  // ---- Bring the opened place into view on the full-screen map ----
  useEffect(() => {
    const place = targetId ? placesRef.current.find((p) => p.id === targetId) : undefined;
    if (place && ready && expandedRef.current) mapRef.current?.easeTo({ center: place.lngLat, duration: 500 });
  }, [ready, targetId]);

  // ---- Follow the plane (the full-screen map is left where the user dragged it) ----
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    markerRef.current?.setLngLat([plane.lon, plane.lat]).setRotation(plane.headingDeg);
    if (!expanded) map.jumpTo({ center: [plane.lon, plane.lat] });
  }, [ready, expanded, plane.lat, plane.lon, plane.headingDeg]);

  // ---- Collapsed <-> full screen ----
  useLayoutEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.resize();
    const center: [number, number] = [planeRef.current.lon, planeRef.current.lat];
    if (expanded) map.easeTo({ center, zoom: 11.4, duration: 400 });
    else map.jumpTo({ center, zoom: MINI_ZOOM });
  }, [expanded, ready]);

  if (failed) return null;

  return (
    <div
      className={
        expanded
          ? "absolute inset-0 z-[25] bg-slate-200"
          : "jf-minimap jf-round-map absolute bottom-24 left-4 z-10 size-32 overflow-hidden bg-[#efe2c4] md:bottom-6 md:left-5 md:size-44"
      }
    >
      {/* MapLibre makes its container position:relative, so the sizing lives on a wrapper. */}
      <div className={`absolute inset-0 ${expanded ? "" : "pointer-events-none"}`}>
        <div ref={containerRef} className="size-full" />
      </div>

      {!expanded && (
        <button
          type="button"
          onClick={() => onExpandedChange(true)}
          aria-label="Open the map of all jobs"
          title="Open the map of all jobs (M)"
          className="group absolute inset-0 flex items-end justify-center pb-2"
        >
          <span className="flex items-center gap-1 rounded-full bg-[#1c2440]/85 px-2 py-0.5 text-[11px] font-bold text-[#fff8ea] transition group-hover:bg-[#ff6b3d]">
            <Maximize2 className="size-3" /> Map <kbd className="rounded bg-white/20 px-1 text-[9px]">M</kbd>
          </span>
        </button>
      )}

      {expanded && (
        <>
          <aside className="absolute bottom-4 left-4 top-20 hidden w-80 flex-col rounded-3xl border border-white/60 bg-white p-3 text-slate-900 shadow-2xl md:flex">
            <p className="px-1 pb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500">
              {inViewJobs.toLocaleString()} job{inViewJobs === 1 ? "" : "s"} in this area
            </p>
            <ul className="job-scrollbar -mr-1 flex flex-1 flex-col gap-1.5 overflow-y-auto pr-1">
              {inView.map((place) => (
                <li key={place.id}>
                  <button
                    type="button"
                    onClick={() => onSelectPlace(place.id)}
                    className={`flex w-full items-center gap-2 rounded-2xl border p-2.5 text-left transition hover:border-blue-400 hover:bg-blue-50 ${
                      place.id === targetId ? "border-cyan-500 bg-cyan-50" : "border-slate-200"
                    }`}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-semibold">{place.name}</span>
                      <span className="block truncate text-[11px] text-slate-500">{place.subtitle}</span>
                    </span>
                    <span
                      className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
                      style={{ background: visited.has(place.id) ? COLORS.visited : place.kind === "area" ? COLORS.area : COLORS.place }}
                    >
                      {place.jobs}
                    </span>
                  </button>
                </li>
              ))}
              {inView.length === 0 && <li className="px-1 py-6 text-center text-xs text-slate-500">No jobs in this part of the map. Zoom out or drag the map.</li>}
            </ul>
          </aside>
          <button
            type="button"
            onClick={() => onExpandedChange(false)}
            className="absolute bottom-8 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full bg-slate-950 px-5 py-2.5 text-sm font-bold text-white shadow-2xl transition hover:bg-blue-600"
          >
            <Plane className="size-4" /> Back to the city
          </button>
        </>
      )}
    </div>
  );
}
