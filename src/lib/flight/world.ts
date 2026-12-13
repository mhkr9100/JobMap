import * as THREE from "three";
import { BUILDINGS_ATTRIBUTION, createBuildingStreamer, type BuildingStats } from "./buildingStreamer";
import { ORIGIN, fromLocal, lat2tile, lon2tile, tile2lat, tile2lon, toLocal } from "./geo";
import { ESRI_IMAGERY, ESRI_STREETS, mapboxImagery, probeImagery, type ImageryProvider } from "./imagery";
import { ILLUSTRATED_ATTRIBUTION, createIllustratedGround } from "./illustratedGround";

/**
 * Local world frame used by the whole game:
 *   +X = east, +Y = up, -Z = north (metres), origin = the region centre (see ./geo).
 * (The math lives in ./geo so it can run without three.js; re-exported here for the game code.)
 */
export { ORIGIN, toLocal, fromLocal };
/**
 * Approx. ellipsoid height of the Mississippi riverfront at St. Louis (orthometric ~130 m, geoid ~ -31 m).
 * Only used with Google 3D Tiles; another city needs its own ground height here.
 */
const ORIGIN_ELLIPSOID_HEIGHT = 100;

/**
 * What the ground is painted with: the illustrated map drawn from vector tiles (default),
 * the Esri street map, or satellite photos.
 */
export type GroundStyle = "illustrated" | "map" | "satellite";
export const GROUND_STYLES: GroundStyle[] = ["illustrated", "satellite", "map"];

export interface World {
  /** Human readable map source, e.g. "Google Photorealistic 3D". */
  label: string;
  attribution: string;
  object: THREE.Object3D;
  /** Meshes that the plane can crash into (raycast targets). */
  colliders: THREE.Object3D[];
  /** Height of flat ground when nothing else is hit. */
  baseGround: number | null;
  update(camera: THREE.PerspectiveCamera, renderer: THREE.WebGLRenderer, focus: THREE.Vector3): void;
  dispose(): void;
  /** Switch between the illustrated map, the street map and satellite photos (tile worlds only). */
  setGroundStyle?(style: GroundStyle): void;
  /** 0 = day, 1 = night: lit windows (tile worlds only). */
  setNight?(night: number): void;
  /** Streaming diagnostics (satellite world only): building tiles/triangles and per-frame build cost. */
  stats?(): WorldStats;
}

export interface WorldStats extends BuildingStats {
  /** Imagery provider in use, or null while the Mapbox token is still being checked. */
  imagery: ImageryProvider["id"] | "illustrated" | null;
}

// ---------------------------------------------------------------------------
// Google Photorealistic 3D Tiles (optional, needs NEXT_PUBLIC_GOOGLE_MAPS_API_KEY)
// ---------------------------------------------------------------------------

export async function createGoogleWorld(
  apiKey: string,
  camera: THREE.PerspectiveCamera,
  renderer: THREE.WebGLRenderer,
): Promise<World> {
  const { TilesRenderer } = await import("3d-tiles-renderer");
  const { GoogleCloudAuthPlugin, ReorientationPlugin, TilesFadePlugin, GLTFExtensionsPlugin, TileCompressionPlugin } =
    await import("3d-tiles-renderer/plugins");
  const { DRACOLoader } = await import("three/examples/jsm/loaders/DRACOLoader.js");

  const draco = new DRACOLoader().setDecoderPath("https://www.gstatic.com/draco/versioned/decoders/1.5.7/");
  const tiles = new TilesRenderer();
  tiles.registerPlugin(new GoogleCloudAuthPlugin({ apiToken: apiKey, autoRefreshToken: true }));
  tiles.registerPlugin(new GLTFExtensionsPlugin({ dracoLoader: draco }));
  tiles.registerPlugin(new TileCompressionPlugin());
  tiles.registerPlugin(new TilesFadePlugin());
  tiles.registerPlugin(
    new ReorientationPlugin({
      lat: (ORIGIN.lat * Math.PI) / 180,
      lon: (ORIGIN.lon * Math.PI) / 180,
      height: ORIGIN_ELLIPSOID_HEIGHT,
      recenter: true,
    }),
  );
  tiles.errorTarget = 12;
  tiles.setCamera(camera);
  tiles.setResolutionFromRenderer(camera, renderer);

  // The reorientation plugin yields +X west / +Z north; rotate 180° to get +X east / -Z north.
  const holder = new THREE.Group();
  holder.rotation.y = Math.PI;
  holder.add(tiles.group);

  return {
    label: "Google Photorealistic 3D",
    attribution: "Map data © Google",
    object: holder,
    colliders: [tiles.group],
    baseGround: null,
    update(cam, r) {
      tiles.setResolutionFromRenderer(cam, r);
      cam.updateMatrixWorld();
      tiles.update();
    },
    dispose() {
      tiles.dispose();
      draco.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// Fallback: satellite imagery ground (Mapbox, or keyless Esri) + streamed OSM buildings
// ---------------------------------------------------------------------------

interface GroundTile {
  mesh: THREE.Mesh;
  material: THREE.MeshLambertMaterial;
  z: number;
  x: number;
  y: number;
  /** Texture request issued (tiles made before the provider is known wait). */
  requested: boolean;
  disposed: boolean;
  /** Cancels a queued illustrated drawing. */
  cancel?: () => void;
}

interface TileLayer {
  zoom: number;
  radius: number;
  y: number;
  tiles: Map<string, GroundTile>;
  centerKey: string;
}

export function createSatelliteWorld(
  mapboxToken: string,
  renderer: THREE.WebGLRenderer,
  initialStyle: GroundStyle = "illustrated",
): World {
  const root = new THREE.Group();
  const loader = new THREE.TextureLoader();
  loader.setCrossOrigin("anonymous");
  const anisotropy = renderer.capabilities.getMaxAnisotropy();
  const abort = new AbortController();
  let disposed = false;

  const layers: TileLayer[] = [
    { zoom: 12, radius: 2, y: -1.2, tiles: new Map(), centerKey: "" },
    { zoom: 14, radius: 3, y: -0.6, tiles: new Map(), centerKey: "" },
    { zoom: 16, radius: 4, y: 0, tiles: new Map(), centerKey: "" },
    // Sharp enough to read street names when flying low.
    { zoom: 17, radius: 3, y: 0.5, tiles: new Map(), centerKey: "" },
  ];

  // ---- Ground source: the street map, or satellite photos (Mapbox if its token really works, else keyless Esri) ----
  const mapbox = mapboxToken ? mapboxImagery(mapboxToken) : null;
  let style = initialStyle;
  /** Bumped on every style switch so late tiles of the previous style are dropped. */
  let epoch = 0;
  /** Null until the Mapbox token has been probed; satellite tiles wait meanwhile. */
  let satellite: ImageryProvider | null = mapbox ? null : ESRI_IMAGERY;
  let mapboxUsable = false;
  const current = (): ImageryProvider | null => (style === "map" ? ESRI_STREETS : style === "satellite" ? satellite : null);
  const illustrated = createIllustratedGround();
  /** Providers that actually delivered a texture (per-tile fallback can mix them). */
  const delivered = new Set<ImageryProvider>();

  /** HUD text for what is really on screen: the providers that delivered tiles, else the chosen one. */
  const describe = () => {
    if (style === "illustrated") {
      world.label = "Illustrated map + OSM buildings";
      world.attribution = `${ILLUSTRATED_ATTRIBUTION} · ${BUILDINGS_ATTRIBUTION}`;
      return;
    }
    const provider = current();
    const used = [...delivered].sort((a, b) => Number(b === provider) - Number(a === provider));
    const sources = used.length ? used : provider ? [provider] : [];
    world.label = `${sources.length ? sources.map((p) => p.label).join(" / ") : "Satellite imagery"} + OSM buildings`;
    world.attribution = [...sources.map((p) => p.attribution), BUILDINGS_ATTRIBUTION].join(" · ");
  };

  /** The provider to retry a failed tile on, if there is a usable one. */
  const alternate = (p: ImageryProvider) =>
    p === ESRI_STREETS ? null : p !== ESRI_IMAGERY ? ESRI_IMAGERY : mapboxUsable ? mapbox : null;

  const requestTexture = (tile: GroundTile, from: ImageryProvider, retried: boolean) => {
    tile.requested = true;
    const requestedIn = epoch;
    loader.load(
      from.url(tile.z, tile.x, tile.y),
      (texture) => {
        if (tile.disposed || requestedIn !== epoch) return texture.dispose();
        applyTexture(tile, texture);
        if (!delivered.has(from)) {
          delivered.add(from);
          describe();
        }
      },
      undefined,
      () => {
        if (tile.disposed || retried || requestedIn !== epoch) return;
        // One retry: on the other provider, or (when there is none) the same one a little later.
        const other = alternate(from);
        if (other) requestTexture(tile, other, true);
        else
          setTimeout(() => {
            if (!tile.disposed && requestedIn === epoch) requestTexture(tile, from, true);
          }, 2000);
      },
    );
  };

  const applyTexture = (tile: GroundTile, texture: THREE.Texture) => {
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = anisotropy;
    tile.material.map?.dispose();
    tile.material.map = texture;
    tile.material.color.set(0xffffff);
    tile.material.needsUpdate = true;
  };

  /** Ask for the tile's picture in the current style. */
  const requestGround = (tile: GroundTile) => {
    tile.cancel?.();
    tile.cancel = undefined;
    if (style !== "illustrated") {
      const provider = current();
      if (provider) requestTexture(tile, provider, false);
      return;
    }
    tile.requested = true;
    const requestedIn = epoch;
    tile.cancel = illustrated.request(tile.z, tile.x, tile.y, tile.z <= 12 ? 256 : 512, (image) => {
      if (!image) return;
      if (tile.disposed || requestedIn !== epoch) {
        if ("close" in image) image.close();
        return;
      }
      const texture = new THREE.Texture(image as TexImageSource as HTMLCanvasElement);
      // ImageBitmaps arrive already flipped (see illustratedGround); a plain canvas is flipped on upload.
      texture.flipY = !("close" in image);
      texture.needsUpdate = true;
      if ("close" in image) texture.onUpdate = () => image.close();
      applyTexture(tile, texture);
    });
  };

  const makeTile = (z: number, x: number, y: number, height: number): GroundTile => {
    const west = tile2lon(x, z);
    const east = tile2lon(x + 1, z);
    const north = tile2lat(y, z);
    const south = tile2lat(y + 1, z);
    const nw = toLocal(north, west);
    const se = toLocal(south, east);
    const w = se.x - nw.x;
    const d = se.z - nw.z;
    const geo = new THREE.PlaneGeometry(w, d);
    geo.rotateX(-Math.PI / 2);
    const material = new THREE.MeshLambertMaterial({ color: style === "illustrated" ? 0xefe2c4 : 0x6b7f5a });
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.set(nw.x + w / 2, height, nw.z + d / 2);
    mesh.receiveShadow = true;
    const tile: GroundTile = { mesh, material, z, x, y, requested: false, disposed: false };
    requestGround(tile);
    return tile;
  };

  const disposeTile = (tile: GroundTile) => {
    tile.disposed = true;
    tile.cancel?.();
    root.remove(tile.mesh);
    tile.mesh.geometry.dispose();
    tile.material.map?.dispose();
    tile.material.dispose();
  };

  const updateLayer = (layer: TileLayer, focus: THREE.Vector3) => {
    const { lat, lon } = fromLocal(focus.x, focus.z);
    const cx = Math.floor(lon2tile(lon, layer.zoom));
    const cy = Math.floor(lat2tile(lat, layer.zoom));
    const key = `${cx}/${cy}`;
    if (key === layer.centerKey) return;
    layer.centerKey = key;
    const wanted = new Set<string>();
    for (let dx = -layer.radius; dx <= layer.radius; dx++) {
      for (let dy = -layer.radius; dy <= layer.radius; dy++) {
        const x = cx + dx;
        const y = cy + dy;
        const k = `${x}/${y}`;
        wanted.add(k);
        if (!layer.tiles.has(k)) {
          const tile = makeTile(layer.zoom, x, y, layer.y);
          layer.tiles.set(k, tile);
          root.add(tile.mesh);
        }
      }
    }
    for (const [k, tile] of layer.tiles) {
      if (!wanted.has(k)) {
        disposeTile(tile);
        layer.tiles.delete(k);
      }
    }
  };

  // ---- OpenStreetMap buildings, streamed around the plane (extruded, one merged mesh per tile) ----
  const buildings = createBuildingStreamer();
  root.add(buildings.group, buildings.trees);

  const world: World = {
    label: "",
    attribution: "",
    object: root,
    colliders: [buildings.group],
    baseGround: 0,
    update(_camera, _renderer, focus) {
      for (const layer of layers) updateLayer(layer, focus);
      buildings.update(focus);
      illustrated.pump(performance.now() + 4);
    },
    dispose() {
      disposed = true;
      abort.abort();
      for (const layer of layers) for (const tile of layer.tiles.values()) disposeTile(tile);
      buildings.dispose();
      illustrated.dispose();
    },
    setGroundStyle(next) {
      if (next === style) return;
      style = next;
      epoch++;
      delivered.clear();
      // Tiles keep their old picture until the new one arrives, so the ground never flashes blank.
      // Nearest layers first, so the ground under the plane changes first.
      for (const layer of [...layers].reverse()) {
        for (const tile of layer.tiles.values()) {
          tile.requested = false;
          requestGround(tile);
        }
      }
      describe();
    },
    setNight: (night) => buildings.setNight(night),
    stats: () => ({ ...buildings.stats(), imagery: style === "illustrated" ? "illustrated" : (current()?.id ?? null) }),
  };
  describe();

  if (mapbox) {
    // One request decides it: a dead/invalid token (401/403) or an unreachable API means Esri.
    void probeImagery(mapbox, abort.signal).then((ok) => {
      if (disposed) return;
      mapboxUsable = ok;
      satellite = ok ? mapbox : ESRI_IMAGERY;
      if (!ok) console.warn("Mapbox satellite imagery unavailable (invalid token?), using Esri World Imagery");
      describe();
      // Satellite tiles created while the probe was in flight now get their imagery from the right provider.
      for (const layer of layers) {
        for (const tile of layer.tiles.values()) if (!tile.requested) requestGround(tile);
      }
    });
  }

  return world;
}
