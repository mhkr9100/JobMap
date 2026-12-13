import { PbfReader } from "pbf";
import { VectorTile, type VectorTileLayer } from "@mapbox/vector-tile";
import { M_PER_DEG_LON } from "./geo";

/**
 * Illustrated ground: the free OpenFreeMap vector tiles (OpenMapTiles schema) drawn into
 * canvas textures with a warm, flat "storybook map" palette (land, parks, woods, water and
 * roads, no labels). Replaces photo / raster street-map tiles as the default ground.
 *
 * Vector tiles stop at z14, so deeper ground tiles are drawn from their z14 ancestor at a
 * larger scale: a z14 tile is decoded once into Path2D objects and re-drawn crisply for
 * every z15–z17 tile under it.
 */

const TILEJSON_URL = "https://tiles.openfreemap.org/planet";
export const ILLUSTRATED_ATTRIBUTION = "Map © OpenMapTiles © OpenStreetMap contributors";
const MAX_SOURCE_ZOOM = 14;
const DECODED_CACHE = 40;
const MAX_FETCHES = 6;

/** Fill colours, drawn in this order (later on top). */
const FILLS = {
  residential: "#ead8b1",
  commercial: "#ecd1b3",
  industrial: "#dccdb8",
  farmland: "#e4dda2",
  sand: "#f2e2ad",
  grass: "#a3d277",
  wetland: "#a9d0a0",
  wood: "#72b255",
  park: "#94cc68",
  cemetery: "#98c67e",
  hospital: "#f0cdc4",
  school: "#efdba9",
  stadium: "#b3d88a",
  runway: "#cfc6b6",
  water: "#62b0e0",
} as const;
type FillKind = keyof typeof FILLS;
const FILL_ORDER = Object.keys(FILLS) as FillKind[];

const LAND = "#efe2c4";
const SHORE = "#a9dcf3";
const PARK_EDGE = "#7fb65a";

/** Road classes: width in metres (kept visible from the air) and colours. */
const ROADS = {
  path: { width: 1.6, fill: "#f6ead2", casing: null },
  service: { width: 4, fill: "#fbf3e3", casing: "#d6c39f" },
  minor: { width: 7, fill: "#fdf6e8", casing: "#d2bd96" },
  tertiary: { width: 10, fill: "#fff3d2", casing: "#cdb388" },
  secondary: { width: 13, fill: "#ffeab8", casing: "#caa676" },
  primary: { width: 16, fill: "#ffe0a0", casing: "#c79a5f" },
  trunk: { width: 20, fill: "#ffd182", casing: "#c4864a" },
  motorway: { width: 24, fill: "#ffc46e", casing: "#bf7a3d" },
  rail: { width: 3, fill: "#b5a68c", casing: null },
  river: { width: 18, fill: FILLS.water, casing: null },
  stream: { width: 4, fill: FILLS.water, casing: null },
} as const;
type RoadKind = keyof typeof ROADS;
const ROAD_ORDER: RoadKind[] = ["river", "stream", "path", "rail", "service", "minor", "tertiary", "secondary", "primary", "trunk", "motorway"];

interface DecodedTile {
  extent: number;
  fills: Partial<Record<FillKind, Path2D>>;
  parkEdges: Path2D | null;
  roads: Partial<Record<RoadKind, Path2D>>;
}

interface Request {
  z: number;
  x: number;
  y: number;
  size: number;
  done: (image: ImageBitmap | HTMLCanvasElement | null) => void;
  cancelled: boolean;
}

export interface IllustratedGround {
  /** Queue a ground tile drawing; returns a cancel function. */
  request(z: number, x: number, y: number, size: number, done: Request["done"]): () => void;
  /** Draw queued tiles until the deadline (performance.now() ms). Call once a frame. */
  pump(deadline: number): void;
  dispose(): void;
}

function fillKind(layer: string, cls: string, subclass: string): FillKind | null {
  if (layer === "water") return "water";
  if (layer === "park") return "park";
  if (layer === "aeroway") return cls === "runway" || cls === "taxiway" || cls === "apron" ? "runway" : null;
  if (layer === "landcover") {
    if (cls === "wood" || cls === "forest") return "wood";
    if (cls === "grass") return subclass === "farmland" || subclass === "meadow" ? "farmland" : "grass";
    if (cls === "farmland") return "farmland";
    if (cls === "wetland") return "wetland";
    if (cls === "sand" || cls === "beach") return "sand";
    return null;
  }
  if (layer === "landuse") {
    if (cls === "residential" || cls === "suburb" || cls === "neighbourhood") return "residential";
    if (cls === "commercial" || cls === "retail") return "commercial";
    if (cls === "industrial" || cls === "railway" || cls === "garages" || cls === "quarry") return "industrial";
    if (cls === "cemetery") return "cemetery";
    if (cls === "hospital") return "hospital";
    if (cls === "school" || cls === "college" || cls === "university" || cls === "kindergarten") return "school";
    if (cls === "stadium" || cls === "pitch" || cls === "playground" || cls === "track") return "stadium";
    if (cls === "farmland") return "farmland";
    return null;
  }
  return null;
}

function roadKind(layer: string, cls: string): RoadKind | null {
  if (layer === "waterway") return cls === "river" || cls === "canal" ? "river" : "stream";
  if (layer !== "transportation") return null;
  if (cls === "motorway") return "motorway";
  if (cls === "trunk") return "trunk";
  if (cls === "primary") return "primary";
  if (cls === "secondary") return "secondary";
  if (cls === "tertiary") return "tertiary";
  if (cls === "minor" || cls === "residential" || cls === "unclassified" || cls === "busway") return "minor";
  if (cls === "service" || cls === "raceway") return "service";
  if (cls === "path" || cls === "track" || cls === "pedestrian") return "path";
  if (cls === "rail" || cls === "transit") return "rail";
  return null;
}

function decode(buffer: ArrayBuffer): DecodedTile {
  const tile = new VectorTile(new PbfReader(buffer));
  const fills: Partial<Record<FillKind, Path2D>> = {};
  const roads: Partial<Record<RoadKind, Path2D>> = {};
  let parkEdges: Path2D | null = null;
  let extent = 4096;
  const add = (layer: VectorTileLayer) => {
    extent = layer.extent || extent;
    for (let i = 0; i < layer.length; i++) {
      const feature = layer.feature(i);
      const props = feature.properties;
      const cls = String(props.class ?? "");
      // Tunnels are underground; bridges are drawn like roads.
      if (props.brunnel === "tunnel") continue;
      if (feature.type === 3) {
        const kind = fillKind(layer.name, cls, String(props.subclass ?? ""));
        if (!kind) continue;
        const path = (fills[kind] ??= new Path2D());
        for (const ring of feature.loadGeometry()) {
          ring.forEach((p, k) => (k ? path.lineTo(p.x, p.y) : path.moveTo(p.x, p.y)));
          path.closePath();
        }
        if (kind === "park" || kind === "wood") {
          parkEdges ??= new Path2D();
          for (const ring of feature.loadGeometry()) {
            ring.forEach((p, k) => (k ? parkEdges!.lineTo(p.x, p.y) : parkEdges!.moveTo(p.x, p.y)));
            parkEdges.closePath();
          }
        }
      } else if (feature.type === 2) {
        const kind = roadKind(layer.name, cls);
        if (!kind) continue;
        const path = (roads[kind] ??= new Path2D());
        for (const line of feature.loadGeometry()) line.forEach((p, k) => (k ? path.lineTo(p.x, p.y) : path.moveTo(p.x, p.y)));
      }
    }
  };
  for (const name of ["landuse", "landcover", "park", "aeroway", "water", "waterway", "transportation"]) {
    const layer = tile.layers[name];
    if (layer) add(layer);
  }
  return { extent, fills, roads, parkEdges };
}

/** Ground metres covered by one tile at zoom z (east–west, at the region's latitude). */
function tileMeters(z: number): number {
  return (360 / 2 ** z) * M_PER_DEG_LON;
}

function draw(ctx: CanvasRenderingContext2D, size: number, decoded: DecodedTile | null, z: number, x: number, y: number) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = LAND;
  ctx.fillRect(0, 0, size, size);
  if (!decoded) return;
  // Where this tile sits inside its source (z14 or same-zoom) tile.
  const dz = Math.max(0, z - MAX_SOURCE_ZOOM);
  const span = 2 ** dz;
  const ox = x % span;
  const oy = y % span;
  const scale = (size * span) / decoded.extent;
  ctx.setTransform(scale, 0, 0, scale, -ox * size, -oy * size);
  const pxPerMeter = size / tileMeters(z);
  /** A width in metres as a line width in source units, never thinner than `minPx` on screen. */
  const width = (meters: number, minPx: number) => Math.max(meters * pxPerMeter, minPx) / scale;

  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (const kind of FILL_ORDER) {
    const path = decoded.fills[kind];
    if (!path) continue;
    if (kind === "water") {
      ctx.strokeStyle = SHORE;
      ctx.lineWidth = width(9, 1.2);
      ctx.stroke(path);
    }
    ctx.fillStyle = FILLS[kind];
    ctx.fill(path, "evenodd");
    if (kind === "wood" && decoded.parkEdges) {
      ctx.strokeStyle = PARK_EDGE;
      ctx.lineWidth = width(3, 0.8);
      ctx.stroke(decoded.parkEdges);
    }
  }
  // Casings first, then fills, so crossings look joined.
  for (const kind of ROAD_ORDER) {
    const path = decoded.roads[kind];
    const style = ROADS[kind];
    if (!path || !style.casing) continue;
    if (z <= 12 && (kind === "service" || kind === "minor")) continue;
    ctx.strokeStyle = style.casing;
    ctx.lineWidth = width(style.width + 3.5, 1.4);
    ctx.stroke(path);
  }
  for (const kind of ROAD_ORDER) {
    const path = decoded.roads[kind];
    if (!path) continue;
    if (z <= 12 && (kind === "service" || kind === "minor" || kind === "path")) continue;
    const style = ROADS[kind];
    ctx.strokeStyle = style.fill;
    ctx.lineWidth = width(style.width, kind === "path" ? 0.5 : 0.8);
    if (kind === "rail") ctx.setLineDash([6 / scale, 5 / scale]);
    ctx.stroke(path);
    if (kind === "rail") ctx.setLineDash([]);
  }
}

export function createIllustratedGround(): IllustratedGround {
  const abort = new AbortController();
  let disposed = false;
  let template: string | null = null;
  let templateFailed = false;
  const loadTemplate = async (attempt: number) => {
    try {
      const res = await fetch(TILEJSON_URL, { signal: abort.signal });
      if (!res.ok) throw new Error(`tilejson ${res.status}`);
      const url = ((await res.json()) as { tiles?: unknown[] }).tiles?.[0];
      if (typeof url !== "string" || !/^https:\/\/.*\{z\}.*\{x\}.*\{y\}/.test(url)) throw new Error("tilejson without tiles");
      template = url;
    } catch {
      if (disposed) return;
      if (attempt < 3) setTimeout(() => void loadTemplate(attempt + 1), 2000 * (attempt + 1));
      else templateFailed = true;
    }
  };
  void loadTemplate(0);

  /** Decoded source tiles (LRU), and fetches in flight, by "z/x/y". */
  const decoded = new Map<string, DecodedTile | null>();
  const buffers = new Map<string, ArrayBuffer | null>();
  const fetching = new Set<string>();
  const queue: Request[] = [];
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");

  const sourceOf = (z: number, x: number, y: number) => {
    const dz = Math.max(0, z - MAX_SOURCE_ZOOM);
    return { z: z - dz, x: x >> dz, y: y >> dz, key: `${z - dz}/${x >> dz}/${y >> dz}` };
  };

  const startFetch = (src: { z: number; x: number; y: number; key: string }) => {
    if (!template || fetching.has(src.key) || fetching.size >= MAX_FETCHES) return;
    fetching.add(src.key);
    const url = template.replace("{z}", `${src.z}`).replace("{x}", `${src.x}`).replace("{y}", `${src.y}`);
    fetch(url, { signal: abort.signal })
      .then((res) => (res.status === 404 || res.status === 204 ? null : res.ok ? res.arrayBuffer() : Promise.reject(new Error(`${res.status}`))))
      .then((buffer) => buffers.set(src.key, buffer && buffer.byteLength ? buffer : null))
      .catch(() => {
        // Leave it out of `buffers`: it is fetched again on a later pump, after the other tiles.
      })
      .finally(() => fetching.delete(src.key));
  };

  const remember = (key: string, tile: DecodedTile | null) => {
    decoded.delete(key);
    decoded.set(key, tile);
    while (decoded.size > DECODED_CACHE) decoded.delete(decoded.keys().next().value as string);
  };

  return {
    request(z, x, y, size, done) {
      const req: Request = { z, x, y, size, done, cancelled: false };
      // The detailed tiles near the plane first: deeper zooms go ahead of coarser ones.
      let at = queue.length;
      while (at > 0 && queue[at - 1].z < z) at--;
      queue.splice(at, 0, req);
      return () => {
        req.cancelled = true;
      };
    },
    pump(deadline) {
      if (disposed || !ctx) return;
      for (let i = 0; i < queue.length; ) {
        const req = queue[i];
        if (req.cancelled) {
          queue.splice(i, 1);
          continue;
        }
        if (performance.now() > deadline) return;
        const src = sourceOf(req.z, req.x, req.y);
        let tile = decoded.get(src.key);
        if (tile === undefined) {
          if (buffers.has(src.key)) {
            const buffer = buffers.get(src.key)!;
            buffers.delete(src.key);
            try {
              tile = buffer ? decode(buffer) : null;
            } catch {
              tile = null;
            }
            remember(src.key, tile);
          } else if (templateFailed) {
            tile = null;
          } else {
            startFetch(src);
            i++;
            continue;
          }
        } else {
          remember(src.key, tile); // touch
        }
        queue.splice(i, 1);
        canvas.width = canvas.height = req.size;
        draw(ctx, req.size, tile, req.z, req.x, req.y);
        if (typeof createImageBitmap === "function") {
          // Flipped so that, like the photo tiles, the north edge ends up at the top of the plane.
          createImageBitmap(canvas, { imageOrientation: "flipY" }).then(
            (bitmap) => (req.cancelled ? bitmap.close() : req.done(bitmap)),
            () => req.done(null),
          );
        } else {
          const copy = document.createElement("canvas");
          copy.width = copy.height = req.size;
          copy.getContext("2d")?.drawImage(canvas, 0, 0);
          req.done(copy);
        }
      }
    },
    dispose() {
      disposed = true;
      abort.abort();
      queue.length = 0;
      decoded.clear();
      buffers.clear();
    },
  };
}
