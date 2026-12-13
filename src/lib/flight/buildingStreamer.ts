import * as THREE from "three";
import { fromLocal, lat2tile, lon2tile, tileToLocal } from "./geo";
import { scatterTrees, type TreeTileData } from "./trees";
import { BUILDING_ZOOM, createBuildingTileBuilder, raycastBuildingTile, type BuildingTileBuilder, type BuildingTileData } from "./vectorBuildings";

/**
 * Streams extruded OpenStreetMap buildings around the plane from OpenFreeMap vector tiles
 * (free, keyless): nearest tiles first, one merged mesh per z14 tile.
 */

/** TileJSON; its `tiles[0]` is the versioned URL template (the version changes weekly). */
const TILEJSON_URL = "https://tiles.openfreemap.org/planet";
export const BUILDINGS_ATTRIBUTION = "Buildings © OpenMapTiles © OpenStreetMap contributors";

/**
 * Tiles whose centre is within this distance of the plane get loaded (~56 tiles; fog swallows
 * detail beyond). Around downtown that is ~0.9M triangles, the densest it gets in the metro.
 */
const LOAD_RADIUS = 8000;
/** ...and they are only dropped again beyond this factor of it, so circling near a tile edge doesn't thrash. */
const DROP_FACTOR = 1.25;
/** Resident triangle cap: the farthest tiles are skipped once nearer ones add up to this. */
const TRIANGLE_BUDGET = 1_500_000;
/** Out-of-range tiles kept (hidden) so turning around doesn't refetch/rebuild them. */
const CACHE_SIZE = 24;
const MAX_FETCHES = 6;
const MAX_RETRIES = 2;
/**
 * Decode/extrude time per frame. A slice overshoots by at most one unit of work (one footprint,
 * or decoding one feature: usually microseconds, ~4 ms worst case measured cold), so frames stay under ~8 ms.
 */
const FRAME_BUDGET_MS = 3;
/** Re-plan the wanted tile set after the plane moved this far. */
const REPLAN_DISTANCE = 150;

type TileState = "queued" | "fetching" | "fetched" | "building" | "ready" | "empty" | "failed";

interface Tile {
  key: string;
  x: number;
  y: number;
  state: TileState;
  abort?: AbortController;
  buffer?: ArrayBuffer;
  mesh?: THREE.Mesh;
  trees?: THREE.InstancedMesh;
  /** Distance from the plane when last planned (m). */
  distance: number;
  triangles: number;
  buildings: number;
  attempts: number;
  retryAt: number;
}

export interface BuildingStats {
  /** Tiles currently in the scene / in the hidden cache / still to fetch or build. */
  tiles: number;
  cached: number;
  pending: number;
  triangles: number;
  buildings: number;
  /** Worst and latest per-frame decode+extrude time (ms). */
  maxSliceMs: number;
  lastSliceMs: number;
}

export interface BuildingStreamer {
  /** Parent of the tile meshes; a valid raycast target (crash / ground-height checks). */
  group: THREE.Group;
  /** 0 = daylight, 1 = night: how many windows glow and how brightly. */
  setNight(night: number): void;
  /** Trees in parks and woods near the plane (not a collider). */
  trees: THREE.Group;
  update(focus: THREE.Vector3): void;
  stats(): BuildingStats;
  dispose(): void;
}

function createTileMesh(data: BuildingTileData, material: THREE.Material): THREE.Mesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(data.colors, 3, true));
  geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
  // Known exactly from the extrusion: tight bounds keep frustum culling and far raycasts cheap.
  const b = data.bounds;
  geometry.boundingBox = new THREE.Box3(new THREE.Vector3(b[0], b[1], b[2]), new THREE.Vector3(b[3], b[4], b[5]));
  geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());

  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(data.center.x, 0, data.center.z);
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  // The sun's shadow camera only covers 80 m around the plane: casting from a whole merged tile
  // would re-render ~10-40k triangles per overlapped tile into the shadow map every frame for
  // shadows that are almost never on screen. Receiving is free and puts the plane's shadow on roofs.
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  // three's Mesh.raycast would test every triangle of the tile under the plane on each ray;
  // the per-building boxes cut that down to a handful. (The mesh is only ever translated.)
  mesh.raycast = (raycaster, intersects) => {
    const m = mesh.matrixWorld.elements;
    const { origin, direction } = raycaster.ray;
    const distance = raycastBuildingTile(
      data,
      origin.x - m[12],
      origin.y - m[13],
      origin.z - m[14],
      direction.x,
      direction.y,
      direction.z,
      raycaster.near,
      raycaster.far,
    );
    if (distance === Infinity) return;
    intersects.push({ distance, point: raycaster.ray.at(distance, new THREE.Vector3()), object: mesh });
  };
  return mesh;
}

/**
 * Flat-shaded Lambert with a procedural window grid on the walls: glass tinted from the wall
 * colour by day; at dusk and night a share of the windows glows warm. Wall direction and
 * height come from the world position, so the merged tile meshes need no extra attributes.
 */
function createBuildingMaterial() {
  const uniforms = { uNight: { value: 0 } };
  const material = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true, vertexColors: true });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = uniforms.uNight;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vWPos;")
      .replace("#include <project_vertex>", "#include <project_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;");
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vWPos;
uniform float uNight;
float jmHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }`,
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
float jmLit = 0.0;
{
  vec3 wN = normalize(cross(dFdx(vWPos), dFdy(vWPos)));
  float wall = 1.0 - smoothstep(0.25, 0.55, abs(wN.y));
  vec2 tangent = normalize(vec2(-wN.z, wN.x) + 1e-6);
  float along = dot(vWPos.xz, tangent);
  vec2 cell = vec2(along / 3.3, (vWPos.y - 0.6) / 3.5);
  vec2 f = fract(cell);
  // Antialiased window box: edges blur over one pixel's worth of cell.
  vec2 fw2 = max(fwidth(cell), vec2(1e-4));
  vec2 lo = smoothstep(vec2(0.2, 0.28) - fw2, vec2(0.2, 0.28) + fw2, f);
  vec2 hi = 1.0 - smoothstep(vec2(0.8, 0.82) - fw2, vec2(0.8, 0.82) + fw2, f);
  float win = lo.x * lo.y * hi.x * hi.y;
  // Fade the grid out where it would shimmer (far away / grazing angles).
  float fw = max(fw2.x, fw2.y);
  win *= wall * (1.0 - smoothstep(0.1, 0.3, fw)) * step(3.2, vWPos.y);
  float h = jmHash(floor(cell) + floor(vWPos.xz / 40.0));
  vec3 glass = mix(vec3(0.42, 0.52, 0.66), vec3(0.62, 0.74, 0.86), h);
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.35 + glass * 0.55, win * 0.8);
  jmLit = win * step(0.5 - 0.25 * uNight, h);
  // Roofs a touch lighter, so the skyline reads as blocks in the warm light.
  diffuseColor.rgb *= 1.0 + 0.08 * smoothstep(0.6, 0.9, wN.y);
  // Night: walls darken a little more than the lights do.
  diffuseColor.rgb *= 1.0 - 0.35 * uNight * (1.0 - win);
}`,
      )
      .replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
totalEmissiveRadiance += vec3(1.0, 0.76, 0.42) * jmLit * uNight * 1.35;`,
      );
  };
  material.customProgramCacheKey = () => "jobmap-buildings-v2";
  return { material, uniforms };
}

/** Trees are only planted on tiles this close to the plane when they are built. */
const TREE_RADIUS = 3800;
const TREE_GREENS = [0x6fae4e, 0x5e9f48, 0x86bd58, 0x4f8f43, 0x9ccb62, 0x77b36b].map((c) => new THREE.Color(c));

/** One low-poly tree (trunk + faceted crown) with vertex colours; instances tint the crown green. */
function createTreeGeometry(): THREE.BufferGeometry {
  const trunk = new THREE.CylinderGeometry(0.28, 0.4, 3.2, 5, 1, true).translate(0, 1.6, 0).toNonIndexed();
  const crown = new THREE.IcosahedronGeometry(2.6, 0).scale(1, 1.25, 1).translate(0, 5.4, 0).toNonIndexed();
  const paint = (geo: THREE.BufferGeometry, r: number, g: number, b: number) => {
    const count = geo.getAttribute("position").count;
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) colors.set([r, g, b], i * 3);
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.deleteAttribute("uv");
    geo.deleteAttribute("normal");
  };
  // The trunk is darkened so that the green instance tint leaves it brown.
  paint(trunk, 0.55, 0.36, 0.26);
  paint(crown, 1, 1, 1);
  const positions = new Float32Array([...trunk.getAttribute("position").array, ...crown.getAttribute("position").array]);
  const colors = new Float32Array([...trunk.getAttribute("color").array, ...crown.getAttribute("color").array]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  trunk.dispose();
  crown.dispose();
  return geo;
}

function createTreeMesh(data: TreeTileData, geometry: THREE.BufferGeometry, material: THREE.Material): THREE.InstancedMesh {
  const mesh = new THREE.InstancedMesh(geometry, material, data.count);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const color = new THREE.Color();
  for (let i = 0; i < data.count; i++) {
    const [x, z, size, pick] = data.trees.subarray(i * 4, i * 4 + 4);
    q.setFromAxisAngle(up, pick * Math.PI * 2);
    m.compose(new THREE.Vector3(x, 0, z), q, new THREE.Vector3(size, size * (0.9 + pick * 0.3), size));
    mesh.setMatrixAt(i, m);
    // Trunk vertices stay brown-ish: the tint is mixed toward white for them by their darker vertex colour.
    mesh.setColorAt(i, color.copy(TREE_GREENS[Math.floor(pick * TREE_GREENS.length) % TREE_GREENS.length]));
  }
  mesh.position.set(data.center.x, 0, data.center.z);
  mesh.updateMatrix();
  mesh.matrixAutoUpdate = false;
  mesh.computeBoundingSphere();
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.raycast = () => {};
  return mesh;
}

export interface BuildingStreamerOptions {
  /** Metres; defaults to 8 km. */
  loadRadius?: number;
  /** Defaults to 1.5M resident triangles. */
  triangleBudget?: number;
}

export function createBuildingStreamer(options: BuildingStreamerOptions = {}): BuildingStreamer {
  const loadRadius = options.loadRadius ?? LOAD_RADIUS;
  const dropRadius = loadRadius * DROP_FACTOR;
  const triangleBudget = options.triangleBudget ?? TRIANGLE_BUDGET;
  const group = new THREE.Group();
  // The vertex colours carry each building's palette colour and a darker base; the shader adds windows.
  const { material, uniforms } = createBuildingMaterial();
  const treeGroup = new THREE.Group();
  const treeGeometry = createTreeGeometry();
  const treeMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true, flatShading: true });
  const abort = new AbortController();
  let disposed = false;

  let template: string | null = null;
  const loadTemplate = async (attempt: number) => {
    try {
      const res = await fetch(TILEJSON_URL, { signal: abort.signal });
      if (!res.ok) throw new Error(`tilejson ${res.status}`);
      const url = ((await res.json()) as { tiles?: unknown[] }).tiles?.[0];
      if (typeof url !== "string" || !/^https:\/\/.*\{z\}.*\{x\}.*\{y\}/.test(url)) throw new Error("tilejson without tiles");
      template = url;
    } catch {
      // Buildings are optional decoration: retry a few times, then fly without them.
      if (!disposed && attempt < 3) setTimeout(() => void loadTemplate(attempt + 1), 2000 * (attempt + 1));
    }
  };
  void loadTemplate(0);

  /** Tiles we want right now, by key, and the same tiles nearest-first. */
  const tiles = new Map<string, Tile>();
  let order: Tile[] = [];
  /** Finished tiles that fell out of range, oldest first. */
  const cache = new Map<string, Tile>();
  let fetching = 0;
  let job: { tile: Tile; builder: BuildingTileBuilder; done: boolean } | null = null;
  let residentTriangles = 0;
  let residentBuildings = 0;
  let maxSliceMs = 0;
  let lastSliceMs = 0;
  let dirty = true;
  const plannedAt = new THREE.Vector2(Infinity, Infinity);

  const show = (tile: Tile) => {
    if (tile.trees) treeGroup.add(tile.trees);
    if (!tile.mesh) return;
    group.add(tile.mesh);
    tile.mesh.updateMatrixWorld(true);
    residentTriangles += tile.triangles;
    residentBuildings += tile.buildings;
  };

  const hide = (tile: Tile) => {
    if (tile.trees) treeGroup.remove(tile.trees);
    if (!tile.mesh) return;
    group.remove(tile.mesh);
    residentTriangles -= tile.triangles;
    residentBuildings -= tile.buildings;
  };

  /** A tile left the wanted set: cancel whatever is in flight, park finished meshes in the cache. */
  const release = (tile: Tile) => {
    tile.abort?.abort();
    tile.buffer = undefined;
    if (job?.tile === tile) job = null;
    if (tile.state !== "ready" && tile.state !== "empty") return;
    hide(tile);
    cache.set(tile.key, tile);
    while (cache.size > CACHE_SIZE) {
      const [oldestKey, oldest] = cache.entries().next().value as [string, Tile];
      cache.delete(oldestKey);
      oldest.mesh?.geometry.dispose();
      oldest.trees?.dispose();
    }
  };

  /** Recomputes the wanted set around the plane, nearest first, within the triangle budget. */
  const plan = (focus: THREE.Vector3) => {
    const { lat, lon } = fromLocal(focus.x, focus.z);
    const cx = Math.floor(lon2tile(lon, BUILDING_ZOOM));
    const cy = Math.floor(lat2tile(lat, BUILDING_ZOOM));
    const a = tileToLocal(cx, cy, BUILDING_ZOOM);
    const b = tileToLocal(cx + 1, cy + 1, BUILDING_ZOOM);
    const reach = Math.ceil(dropRadius / Math.min(b.x - a.x, b.z - a.z)) + 1;

    const candidates: { key: string; x: number; y: number; distance: number }[] = [];
    for (let x = cx - reach; x <= cx + reach; x++) {
      for (let y = cy - reach; y <= cy + reach; y++) {
        const c = tileToLocal(x + 0.5, y + 0.5, BUILDING_ZOOM);
        const distance = Math.hypot(c.x - focus.x, c.z - focus.z);
        if (distance <= dropRadius) candidates.push({ key: `${x}/${y}`, x, y, distance });
      }
    }
    candidates.sort((p, q) => p.distance - q.distance);

    const next = new Map<string, Tile>();
    order = [];
    let triangles = 0;
    for (const c of candidates) {
      if (triangles >= triangleBudget) break;
      let tile = tiles.get(c.key);
      // Hysteresis: new tiles only inside the load radius, known ones stay until the drop radius.
      if (!tile && c.distance > loadRadius) continue;
      if (!tile) {
        tile = cache.get(c.key);
        if (tile) {
          cache.delete(c.key);
          show(tile);
        } else {
          tile = { key: c.key, x: c.x, y: c.y, state: "queued", distance: c.distance, triangles: 0, buildings: 0, attempts: 0, retryAt: 0 };
        }
      }
      tile.distance = c.distance;
      next.set(c.key, tile);
      order.push(tile);
      triangles += tile.triangles;
    }
    for (const [key, tile] of tiles) if (!next.has(key)) release(tile);
    tiles.clear();
    for (const [key, tile] of next) tiles.set(key, tile);
  };

  const startFetch = (tile: Tile, url: string) => {
    const ctrl = new AbortController();
    tile.abort = ctrl;
    tile.state = "fetching";
    fetching++;
    fetch(url, { signal: ctrl.signal })
      .then((res) => {
        // OpenFreeMap answers 404/204 for tiles without any data (open water).
        if (res.status === 404 || res.status === 204) return null;
        if (!res.ok) throw new Error(`building tile ${res.status}`);
        return res.arrayBuffer();
      })
      .then((buffer) => {
        if (ctrl.signal.aborted) return;
        if (buffer && buffer.byteLength > 0) {
          tile.buffer = buffer;
          tile.state = "fetched";
        } else {
          tile.state = "empty";
        }
      })
      .catch(() => {
        if (ctrl.signal.aborted) return; // released; a fresh Tile is made if it is wanted again
        tile.attempts++;
        tile.state = tile.attempts > MAX_RETRIES ? "failed" : "queued";
        tile.retryAt = performance.now() + 1500 * tile.attempts;
      })
      .finally(() => {
        fetching--;
        tile.abort = undefined;
      });
  };

  /** Decodes + extrudes fetched tiles, nearest first, until the frame's deadline. */
  const build = (deadline: number) => {
    while (performance.now() < deadline) {
      if (!job) {
        const tile = order.find((t) => t.state === "fetched");
        if (!tile?.buffer) return;
        job = { tile, builder: createBuildingTileBuilder(tile.buffer, BUILDING_ZOOM, tile.x, tile.y), done: false };
        if (tile.distance < TREE_RADIUS) {
          try {
            const trees = scatterTrees(tile.buffer, BUILDING_ZOOM, tile.x, tile.y);
            if (trees) tile.trees = createTreeMesh(trees, treeGeometry, treeMaterial);
          } catch {
            // Trees are decoration: a tile that fails to scatter just has none.
          }
        }
        tile.buffer = undefined;
        tile.state = "building";
      }
      if (!job.done) {
        job.done = job.builder.step(deadline);
        // Packing the typed arrays + making the mesh (~1 ms) is its own unit: next frame if we are out of time.
        if (!job.done || performance.now() >= deadline) return;
      }
      const { tile, builder } = job;
      job = null;
      const data = builder.finish();
      if (data) {
        tile.mesh = createTileMesh(data, material);
        tile.triangles = data.triangleCount;
        tile.buildings = data.buildingCount;
        tile.state = "ready";
        show(tile);
        dirty = true; // the triangle budget may now cut off the far end
      } else {
        tile.state = "empty";
        if (tile.trees) treeGroup.add(tile.trees);
      }
    }
  };

  return {
    group,
    trees: treeGroup,
    setNight(night) {
      uniforms.uNight.value = night;
    },
    update(focus) {
      if (disposed) return;
      if (dirty || Math.hypot(focus.x - plannedAt.x, focus.z - plannedAt.y) > REPLAN_DISTANCE) {
        dirty = false;
        plannedAt.set(focus.x, focus.z);
        plan(focus);
      }
      if (template && fetching < MAX_FETCHES) {
        const now = performance.now();
        for (const tile of order) {
          if (fetching >= MAX_FETCHES) break;
          if (tile.state !== "queued" || now < tile.retryAt) continue;
          startFetch(tile, template.replace("{z}", `${BUILDING_ZOOM}`).replace("{x}", `${tile.x}`).replace("{y}", `${tile.y}`));
        }
      }
      const start = performance.now();
      build(start + FRAME_BUDGET_MS);
      lastSliceMs = performance.now() - start;
      if (lastSliceMs > maxSliceMs) maxSliceMs = lastSliceMs;
    },
    stats() {
      let pending = 0;
      for (const tile of order) if (tile.state === "queued" || tile.state === "fetching" || tile.state === "fetched" || tile.state === "building") pending++;
      return {
        tiles: group.children.length,
        cached: cache.size,
        pending,
        triangles: residentTriangles,
        buildings: residentBuildings,
        maxSliceMs,
        lastSliceMs,
      };
    },
    dispose() {
      disposed = true;
      abort.abort();
      job = null;
      for (const tile of tiles.values()) {
        tile.abort?.abort();
        tile.mesh?.geometry.dispose();
        tile.trees?.dispose();
      }
      for (const tile of cache.values()) {
        tile.mesh?.geometry.dispose();
        tile.trees?.dispose();
      }
      treeGroup.clear();
      treeGeometry.dispose();
      treeMaterial.dispose();
      tiles.clear();
      cache.clear();
      order = [];
      group.clear();
      material.dispose();
    },
  };
}
