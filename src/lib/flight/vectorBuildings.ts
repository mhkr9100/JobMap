import earcut from "earcut";
import { PbfReader } from "pbf";
import { VectorTileLayer, classifyRings } from "@mapbox/vector-tile";
import { tileToLocal } from "./geo";

/**
 * Building footprints from OpenMapTiles-schema vector tiles (OpenFreeMap) -> extruded,
 * merged triangle soup in the game's local frame.
 *
 * Everything here is pure typed-array math (no three.js / WebGL) so it runs in Node for tests.
 */

/** Deepest zoom OpenFreeMap serves; one tile is ~1.9 km across at 38.6° latitude. */
export const BUILDING_ZOOM = 14;
export const MIN_BUILDING_HEIGHT = 3;
export const MAX_BUILDING_HEIGHT = 300;
/** Footprints (and courtyards) smaller than this are clipping slivers / noise. */
const MIN_FOOTPRINT_M2 = 2;
/** Walls fade to this brightness at the base: a cheap ambient-occlusion look. */
const BASE_SHADE = 0.78;

/** Flat [x0, y0, x1, y1, ...], implicitly closed (a repeated last point is tolerated and cleaned away). */
export type Ring = number[];

export interface BuildingTileData {
  z: number;
  x: number;
  y: number;
  /** Local x/z of the tile centre. `positions` are relative to it, which keeps float32 exact 80 km out. */
  center: { x: number; z: number };
  positions: Float32Array;
  /** Per-vertex rgb multipliers (normalised bytes). */
  colors: Uint8Array;
  indices: Uint16Array | Uint32Array;
  /** Per building: min x/y/z, max x/y/z (same frame as `positions`). */
  boxes: Float32Array;
  /** Per building: first index, index count. */
  ranges: Uint32Array;
  /** Whole tile: min x/y/z, max x/y/z. */
  bounds: Float32Array;
  buildingCount: number;
  triangleCount: number;
}

// ---------------------------------------------------------------------------
// Ring helpers (tile space: x right, y DOWN, units of 1/extent tile)
// ---------------------------------------------------------------------------

/** Shoelace area. Positive = exterior ring per the MVT spec (y points down), negative = hole. */
export function ringArea(ring: Ring): number {
  let sum = 0;
  for (let i = 0, n = ring.length; i < n; i += 2) {
    const j = (i + 2) % n;
    sum += ring[i] * ring[j + 1] - ring[j] * ring[i + 1];
  }
  return sum / 2;
}

function reverseRing(ring: Ring) {
  for (let i = 0, j = ring.length - 2; i < j; i += 2, j -= 2) {
    const x = ring[i];
    const y = ring[i + 1];
    ring[i] = ring[j];
    ring[i + 1] = ring[j + 1];
    ring[j] = x;
    ring[j + 1] = y;
  }
}

/** Sutherland–Hodgman against one axis-aligned half plane. */
function clipHalfPlane(ring: Ring, axis: 0 | 1, bound: number, keepGreater: boolean): Ring {
  const out: Ring = [];
  const n = ring.length;
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    const a = ring[i + axis];
    const b = ring[j + axis];
    const aIn = keepGreater ? a >= bound : a <= bound;
    const bIn = keepGreater ? b >= bound : b <= bound;
    if (aIn) out.push(ring[i], ring[i + 1]);
    if (aIn !== bIn) {
      const t = (bound - a) / (b - a);
      const other = ring[i + 1 - axis] + t * (ring[j + 1 - axis] - ring[i + 1 - axis]);
      // Snap the clipped coordinate exactly onto the bound so both tiles agree on the seam.
      if (axis === 0) out.push(bound, other);
      else out.push(other, bound);
    }
  }
  return out;
}

/**
 * Clips a ring to the square [lo, hi]². Tiles carry a buffer of geometry beyond their edge;
 * clipping to the exact tile makes neighbouring tiles abut instead of overlapping (z-fighting roofs).
 */
export function clipRing(ring: Ring, lo: number, hi: number): Ring {
  let out = clipHalfPlane(ring, 0, lo, true);
  out = clipHalfPlane(out, 0, hi, false);
  out = clipHalfPlane(out, 1, lo, true);
  return clipHalfPlane(out, 1, hi, false);
}

/** Drops repeated points (incl. the closing one), exactly collinear points and zero-width spikes. */
export function cleanRing(ring: Ring): Ring {
  const out: Ring = [];
  const collinear = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) =>
    (bx - ax) * (cy - ay) - (by - ay) * (cx - ax) === 0;
  for (let i = 0; i < ring.length; i += 2) {
    const x = ring[i];
    const y = ring[i + 1];
    while (out.length >= 4 && collinear(out[out.length - 4], out[out.length - 3], out[out.length - 2], out[out.length - 1], x, y)) {
      out.length -= 2;
    }
    if (out.length >= 2 && out[out.length - 2] === x && out[out.length - 1] === y) continue;
    out.push(x, y);
  }
  // Same checks across the wrap-around.
  for (;;) {
    const n = out.length;
    if (n < 6) break;
    if (out[n - 2] === out[0] && out[n - 1] === out[1]) out.length -= 2;
    else if (collinear(out[n - 4], out[n - 3], out[n - 2], out[n - 1], out[0], out[1])) out.length -= 2;
    else if (collinear(out[n - 2], out[n - 1], out[0], out[1], out[2], out[3])) out.splice(0, 2);
    else break;
  }
  return out;
}

export interface PreparedPolygon {
  /** Outer ring first (positive area), then holes (negative area). */
  rings: Ring[];
  /** Per ring, per edge: true when the edge is a cut along the tile boundary (gets no wall). */
  open: (boolean[] | undefined)[];
  /** True when any ring was cut at the tile edge, i.e. the building continues in a neighbour tile. */
  clipped: boolean;
}

/**
 * One classified MVT polygon (outer ring + holes) -> cleaned, tile-clipped rings with a
 * known winding. Returns null when nothing usable is left (degenerate or outside the tile).
 */
export function preparePolygon(polygon: Ring[], extent: number, minArea: number): PreparedPolygon | null {
  const rings: Ring[] = [];
  const open: (boolean[] | undefined)[] = [];
  let clipped = false;
  for (let r = 0; r < polygon.length; r++) {
    let ring = polygon[r];
    let outside = false;
    for (const v of ring) if (v < 0 || v > extent) outside = true;
    if (outside) ring = clipRing(ring, 0, extent);
    ring = cleanRing(ring);
    const area = ring.length >= 6 ? ringArea(ring) : 0;
    if (Math.abs(area) < minArea) {
      if (r === 0) return null; // no footprint left -> its holes are meaningless
      continue;
    }
    // Normalise the winding: exterior positive, holes negative (tile space, y down).
    if (area > 0 !== (r === 0)) reverseRing(ring);
    rings.push(ring);
    if (outside) {
      clipped = true;
      const flags: boolean[] = [];
      for (let i = 0, n = ring.length; i < n; i += 2) {
        const j = (i + 2) % n;
        const onX = ring[i] === ring[j] && (ring[i] === 0 || ring[i] === extent);
        const onY = ring[i + 1] === ring[j + 1] && (ring[i + 1] === 0 || ring[i + 1] === extent);
        flags.push(onX || onY);
      }
      open.push(flags);
    } else {
      open.push(undefined);
    }
  }
  return rings.length ? { rings, open, clipped } : null;
}

// ---------------------------------------------------------------------------
// Extrusion (local frame: +X east, +Y up, +Z south)
// ---------------------------------------------------------------------------

/**
 * Growing buffers one tile's mesh is accumulated into. Typed arrays (doubling capacity) rather
 * than number[]: their storage lives outside the JS heap, so a half-built tile that survives
 * across frames costs the garbage collector nothing.
 */
export interface MeshArrays {
  positions: Float32Array;
  colors: Uint8Array;
  indices: Uint32Array;
  /** Used vertices / indices (the arrays are capacity, not length). */
  vertexCount: number;
  indexCount: number;
  boxes: number[];
  ranges: number[];
}

export const createMeshArrays = (vertexCapacity = 4096): MeshArrays => ({
  positions: new Float32Array(vertexCapacity * 3),
  colors: new Uint8Array(vertexCapacity * 3),
  indices: new Uint32Array(vertexCapacity * 6),
  vertexCount: 0,
  indexCount: 0,
  boxes: [],
  ranges: [],
});

function reserve(out: MeshArrays, vertices: number, indices: number) {
  const needV = (out.vertexCount + vertices) * 3;
  if (needV > out.positions.length) {
    const capacity = Math.max(out.positions.length * 2, needV);
    const positions = new Float32Array(capacity);
    positions.set(out.positions.subarray(0, out.vertexCount * 3));
    out.positions = positions;
    const colors = new Uint8Array(capacity);
    colors.set(out.colors.subarray(0, out.vertexCount * 3));
    out.colors = colors;
  }
  const needI = out.indexCount + indices;
  if (needI > out.indices.length) {
    const grown = new Uint32Array(Math.max(out.indices.length * 2, needI));
    grown.set(out.indices.subarray(0, out.indexCount));
    out.indices = grown;
  }
}

/**
 * Extrudes one footprint between `base` and `top` and appends it to `out`.
 * `rings` are flat [x, z, ...] in metres: outer ring first with positive shoelace area in the
 * x/z plane (clockwise seen from above, the MVT convention carried over), holes negative.
 * Walls face outwards and the roof faces up (counter-clockwise front faces, as three.js expects).
 * Vertices are shared between walls and roof: the material is flat shaded, so no normals are needed.
 * Returns the number of triangles added.
 */
export function extrudePolygon(
  out: MeshArrays,
  rings: Ring[],
  base: number,
  top: number,
  tint: readonly [number, number, number],
  open?: (boolean[] | undefined)[],
): number {
  const flat: number[] = [];
  const holes: number[] = [];
  for (let r = 0; r < rings.length; r++) {
    if (r > 0) holes.push(flat.length / 2);
    for (const v of rings[r]) flat.push(v);
  }
  const n = flat.length / 2;
  if (n < 3) return 0;
  const tris = earcut(flat, holes.length ? holes : undefined, 2);
  // Roof (and a floor for parts that start above ground, e.g. skybridges).
  const floor = base > 0.5;
  reserve(out, n * 2, n * 6 + tris.length * (floor ? 2 : 1));

  const { positions, colors, indices } = out;
  const v0 = out.vertexCount;
  const first = out.indexCount;
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  // Vertex layout: n bottom vertices (darker), then n top vertices.
  for (let level = 0; level < 2; level++) {
    const y = level ? top : base;
    const shade = (level ? 1 : BASE_SHADE) * 255;
    const r = Math.round(tint[0] * shade);
    const g = Math.round(tint[1] * shade);
    const b = Math.round(tint[2] * shade);
    for (let i = 0, o = (v0 + level * n) * 3; i < n; i++, o += 3) {
      const x = flat[i * 2];
      const z = flat[i * 2 + 1];
      positions[o] = x;
      positions[o + 1] = y;
      positions[o + 2] = z;
      colors[o] = r;
      colors[o + 1] = g;
      colors[o + 2] = b;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }

  // Walls: one quad per ring edge. The solid is on the right of every edge, so outward is left.
  let k = first;
  let offset = 0;
  for (let r = 0; r < rings.length; r++) {
    const m = rings[r].length / 2;
    const skip = open?.[r];
    for (let i = 0; i < m; i++) {
      if (skip?.[i]) continue;
      const a0 = v0 + offset + i;
      const b0 = v0 + offset + ((i + 1) % m);
      indices[k++] = a0;
      indices[k++] = b0 + n;
      indices[k++] = b0;
      indices[k++] = a0;
      indices[k++] = a0 + n;
      indices[k++] = b0 + n;
    }
    offset += m;
  }

  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t];
    let b = tris[t + 1];
    let c = tris[t + 2];
    const cross = (flat[b * 2] - flat[a * 2]) * (flat[c * 2 + 1] - flat[a * 2 + 1]) - (flat[b * 2 + 1] - flat[a * 2 + 1]) * (flat[c * 2] - flat[a * 2]);
    if (cross === 0) continue;
    // Up-facing needs a negative cross product in the x/z plane (z points south).
    if (cross > 0) {
      const tmp = b;
      b = c;
      c = tmp;
    }
    indices[k++] = v0 + n + a;
    indices[k++] = v0 + n + b;
    indices[k++] = v0 + n + c;
    if (floor) {
      indices[k++] = v0 + a;
      indices[k++] = v0 + c;
      indices[k++] = v0 + b;
    }
  }

  const count = k - first;
  if (count === 0) return 0; // nothing committed: the vertices just written get overwritten
  out.vertexCount = v0 + n * 2;
  out.indexCount = k;
  out.boxes.push(minX, base, minZ, maxX, top, maxZ);
  out.ranges.push(first, count);
  return count / 3;
}

/** Clamped base/top heights (metres) from OpenMapTiles `render_min_height` / `render_height`. */
export function buildingHeights(props: Record<string, unknown>): { base: number; top: number } {
  let top = Number(props.render_height);
  if (!Number.isFinite(top)) top = 9;
  top = Math.max(MIN_BUILDING_HEIGHT, Math.min(top, MAX_BUILDING_HEIGHT));
  let base = Number(props.render_min_height);
  if (!Number.isFinite(base)) base = 0;
  base = Math.max(0, Math.min(base, top - MIN_BUILDING_HEIGHT));
  return { base, top };
}

function hash32(n: number): number {
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  return (n ^ (n >>> 16)) >>> 0;
}

/**
 * Illustrated-city palette: warm creams, peaches, terracotta and a few cool accents,
 * picked per building (multiplies the material colour, which is white).
 */
const PALETTE: readonly [number, number, number][] = [
  [0.96, 0.91, 0.82], // cream
  [0.97, 0.88, 0.76], // warm cream
  [0.95, 0.8, 0.66], // peach
  [0.9, 0.66, 0.53], // terracotta
  [0.84, 0.58, 0.48], // brick
  [0.92, 0.84, 0.67], // sand
  [0.78, 0.84, 0.74], // sage
  [0.71, 0.82, 0.85], // sky teal
  [0.8, 0.77, 0.88], // lavender
  [0.98, 0.96, 0.92], // white
  [0.66, 0.73, 0.84], // slate blue
  [0.97, 0.85, 0.62], // butter
];

export function buildingTint(seed: number): [number, number, number] {
  const h = hash32(seed);
  const [r, g, b] = PALETTE[h % PALETTE.length];
  const value = 0.92 + 0.08 * (((h >>> 8) & 0xff) / 255);
  return [r * value, g * value, b * value];
}

// ---------------------------------------------------------------------------
// Tile decoding
// ---------------------------------------------------------------------------

/**
 * Finds one layer of a vector tile without decoding the others (the POI / road layers of an
 * urban tile are far bigger than the building layer).
 */
export function findLayer(buffer: ArrayBuffer | Uint8Array, name: string): VectorTileLayer | null {
  const pbf = new PbfReader(buffer);
  while (pbf.pos < pbf.length) {
    const tag = pbf.readVarint();
    if (tag !== 26) {
      pbf.skip(tag);
      continue;
    }
    const start = pbf.pos;
    const end = pbf.readVarint() + pbf.pos;
    const body = pbf.pos;
    let layerName = "";
    while (pbf.pos < end) {
      const field = pbf.readVarint();
      if (field === 10) {
        layerName = pbf.readString();
        break;
      }
      pbf.skip(field);
    }
    if (layerName === name) {
      pbf.pos = body;
      return new VectorTileLayer(pbf, end);
    }
    pbf.pos = end;
    if (end <= start) break; // malformed length; don't spin
  }
  return null;
}

export interface BuildingTileBuilder {
  /** Does a slice of work (always at least one unit) until `performance.now()` passes `deadline`. True when finished. */
  step(deadline: number): boolean;
  /** The merged mesh once `step` returned true; null for a tile without buildings. */
  finish(): BuildingTileData | null;
}

/**
 * Incremental decoder + extruder for one tile, so a frame never pays for a whole tile at once.
 * Units of work are "parse the layer index", "decode one feature" and "extrude one footprint"
 * (OpenMapTiles merges many buildings of equal height into one multipolygon feature).
 */
export function createBuildingTileBuilder(buffer: ArrayBuffer | Uint8Array, z: number, x: number, y: number): BuildingTileBuilder {
  const center = tileToLocal(x + 0.5, y + 0.5, z);
  const out = createMeshArrays();
  let layer: VectorTileLayer | null = null;
  let parsed = false;
  let done = false;
  let featureIndex = 0;
  // Current feature, flattened: point coords, ring start offsets (in points) and each polygon's first ring.
  // (Typed/flat so the library's per-point objects die right away instead of living across frames.)
  let points = new Int32Array(0);
  let ringStarts: number[] = [];
  let polygonStarts: number[] = [];
  let polygonIndex = 0;
  let heights = { base: 0, top: MIN_BUILDING_HEIGHT };
  let extent = 4096;
  let minArea = 0;
  let triangles = 0;

  const loadFeature = (rings: { x: number; y: number }[][][]) => {
    let total = 0;
    for (const polygon of rings) for (const ring of polygon) total += ring.length;
    if (points.length < total * 2) points = new Int32Array(total * 2);
    ringStarts = [];
    polygonStarts = [];
    let o = 0;
    for (const polygon of rings) {
      polygonStarts.push(ringStarts.length);
      for (const ring of polygon) {
        ringStarts.push(o / 2);
        for (const p of ring) {
          points[o++] = p.x;
          points[o++] = p.y;
        }
      }
    }
    polygonStarts.push(ringStarts.length);
    ringStarts.push(o / 2);
  };

  const addPolygon = (index: number) => {
    const polygon: Ring[] = [];
    for (let r = polygonStarts[index]; r < polygonStarts[index + 1]; r++) {
      const ring: Ring = [];
      for (let i = ringStarts[r] * 2, end = ringStarts[r + 1] * 2; i < end; i++) ring.push(points[i]);
      polygon.push(ring);
    }
    const prepared = preparePolygon(polygon, extent, minArea);
    if (!prepared) return;
    const local = prepared.rings.map((ring) => {
      const flat: Ring = [];
      for (let i = 0; i < ring.length; i += 2) {
        const p = tileToLocal(x + ring[i] / extent, y + ring[i + 1] / extent, z);
        flat.push(p.x - center.x, p.z - center.z);
      }
      return flat;
    });
    // A building cut by the tile edge must get the same tint in both tiles, so key it on its height.
    const seed = prepared.clipped
      ? Math.round(heights.top * 10) + 977
      : (prepared.rings[0][0] * 4099 + prepared.rings[0][1]) ^ Math.imul(x, 73856093) ^ Math.imul(y, 19349663);
    triangles += extrudePolygon(out, local, heights.base, heights.top, buildingTint(seed), prepared.open);
  };

  return {
    step(deadline) {
      while (!done) {
        if (!parsed) {
          parsed = true;
          layer = findLayer(buffer, "building");
          if (!layer || layer.length === 0) {
            done = true;
            break;
          }
          extent = layer.extent;
          const nw = tileToLocal(x, y, z);
          const se = tileToLocal(x + 1, y + 1, z);
          minArea = MIN_FOOTPRINT_M2 / (((se.x - nw.x) / extent) * ((se.z - nw.z) / extent));
        } else if (polygonIndex < polygonStarts.length - 1) {
          addPolygon(polygonIndex++);
        } else if (layer && featureIndex < layer.length) {
          const feature = layer.feature(featureIndex++);
          polygonStarts = [];
          polygonIndex = 0;
          // hide_3d marks outlines that are also mapped as detailed building:part features.
          if (feature.type === 3 && !feature.properties.hide_3d) {
            heights = buildingHeights(feature.properties);
            loadFeature(classifyRings(feature.loadGeometry()));
          }
        } else {
          done = true;
        }
        if (performance.now() >= deadline) break;
      }
      return done;
    },
    finish() {
      if (!done || triangles === 0) return null;
      const positions = out.positions.slice(0, out.vertexCount * 3);
      const used = out.indices.subarray(0, out.indexCount);
      const boxes = new Float32Array(out.boxes);
      const bounds = new Float32Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
      for (let i = 0; i < boxes.length; i += 6) {
        for (let k = 0; k < 3; k++) {
          if (boxes[i + k] < bounds[k]) bounds[k] = boxes[i + k];
          if (boxes[i + 3 + k] > bounds[3 + k]) bounds[3 + k] = boxes[i + 3 + k];
        }
      }
      return {
        z,
        x,
        y,
        center,
        positions,
        colors: out.colors.slice(0, out.vertexCount * 3),
        indices: out.vertexCount > 65535 ? used.slice() : new Uint16Array(used),
        boxes,
        ranges: new Uint32Array(out.ranges),
        bounds,
        buildingCount: out.ranges.length / 2,
        triangleCount: triangles,
      };
    },
  };
}

/** Decodes + extrudes a whole tile in one go (tests / tools; the game uses the incremental builder). */
export function buildBuildingTile(buffer: ArrayBuffer | Uint8Array, z: number, x: number, y: number): BuildingTileData | null {
  const builder = createBuildingTileBuilder(buffer, z, x, y);
  while (!builder.step(Infinity)) {
    /* keep going */
  }
  return builder.finish();
}

// ---------------------------------------------------------------------------
// Raycasting
// ---------------------------------------------------------------------------

/** Entry distance of a ray into the box at `boxes[o..o+5]` clipped to [near, far], or -1 on a miss. */
function rayBox(boxes: ArrayLike<number>, o: number, origin: number[], dir: number[], near: number, far: number): number {
  let t0 = near;
  let t1 = far;
  for (let k = 0; k < 3; k++) {
    const lo = boxes[o + k];
    const hi = boxes[o + 3 + k];
    if (dir[k] === 0) {
      if (origin[k] < lo || origin[k] > hi) return -1;
      continue;
    }
    let a = (lo - origin[k]) / dir[k];
    let b = (hi - origin[k]) / dir[k];
    if (a > b) {
      const tmp = a;
      a = b;
      b = tmp;
    }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return -1;
  }
  return t0;
}

/**
 * Nearest hit distance of a ray against one tile's buildings, or Infinity.
 * Origin is in the tile's frame (relative to `tile.center`); the direction must be normalised.
 * Rejects per building by bounding box first, so a ray only ever touches the triangles of the
 * few buildings it actually passes through (a merged tile mesh would otherwise test every triangle).
 * Both faces count as hits: crashing into a wall from behind is still a crash.
 */
export function raycastBuildingTile(
  tile: BuildingTileData,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  near: number,
  far: number,
): number {
  const origin = [ox, oy, oz];
  const dir = [dx, dy, dz];
  if (rayBox(tile.bounds, 0, origin, dir, near, far) < 0) return Infinity;
  const { positions, indices, boxes, ranges } = tile;
  let best = Infinity;
  for (let b = 0, count = ranges.length / 2; b < count; b++) {
    const entry = rayBox(boxes, b * 6, origin, dir, near, far);
    if (entry < 0 || entry >= best) continue;
    const end = ranges[b * 2] + ranges[b * 2 + 1];
    for (let i = ranges[b * 2]; i < end; i += 3) {
      // Möller–Trumbore, double sided.
      const ia = indices[i] * 3;
      const ib = indices[i + 1] * 3;
      const ic = indices[i + 2] * 3;
      const ax = positions[ia];
      const ay = positions[ia + 1];
      const az = positions[ia + 2];
      const e1x = positions[ib] - ax;
      const e1y = positions[ib + 1] - ay;
      const e1z = positions[ib + 2] - az;
      const e2x = positions[ic] - ax;
      const e2y = positions[ic + 1] - ay;
      const e2z = positions[ic + 2] - az;
      const px = dy * e2z - dz * e2y;
      const py = dz * e2x - dx * e2z;
      const pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (det > -1e-9 && det < 1e-9) continue;
      const inv = 1 / det;
      const tx = ox - ax;
      const ty = oy - ay;
      const tz = oz - az;
      const u = (tx * px + ty * py + tz * pz) * inv;
      if (u < 0 || u > 1) continue;
      const qx = ty * e1z - tz * e1y;
      const qy = tz * e1x - tx * e1z;
      const qz = tx * e1y - ty * e1x;
      const v = (dx * qx + dy * qy + dz * qz) * inv;
      if (v < 0 || u + v > 1) continue;
      const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
      if (t >= near && t <= far && t < best) best = t;
    }
  }
  return best;
}
