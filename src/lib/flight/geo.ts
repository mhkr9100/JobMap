import { REGION_CENTER } from "../region";

/**
 * Local world frame used by the whole game:
 *   +X = east, +Y = up, -Z = north (metres), origin = the region centre
 *   (src/lib/region.ts; the Gateway Arch, St. Louis by default).
 *
 * Pure math only (no three.js / DOM) so it also runs in Node for tests.
 */
export const ORIGIN = { lat: REGION_CENTER.lat, lon: REGION_CENTER.lon };
export const M_PER_DEG_LAT = 110_540;
export const M_PER_DEG_LON = 111_320 * Math.cos((ORIGIN.lat * Math.PI) / 180);

export function toLocal(lat: number, lon: number): { x: number; z: number } {
  return { x: (lon - ORIGIN.lon) * M_PER_DEG_LON, z: -(lat - ORIGIN.lat) * M_PER_DEG_LAT };
}

export function fromLocal(x: number, z: number): { lat: number; lon: number } {
  return { lat: ORIGIN.lat - z / M_PER_DEG_LAT, lon: ORIGIN.lon + x / M_PER_DEG_LON };
}

// ---- Web-mercator (slippy map) tile math; fractional tile coordinates ----

export const lon2tile = (lon: number, z: number) => ((lon + 180) / 360) * 2 ** z;
export const lat2tile = (lat: number, z: number) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
};
export const tile2lon = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
export const tile2lat = (y: number, z: number) => {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
};

/** Local x/z of a (fractional) tile coordinate, e.g. `x + px / extent` for a vector-tile point. */
export function tileToLocal(tx: number, ty: number, z: number): { x: number; z: number } {
  return toLocal(tile2lat(ty, z), tile2lon(tx, z));
}
