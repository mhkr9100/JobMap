import { ORIGIN, lat2tile, lon2tile } from "./geo";

/**
 * Satellite imagery sources for the ground tiles. Pure fetch/URL logic (no three.js)
 * so the provider probe can be exercised from Node.
 */
export interface ImageryProvider {
  id: "mapbox" | "esri" | "esri-streets";
  /** Short name for the HUD, e.g. "Esri World Imagery". */
  label: string;
  attribution: string;
  url(z: number, x: number, y: number): string;
}

/** Keyless fallback. NOTE the path order is {z}/{y}/{x}. */
export const ESRI_IMAGERY: ImageryProvider = {
  id: "esri",
  label: "Esri World Imagery",
  attribution: "Imagery © Esri, Maxar, Earthstar Geographics",
  url: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
};

/** Keyless street map (roads, water, parks, place names): much easier to read from the air than photos. */
export const ESRI_STREETS: ImageryProvider = {
  id: "esri-streets",
  label: "Esri street map",
  attribution: "Map © Esri, TomTom, Garmin, © OpenStreetMap contributors",
  url: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`,
};

export function mapboxImagery(token: string): ImageryProvider {
  return {
    id: "mapbox",
    label: "Mapbox satellite",
    attribution: "Imagery © Mapbox",
    url: (z, x, y) => `https://api.mapbox.com/v4/mapbox.satellite/${z}/${x}/${y}@2x.jpg90?access_token=${token}`,
  };
}

/** The z12 tile over the region centre: one request of it tells us whether a provider (i.e. its token) works. */
export const PROBE_TILE = {
  z: 12,
  x: Math.floor(lon2tile(ORIGIN.lon, 12)),
  y: Math.floor(lat2tile(ORIGIN.lat, 12)),
};

/**
 * Fetches a single tile from the provider. Resolves false on any HTTP error (401/403 for a
 * dead token), a non-image response, a network/CORS error, a timeout or an abort.
 */
export async function probeImagery(provider: ImageryProvider, signal?: AbortSignal, timeoutMs = 6000): Promise<boolean> {
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  const timer = setTimeout(cancel, timeoutMs);
  signal?.addEventListener("abort", cancel);
  try {
    if (signal?.aborted) return false;
    const res = await fetch(provider.url(PROBE_TILE.z, PROBE_TILE.x, PROBE_TILE.y), { signal: ctrl.signal });
    const isImage = (res.headers.get("content-type") ?? "").startsWith("image/");
    // Only the status matters; don't hold the connection for the body.
    void res.body?.cancel().catch(() => {});
    return res.ok && isImage;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

/**
 * Picks the imagery source: Mapbox when a token is given and it really serves tiles,
 * otherwise keyless Esri World Imagery.
 */
export async function pickImagery(mapboxToken: string, signal?: AbortSignal): Promise<ImageryProvider> {
  if (!mapboxToken) return ESRI_IMAGERY;
  const mapbox = mapboxImagery(mapboxToken);
  return (await probeImagery(mapbox, signal)) ? mapbox : ESRI_IMAGERY;
}
