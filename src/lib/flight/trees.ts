import { PbfReader } from "pbf";
import { VectorTile, classifyRings } from "@mapbox/vector-tile";
import { tileToLocal } from "./geo";

/**
 * Tree positions for one z14 OpenMapTiles vector tile: random but repeatable points inside
 * its parks and woods, denser in woods. Pure math (no three.js) so it can run in Node.
 */

export interface TreeTileData {
  /** Local x/z of the tile centre; tree positions are relative to it. */
  center: { x: number; z: number };
  /** Per tree: x, z, size (≈ 0.7–1.3) and a 0–1 colour pick. */
  trees: Float32Array;
  count: number;
}

/** Ground area per tree, in m². */
const WOOD_SPACING = 140;
const PARK_SPACING = 300;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Even–odd test against every ring (outer ring and holes). */
function inside(rings: { x: number; y: number }[][], px: number, py: number): boolean {
  let hit = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i];
      const b = ring[j];
      if (a.y > py !== b.y > py && px < ((b.x - a.x) * (py - a.y)) / (b.y - a.y) + a.x) hit = !hit;
    }
  }
  return hit;
}

function ringArea(ring: { x: number; y: number }[]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) sum += (ring[j].x - ring[i].x) * (ring[j].y + ring[i].y);
  return Math.abs(sum / 2);
}

export function scatterTrees(buffer: ArrayBuffer | Uint8Array, z: number, x: number, y: number, maxTrees = 1400): TreeTileData | null {
  const tile = new VectorTile(new PbfReader(buffer));
  const nw = tileToLocal(x, y, z);
  const se = tileToLocal(x + 1, y + 1, z);
  const center = { x: (nw.x + se.x) / 2, z: (nw.z + se.z) / 2 };
  const width = se.x - nw.x;
  const depth = se.z - nw.z;

  const polygons: { rings: { x: number; y: number }[][]; spacing: number; area: number }[] = [];
  let extent = 4096;
  for (const name of ["landcover", "park"]) {
    const layer = tile.layers[name];
    if (!layer) continue;
    extent = layer.extent || extent;
    for (let i = 0; i < layer.length; i++) {
      const feature = layer.feature(i);
      if (feature.type !== 3) continue;
      const cls = String(feature.properties.class ?? "");
      const spacing = name === "park" ? PARK_SPACING : cls === "wood" || cls === "forest" ? WOOD_SPACING : 0;
      if (!spacing) continue;
      for (const rings of classifyRings(feature.loadGeometry())) {
        const area = ringArea(rings[0]) - rings.slice(1).reduce((sum, hole) => sum + ringArea(hole), 0);
        if (area > 0) polygons.push({ rings, spacing, area });
      }
    }
  }
  if (!polygons.length) return null;

  const m2PerUnit = (width / extent) * (depth / extent);
  const wanted = polygons.map((p) => (p.area * m2PerUnit) / p.spacing);
  const total = wanted.reduce((a, b) => a + b, 0);
  const thin = total > maxTrees ? maxTrees / total : 1;
  const rand = mulberry32((x * 73856093) ^ (y * 19349663) ^ z);
  const out: number[] = [];

  polygons.forEach((polygon, index) => {
    const target = Math.floor(wanted[index] * thin + rand());
    if (target <= 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of polygon.rings[0]) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
    minX = Math.max(minX, 0);
    minY = Math.max(minY, 0);
    maxX = Math.min(maxX, extent);
    maxY = Math.min(maxY, extent);
    if (maxX <= minX || maxY <= minY) return;
    let placed = 0;
    for (let attempt = 0; attempt < target * 4 && placed < target; attempt++) {
      const px = minX + rand() * (maxX - minX);
      const py = minY + rand() * (maxY - minY);
      if (!inside(polygon.rings, px, py)) continue;
      out.push(nw.x + (px / extent) * width - center.x, nw.z + (py / extent) * depth - center.z, 0.7 + rand() * 0.6, rand());
      placed++;
    }
  });
  if (!out.length) return null;
  return { center, trees: new Float32Array(out), count: out.length / 4 };
}
