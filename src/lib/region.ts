/**
 * The area this JobMap covers: one name, one centre, one radius.
 *
 * St. Louis is the example default. To use another city, set the
 * NEXT_PUBLIC_REGION_* variables (see .env.example) or change the defaults
 * here, then rebuild: the values are inlined into the browser bundle.
 *
 * No imports and no DOM, so the flight maths that depends on it also runs in Node.
 */
function numberFrom(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value && Number.isFinite(parsed) ? parsed : fallback;
}

/** Shown in the header, page titles and messages. */
export const REGION_NAME = process.env.NEXT_PUBLIC_REGION_NAME || "St. Louis";

/** Map centre and origin of the flight world. Default: the Gateway Arch. */
export const REGION_CENTER = {
  lat: numberFrom(process.env.NEXT_PUBLIC_REGION_LAT, 38.6247),
  lon: numberFrom(process.env.NEXT_PUBLIC_REGION_LON, -90.1848),
};

/** How far from the centre the map, place search and flight reach. Default: 50 miles. */
export const REGION_RADIUS_M = numberFrom(process.env.NEXT_PUBLIC_REGION_RADIUS_KM, 80.467) * 1000;

const LAT_SPAN = REGION_RADIUS_M / 110_540;
const LNG_SPAN = REGION_RADIUS_M / (111_320 * Math.cos((REGION_CENTER.lat * Math.PI) / 180));

/** The box around that circle, for APIs that take a bounding box. */
export const REGION_BBOX = {
  minLng: REGION_CENTER.lon - LNG_SPAN,
  minLat: REGION_CENTER.lat - LAT_SPAN,
  maxLng: REGION_CENTER.lon + LNG_SPAN,
  maxLat: REGION_CENTER.lat + LAT_SPAN,
};

/** How far the maps can be panned: the region box with a margin, as [[west, south], [east, north]]. */
export const REGION_MAP_BOUNDS: [[number, number], [number, number]] = [
  [REGION_BBOX.minLng - LNG_SPAN / 2, REGION_BBOX.minLat - LAT_SPAN / 2],
  [REGION_BBOX.maxLng + LNG_SPAN / 2, REGION_BBOX.maxLat + LAT_SPAN / 2],
];
