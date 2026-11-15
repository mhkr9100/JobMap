"use client";

import { useEffect, useRef, useState } from "react";
import {
  Map as MapLibreMap,
  NavigationControl,
  setWorkerUrl,
  type ExpressionSpecification,
  type GeoJSONSource,
  type MapLayerMouseEvent,
} from "maplibre-gl";
import type { FeatureCollection, Point } from "geojson";

/**
 * The jobs map: one dot per hiring workplace (sized by how many jobs it has),
 * bubbles with job totals when zoomed out, company names when zoomed in.
 * Base map: OpenFreeMap "positron" — free, keyless, and quiet enough that the
 * job dots are the clearest thing on screen.
 */

// The bundler does not follow MapLibre's own worker reference, so it is served from /public
// (copied there by the "postinstall" script).
setWorkerUrl("/maplibre-gl-worker.mjs");

const STYLE_URL = "https://tiles.openfreemap.org/styles/positron";
const ST_LOUIS: [number, number] = [-90.29, 38.64];
const REGION: [[number, number], [number, number]] = [
  [-91.6, 37.6],
  [-88.8, 39.65],
];

export const PIN_COLORS = {
  place: "#2563eb",
  area: "#9333ea",
  saved: "#f59e0b",
  applied: "#10b981",
} as const;

export interface MapPlace {
  id: string;
  name: string;
  lngLat: [number, number];
  jobs: number;
  state: keyof typeof PIN_COLORS;
}

export interface MapTarget {
  center: [number, number];
  zoom: number;
  /** Changes on every request so the same target can be flown to twice. */
  nonce: number;
}

export type Bounds = [west: number, south: number, east: number, north: number];

interface ExploreMapProps {
  places: MapPlace[];
  selectedId: string | null;
  hoveredId: string | null;
  target: MapTarget | null;
  onSelect: (id: string) => void;
  onBoundsChange: (bounds: Bounds) => void;
}

function toGeoJSON(places: MapPlace[]): FeatureCollection<Point, Omit<MapPlace, "lngLat">> {
  return {
    type: "FeatureCollection",
    features: places.map(({ lngLat, ...props }) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: lngLat },
      properties: props,
    })),
  };
}

const PLACE_COLOR: ExpressionSpecification = [
  "match",
  ["get", "state"],
  "applied",
  PIN_COLORS.applied,
  "saved",
  PIN_COLORS.saved,
  "area",
  PIN_COLORS.area,
  PIN_COLORS.place,
];
/** Dot size by zoom and job count; `extra` widens it for the highlight rings (zoom must stay the top-level input). */
function placeRadius(extra = 0): ExpressionSpecification {
  return [
    "interpolate",
    ["linear"],
    ["zoom"],
    10,
    ["step", ["get", "jobs"], 5 + extra, 3, 7 + extra, 10, 9 + extra],
    14,
    ["step", ["get", "jobs"], 9 + extra, 3, 12 + extra, 10, 15 + extra, 30, 18 + extra],
  ];
}

export default function ExploreMap({ places, selectedId, hoveredId, target, onSelect, onBoundsChange }: ExploreMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const onSelectRef = useRef(onSelect);
  const onBoundsRef = useRef(onBoundsChange);
  onSelectRef.current = onSelect;
  onBoundsRef.current = onBoundsChange;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container,
        style: STYLE_URL,
        center: ST_LOUIS,
        zoom: 10.2,
        minZoom: 8,
        maxZoom: 18,
        maxBounds: REGION,
        dragRotate: false,
        pitchWithRotate: false,
        attributionControl: { compact: true },
      });
    } catch {
      setFailed(true);
      return;
    }
    mapRef.current = map;
    map.touchZoomRotate.disableRotation();
    map.addControl(new NavigationControl({ showCompass: false }), "bottom-right");

    const reportBounds = () => {
      const b = map.getBounds();
      onBoundsRef.current([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
    };

    map.on("load", () => {
      map.addSource("places", {
        type: "geojson",
        data: toGeoJSON([]),
        cluster: true,
        clusterMaxZoom: 12,
        clusterRadius: 46,
        // Bubbles add up JOBS, not places.
        clusterProperties: { jobs: ["+", ["get", "jobs"]] },
      });
      map.addLayer({
        id: "clusters",
        type: "circle",
        source: "places",
        filter: ["has", "point_count"],
        paint: {
          "circle-color": PIN_COLORS.place,
          "circle-opacity": 0.92,
          "circle-radius": ["step", ["get", "jobs"], 15, 20, 19, 75, 24, 250, 30],
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 3,
        },
      });
      map.addLayer({
        id: "cluster-count",
        type: "symbol",
        source: "places",
        filter: ["has", "point_count"],
        layout: {
          "text-field": ["to-string", ["get", "jobs"]],
          "text-font": ["Noto Sans Bold"],
          "text-size": 13,
          "text-allow-overlap": true,
        },
        paint: { "text-color": "#ffffff" },
      });
      // Rings behind the dots: cyan for the open place, slate for the one under the pointer / list hover.
      for (const [id, color] of [
        ["place-hover", "#0f172a"],
        ["place-selected", "#06b6d4"],
      ] as const) {
        map.addLayer({
          id,
          type: "circle",
          source: "places",
          filter: ["==", ["get", "id"], ""],
          paint: {
            "circle-color": color,
            "circle-opacity": 0.25,
            "circle-radius": placeRadius(9),
            "circle-stroke-color": color,
            "circle-stroke-width": 2.5,
          },
        });
      }
      map.addLayer({
        id: "place-dots",
        type: "circle",
        source: "places",
        filter: ["!", ["has", "point_count"]],
        paint: {
          "circle-color": PLACE_COLOR,
          "circle-radius": placeRadius(),
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 2,
        },
      });
      map.addLayer({
        id: "place-count",
        type: "symbol",
        source: "places",
        filter: ["all", ["!", ["has", "point_count"]], [">", ["get", "jobs"], 1]],
        minzoom: 12.5,
        layout: {
          "text-field": ["to-string", ["get", "jobs"]],
          "text-font": ["Noto Sans Bold"],
          "text-size": 11,
          "text-allow-overlap": true,
        },
        paint: { "text-color": "#ffffff" },
      });
      map.addLayer({
        id: "place-name",
        type: "symbol",
        source: "places",
        filter: ["!", ["has", "point_count"]],
        minzoom: 13.5,
        layout: {
          "text-field": ["get", "name"],
          "text-font": ["Noto Sans Bold"],
          "text-size": 12,
          "text-offset": [0, 1.35],
          "text-anchor": "top",
          "text-max-width": 10,
          "text-optional": true,
        },
        paint: { "text-color": "#0f172a", "text-halo-color": "#ffffff", "text-halo-width": 1.6 },
      });

      map.on("click", "place-dots", (event: MapLayerMouseEvent) => {
        const id = event.features?.[0]?.properties?.id;
        if (typeof id === "string") onSelectRef.current(id);
      });
      map.on("click", "clusters", (event: MapLayerMouseEvent) => {
        const feature = event.features?.[0];
        const clusterId = feature?.properties?.cluster_id;
        const source = map.getSource("places") as GeoJSONSource | undefined;
        if (!feature || clusterId == null || !source) return;
        void source.getClusterExpansionZoom(clusterId).then((zoom) => {
          map.easeTo({ center: (feature.geometry as Point).coordinates as [number, number], zoom: zoom + 0.5, duration: 500 });
        });
      });
      for (const layer of ["place-dots", "clusters"]) {
        map.on("mouseenter", layer, () => (map.getCanvas().style.cursor = "pointer"));
        map.on("mouseleave", layer, () => (map.getCanvas().style.cursor = ""));
      }
      map.on("moveend", reportBounds);
      reportBounds();
      setReady(true);
    });

    const observer = new ResizeObserver(() => map.resize());
    observer.observe(container);
    return () => {
      observer.disconnect();
      mapRef.current = null;
      map.remove();
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    (mapRef.current?.getSource("places") as GeoJSONSource | undefined)?.setData(toGeoJSON(places));
  }, [ready, places]);

  useEffect(() => {
    if (!ready) return;
    mapRef.current?.setFilter("place-selected", ["==", ["get", "id"], selectedId ?? ""]);
    mapRef.current?.setFilter("place-hover", ["==", ["get", "id"], hoveredId ?? ""]);
  }, [ready, selectedId, hoveredId]);

  useEffect(() => {
    if (!ready || !target) return;
    // On wide screens the job card covers the right of the map: land the place left of it.
    const offset: [number, number] = window.innerWidth >= 768 ? [-190, 0] : [0, -120];
    mapRef.current?.flyTo({ center: target.center, zoom: target.zoom, offset, duration: 900, essential: true });
  }, [ready, target]);

  if (failed) {
    return (
      <div className="flex size-full items-center justify-center bg-slate-100 p-6 text-center text-sm text-slate-600">
        The map could not start in this browser (WebGL is off or unsupported). The list still works.
      </div>
    );
  }
  // MapLibre makes its container position:relative, so sizing lives on the wrapper.
  return (
    <div className="absolute inset-0">
      <div ref={containerRef} className="size-full" />
    </div>
  );
}
