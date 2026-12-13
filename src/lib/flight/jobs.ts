import * as THREE from "three";
import type { Job } from "@/types";
import { getJobApplicationLink } from "@/lib/jobs";
import { isNewJob } from "@/lib/jobFilters";
import { groupJobPlaces, matchesQuery, placeName, placeSubtitle, type JobCompany, type JobPlace } from "@/lib/places";

export type { JobCompany, JobPlace };

/**
 * Job pointers for the flight game. Every hiring workplace gets a light beam
 * with an orb on top that is visible from far away; when the plane gets close
 * the orb pops into a clickable DOM pointer (logo, company, first job title).
 * Flying low over a workplace marks it as visited.
 * DOM text is set with textContent only — names and titles come from scraped data.
 */

const BADGE_ALT = 120; // m above the flat ground; clears all but a few downtown towers
const AREA_ALT = 230; // city-level listings float higher, like a blimp over the area
const AREA_RING_RADIUS = 450;
const REVEAL_RADIUS = 2600;
const HIDE_RADIUS = 3300;
const MAX_BADGES = 30;
const KEEP_BADGES = 38; // hysteresis so pointers at the cut-off do not flicker
const COLLECT_RADIUS = 220;
const COLLECT_MAX_ALT = 700;
const STATUS_INTERVAL = 0.2;
/** The nearest few pointers open into boards listing the actual postings. */
const BOARD_RADIUS = 1000;
const MAX_BOARDS = 3;
const BOARD_ROWS = 3;

const COLORS = {
  new: new THREE.Color(0x3b82f6),
  area: new THREE.Color(0xa855f7),
  collected: new THREE.Color(0xf59e0b),
  target: new THREE.Color(0x22d3ee),
};

export interface NearbyPlace {
  id: string;
  name: string;
  jobs: number;
  distance: number;
  /** Degrees relative to the plane's heading; 0 = dead ahead, + = right. */
  bearing: number;
  kind: JobPlace["kind"];
  collected: boolean;
}

/** What the 2D map needs to draw one place. */
export interface PlaceSummary {
  id: string;
  name: string;
  subtitle: string;
  lngLat: [number, number];
  jobs: number;
  kind: JobPlace["kind"];
}

export interface JobStatus {
  totalJobs: number;
  totalPlaces: number;
  nearby: NearbyPlace[];
  collected: number;
  target: NearbyPlace | null;
}

export type JobEvent =
  | { type: "places"; places: PlaceSummary[] }
  | { type: "status"; status: JobStatus }
  | { type: "collect"; place: JobPlace; matches: Job[] }
  | { type: "select"; place: JobPlace | null; matches: Job[] };

interface PlaceState {
  place: JobPlace;
  matches: Job[];
  distance: number;
  /** Absolute bearing from the plane, degrees clockwise from north. */
  bearing: number;
  orb: number;
  beam: number;
  ring: number;
}

// ---------------------------------------------------------------------------
// DOM pointer builders
// ---------------------------------------------------------------------------

function hueFor(name: string): number {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return hash % 360;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function logoEl(company: JobCompany, size: number): HTMLElement {
  const wrap = el("span", "jm-logo");
  wrap.style.width = `${size}px`;
  wrap.style.height = `${size}px`;
  const initials = el("span", "jm-initials", company.name.slice(0, 1).toUpperCase());
  initials.style.background = `hsl(${hueFor(company.name)} 65% 45%)`;
  initials.style.fontSize = `${Math.round(size * 0.45)}px`;
  wrap.appendChild(initials);
  if (company.logo) {
    const img = el("img", "jm-logo-img");
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.decoding = "async";
    img.onerror = () => img.remove();
    img.onload = () => {
      if (img.naturalWidth < 8) img.remove(); // blank placeholder icons
    };
    img.src = company.logo;
    wrap.appendChild(img);
  }
  return wrap;
}

// ---------------------------------------------------------------------------
// Layer
// ---------------------------------------------------------------------------

function wrapDegrees(deg: number): number {
  return ((((deg + 180) % 360) + 360) % 360) - 180;
}

/** Light pillar: unit cylinder standing on y=0, fading out towards the ground. */
function createBeamGeometry(): THREE.BufferGeometry {
  const geo = new THREE.CylinderGeometry(1, 1, 1, 8, 1, true);
  geo.translate(0, 0.5, 0);
  const position = geo.getAttribute("position");
  const colors = new Float32Array(position.count * 4);
  for (let i = 0; i < position.count; i++) {
    colors.set([1, 1, 1, 0.12 + position.getY(i) * 0.7], i * 4);
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 4));
  return geo;
}

export class JobLayer {
  private states: PlaceState[] = [];
  private visible: PlaceState[] = [];
  private byId = new Map<string, PlaceState>();
  private terms: string[] = [];
  private collected: Set<string>;
  private selectedId: string | null = null;
  private targetId: string | null = null;

  private badges = new Map<string, HTMLElement>();
  private boards = new Set<string>();
  private badgeAlt = BADGE_ALT;
  private areaAlt = AREA_ALT;
  private boardRadius = BOARD_RADIUS;
  private hovered = new Set<string>();
  private statusTimer = STATUS_INTERVAL;
  private disposed = false;

  private overlay: HTMLDivElement;
  private beamGeo = createBeamGeometry();
  private beamMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false });
  private orbGeo = new THREE.SphereGeometry(1, 14, 10);
  private orbMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.95 });
  private ringGeo = new THREE.RingGeometry(0.9, 1, 64).rotateX(-Math.PI / 2);
  private ringMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.4, depthWrite: false, side: THREE.DoubleSide });
  private beams: THREE.InstancedMesh | null = null;
  private orbs: THREE.InstancedMesh | null = null;
  private rings: THREE.InstancedMesh | null = null;

  private matrix = new THREE.Matrix4();
  private projected = new THREE.Vector3();
  private candidates: PlaceState[] = [];
  private keep = new Set<string>();
  private placed: { x: number; y: number; board: boolean }[] = [];

  constructor(
    private scene: THREE.Scene,
    container: HTMLElement,
    private emit: (event: JobEvent) => void,
    collected: Iterable<string> = [],
  ) {
    this.collected = new Set(collected);
    this.overlay = el("div", "jf-overlay");
    container.appendChild(this.overlay);
  }

  /** True while the pointer rests on a job pointer (the engine slows time to make clicking easy). */
  get hovering(): boolean {
    return this.hovered.size > 0;
  }

  setJobs(jobs: Job[]) {
    this.states = groupJobPlaces(jobs).map((place) => ({
      place,
      matches: place.jobs,
      distance: Infinity,
      bearing: 0,
      orb: -1,
      beam: -1,
      ring: -1,
    }));
    this.byId = new Map(this.states.map((s) => [s.place.id, s]));
    this.applyFilter();
  }

  setFilter(query: string) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.join(" ") === this.terms.join(" ")) return;
    this.terms = terms;
    this.applyFilter();
  }

  /** Pointer height above the ground: null = the flying default; lower for driving and walking. */
  setBadgeAltitude(altitude: number | null) {
    this.badgeAlt = altitude ?? BADGE_ALT;
    this.areaAlt = altitude ? altitude * 1.8 : AREA_ALT;
    this.boardRadius = altitude ? 420 : BOARD_RADIUS;
    this.rebuildMeshes();
  }

  select(id: string | null) {
    const state = id ? this.byId.get(id) : undefined;
    const next = state && state.matches.length > 0 ? state.place.id : null;
    const previous = this.selectedId;
    this.selectedId = next;
    if (next) this.setTarget(next);
    for (const badgeId of [previous, next]) {
      if (badgeId) this.badges.get(badgeId)?.classList.toggle("jm-selected", badgeId === next);
    }
    this.emit({ type: "select", place: state && next ? state.place : null, matches: state && next ? state.matches : [] });
  }

  setTarget(id: string | null) {
    const previous = this.targetId;
    this.targetId = id && this.byId.has(id) ? id : null;
    if (previous) this.recolor(previous);
    if (this.targetId) this.recolor(this.targetId);
    this.statusTimer = STATUS_INTERVAL;
  }

  /** Open the closest workplace or area to the plane. */
  selectNearest() {
    let best: PlaceState | null = null;
    for (const s of this.visible) {
      if (!best || s.distance < best.distance) best = s;
    }
    if (best) this.select(best.place.id);
  }

  /** Yaw that points from (x, z) at the nearest workplace a little way off, so takeoffs head toward jobs. */
  headingFrom(x: number, z: number): number | null {
    let best: PlaceState | null = null;
    let bestDistance = Infinity;
    for (const s of this.visible) {
      if (s.place.kind !== "building") continue;
      const d = Math.hypot(s.place.x - x, s.place.z - z);
      if (d > 900 && d < bestDistance) {
        best = s;
        bestDistance = d;
      }
    }
    if (!best) return null;
    return Math.atan2(-(best.place.x - x), -(best.place.z - z));
  }

  update(dt: number, camera: THREE.PerspectiveCamera, plane: THREE.Vector3, headingDeg: number, width: number, height: number) {
    if (this.disposed) return;
    const candidates = this.candidates;
    candidates.length = 0;

    for (const s of this.visible) {
      const dx = s.place.x - plane.x;
      const dz = s.place.z - plane.z;
      s.distance = Math.hypot(dx, dz);
      s.bearing = (THREE.MathUtils.radToDeg(Math.atan2(dx, -dz)) + 360) % 360;

      if (
        s.place.kind === "building" &&
        s.distance < COLLECT_RADIUS &&
        plane.y < COLLECT_MAX_ALT &&
        !this.collected.has(s.place.id)
      ) {
        this.collected.add(s.place.id);
        this.recolor(s.place.id);
        this.badges.get(s.place.id)?.classList.add("jf-collected");
        this.emit({ type: "collect", place: s.place, matches: s.matches });
      }

      const shown = this.badges.has(s.place.id);
      if (s.distance < (shown ? HIDE_RADIUS : REVEAL_RADIUS) || s.place.id === this.selectedId) candidates.push(s);
      if (s.orb >= 0 && this.orbs) {
        const alt = s.place.kind === "area" ? this.areaAlt : this.badgeAlt;
        const size = Math.max(s.place.kind === "area" ? 14 : this.badgeAlt < BADGE_ALT ? 2.5 : 6, s.distance * 0.006);
        this.matrix.makeScale(size, size, size).setPosition(s.place.x, alt, s.place.z);
        this.orbs.setMatrixAt(s.orb, this.matrix);
      }
    }
    if (this.orbs) this.orbs.instanceMatrix.needsUpdate = true;

    // Decide which pointers are popped up: nearest first, with hysteresis at the cut-off.
    candidates.sort((a, b) => a.distance - b.distance);
    const keep = this.keep;
    keep.clear();
    candidates.forEach((s, rank) => {
      const id = s.place.id;
      const forced = id === this.selectedId;
      if (this.badges.has(id) ? rank < KEEP_BADGES || forced : keep.size < MAX_BADGES || forced) keep.add(id);
    });
    for (const [id, badge] of this.badges) {
      if (keep.has(id)) continue;
      badge.remove();
      this.badges.delete(id);
      this.boards.delete(id);
      this.hovered.delete(id);
    }
    for (const s of candidates) {
      const id = s.place.id;
      if (!keep.has(id) || this.badges.has(id)) continue;
      const badge = this.createBadge(s);
      this.overlay.appendChild(badge);
      this.badges.set(id, badge);
    }
    // The nearest workplaces open into boards that list their postings.
    let boards = 0;
    for (const s of candidates) {
      const badge = this.badges.get(s.place.id);
      if (!badge) continue;
      const open = s.place.kind === "building" && s.distance < this.boardRadius * (this.boards.has(s.place.id) ? 1.15 : 1) && boards < MAX_BOARDS;
      if (open) boards++;
      if (open !== this.boards.has(s.place.id)) {
        if (open) this.boards.add(s.place.id);
        else this.boards.delete(s.place.id);
        badge.classList.toggle("jf-open", open);
      }
    }

    // Project pointers to the screen; closer pointers win when two overlap.
    const placed = this.placed;
    placed.length = 0;
    const selected = this.selectedId ? this.byId.get(this.selectedId) : undefined;
    if (selected && keep.has(selected.place.id)) this.positionBadge(selected, camera, width, height, true);
    for (const s of candidates) {
      if (s === selected || !keep.has(s.place.id)) continue;
      this.positionBadge(s, camera, width, height, false);
    }

    this.statusTimer += dt;
    if (this.statusTimer >= STATUS_INTERVAL) {
      this.statusTimer = 0;
      this.emitStatus(headingDeg);
    }
  }

  dispose() {
    this.disposed = true;
    this.clearMeshes();
    this.overlay.remove();
    this.badges.clear();
    this.hovered.clear();
    this.beamGeo.dispose();
    this.beamMat.dispose();
    this.orbGeo.dispose();
    this.orbMat.dispose();
    this.ringGeo.dispose();
    this.ringMat.dispose();
  }

  // -------------------------------------------------------------------------

  private applyFilter() {
    for (const s of this.states) {
      s.matches = this.terms.length ? s.place.jobs.filter((job) => matchesQuery(job, this.terms)) : s.place.jobs;
    }
    this.visible = this.states.filter((s) => s.matches.length > 0);
    for (const badge of this.badges.values()) badge.remove();
    this.badges.clear();
    this.boards.clear();
    this.hovered.clear();
    this.rebuildMeshes();
    if (this.selectedId && !this.byId.get(this.selectedId)?.matches.length) this.select(null);
    if (this.targetId && !this.byId.get(this.targetId)?.matches.length) this.setTarget(null);
    this.statusTimer = STATUS_INTERVAL;
    this.emit({
      type: "places",
      places: this.visible.map((s) => ({
        id: s.place.id,
        name: placeName(s.place),
        subtitle: placeSubtitle(s.place, s.matches),
        lngLat: s.place.lngLat,
        jobs: s.matches.length,
        kind: s.place.kind,
      })),
    });
  }

  private clearMeshes() {
    for (const mesh of [this.beams, this.orbs, this.rings]) {
      if (!mesh) continue;
      this.scene.remove(mesh);
      mesh.dispose();
    }
    this.beams = this.orbs = this.rings = null;
  }

  private rebuildMeshes() {
    this.clearMeshes();
    for (const s of this.states) s.orb = s.beam = s.ring = -1;
    const buildings = this.visible.filter((s) => s.place.kind === "building");
    const areas = this.visible.filter((s) => s.place.kind === "area");
    const m = this.matrix;

    if (buildings.length) {
      const beams = new THREE.InstancedMesh(this.beamGeo, this.beamMat, buildings.length);
      buildings.forEach((s, i) => {
        s.beam = i;
        const width = this.badgeAlt < BADGE_ALT ? 2.5 : 5;
        beams.setMatrixAt(i, m.makeScale(width, this.badgeAlt, width).setPosition(s.place.x, 0, s.place.z));
      });
      beams.computeBoundingSphere();
      this.beams = beams;
    }
    if (areas.length) {
      const rings = new THREE.InstancedMesh(this.ringGeo, this.ringMat, areas.length);
      areas.forEach((s, i) => {
        s.ring = i;
        rings.setMatrixAt(i, m.makeScale(AREA_RING_RADIUS, 1, AREA_RING_RADIUS).setPosition(s.place.x, 3, s.place.z));
      });
      rings.computeBoundingSphere();
      this.rings = rings;
    }
    if (this.visible.length) {
      const orbs = new THREE.InstancedMesh(this.orbGeo, this.orbMat, this.visible.length);
      this.visible.forEach((s, i) => {
        s.orb = i;
        orbs.setMatrixAt(i, m.makeScale(0, 0, 0));
      });
      // Orbs are rescaled every frame, so a stale bounding sphere would cull them wrongly.
      orbs.frustumCulled = false;
      this.orbs = orbs;
    }
    for (const mesh of [this.beams, this.rings, this.orbs]) {
      if (!mesh) continue;
      mesh.renderOrder = 2;
      this.scene.add(mesh);
    }
    for (const s of this.visible) this.recolor(s.place.id);
  }

  private stateColor(s: PlaceState): THREE.Color {
    if (s.place.id === this.targetId) return COLORS.target;
    if (this.collected.has(s.place.id)) return COLORS.collected;
    return s.place.kind === "area" ? COLORS.area : COLORS.new;
  }

  private recolor(id: string) {
    const s = this.byId.get(id);
    if (!s) return;
    const color = this.stateColor(s);
    for (const [mesh, index] of [
      [this.beams, s.beam],
      [this.orbs, s.orb],
      [this.rings, s.ring],
    ] as const) {
      if (!mesh || index < 0) continue;
      mesh.setColorAt(index, color);
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  private createBadge(s: PlaceState): HTMLElement {
    const { place, matches } = s;
    const root = el("div", "jf-badge");
    if (place.kind === "area") root.classList.add("jf-area");
    if (this.collected.has(place.id)) root.classList.add("jf-collected");
    if (place.id === this.selectedId) root.classList.add("jm-selected");

    const pop = el("div", "jf-pop");
    // A workplace with a single job links straight to the listing; anything else opens the job card.
    let head: HTMLAnchorElement | HTMLButtonElement;
    if (place.kind === "building" && matches.length === 1) {
      const link = el("a", "jm-pin-head jf-head");
      link.href = getJobApplicationLink(matches[0]);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      head = link;
    } else {
      const button = el("button", "jm-pin-head jf-head");
      button.type = "button";
      head = button;
    }
    head.tabIndex = -1;
    head.title = `${placeName(place)} — ${matches.length} job${matches.length === 1 ? "" : "s"}`;

    if (place.kind === "area") {
      head.appendChild(el("span", "jf-area-icon", "≈"));
    } else if (place.companies.length > 1) {
      const logos = el("span", "jm-stack-logos");
      place.companies.slice(0, 3).forEach((company) => logos.appendChild(logoEl(company, 24)));
      head.appendChild(logos);
    } else {
      head.appendChild(logoEl(place.companies[0], 28));
    }
    const text = el("span", "jf-text");
    text.appendChild(el("span", "jf-title", placeName(place)));
    text.appendChild(el("span", "jf-sub", placeSubtitle(place, matches)));
    head.appendChild(text);
    head.appendChild(el("span", "jm-count", String(matches.length)));

    // Keep keyboard focus on the game so the arrow keys keep flying the plane.
    head.addEventListener("mousedown", (event) => event.preventDefault());
    head.addEventListener("click", (event) => {
      if (head instanceof HTMLButtonElement) event.preventDefault();
      this.select(place.id);
    });
    head.addEventListener("pointerenter", () => this.hovered.add(place.id));
    head.addEventListener("pointerleave", () => this.hovered.delete(place.id));

    pop.appendChild(head);
    if (place.kind === "building") pop.appendChild(this.createBoard(place, matches));
    pop.appendChild(el("span", "jm-tail"));
    root.appendChild(pop);
    return root;
  }

  /** The postings list shown when the pointer opens up: newest first, each row links to the listing. */
  private createBoard(place: JobPlace, matches: Job[]): HTMLElement {
    const board = el("div", "jf-board");
    const now = Date.now();
    const jobs = [...matches].sort((a, b) => (b.postedAt ?? "").localeCompare(a.postedAt ?? ""));
    for (const job of jobs.slice(0, BOARD_ROWS)) {
      const row = el("a", "jf-row");
      row.href = getJobApplicationLink(job);
      row.target = "_blank";
      row.rel = "noopener noreferrer";
      row.tabIndex = -1;
      row.appendChild(el("span", "jf-row-title", job.title));
      const meta = el("span", "jf-row-meta");
      if (place.companies.length > 1) meta.appendChild(el("span", "jf-chip jf-chip-co", job.company));
      if (job.salary) meta.appendChild(el("span", "jf-chip jf-chip-pay", job.salary));
      if (job.workType === "Hybrid") meta.appendChild(el("span", "jf-chip", "Hybrid"));
      if (job.jobType && job.jobType !== "Full-time") meta.appendChild(el("span", "jf-chip", job.jobType));
      if (isNewJob(job, now)) meta.appendChild(el("span", "jf-chip jf-chip-new", "New"));
      if (meta.childNodes.length) row.appendChild(meta);
      row.addEventListener("mousedown", (event) => event.preventDefault());
      row.addEventListener("pointerenter", () => this.hovered.add(place.id));
      row.addEventListener("pointerleave", () => this.hovered.delete(place.id));
      board.appendChild(row);
    }
    if (jobs.length > BOARD_ROWS || jobs.length > 1) {
      const more = el("button", "jf-more", jobs.length > BOARD_ROWS ? `+${jobs.length - BOARD_ROWS} more · see all ${jobs.length}` : `See all ${jobs.length} jobs`);
      more.type = "button";
      more.tabIndex = -1;
      more.addEventListener("mousedown", (event) => event.preventDefault());
      more.addEventListener("click", () => this.select(place.id));
      more.addEventListener("pointerenter", () => this.hovered.add(place.id));
      more.addEventListener("pointerleave", () => this.hovered.delete(place.id));
      board.appendChild(more);
    }
    return board;
  }

  private positionBadge(s: PlaceState, camera: THREE.PerspectiveCamera, width: number, height: number, force: boolean) {
    const badge = this.badges.get(s.place.id);
    if (!badge) return;
    const v = this.projected.set(s.place.x, s.place.kind === "area" ? this.areaAlt : this.badgeAlt, s.place.z).project(camera);
    const x = (v.x * 0.5 + 0.5) * width;
    const y = (-v.y * 0.5 + 0.5) * height;
    let hidden = !(v.z > -1 && v.z < 1) || x < -120 || x > width + 120 || y < -20 || y > height + 160;
    if (!hidden && !force) {
      const board = this.boards.has(s.place.id);
      hidden = this.placed.some((p) => Math.abs(p.x - x) < (board || p.board ? 250 : 205) && Math.abs(p.y - y) < (board || p.board ? 150 : 50));
    }
    if (hidden) {
      badge.style.visibility = "hidden";
      this.hovered.delete(s.place.id);
      return;
    }
    this.placed.push({ x, y, board: this.boards.has(s.place.id) });
    const scale = this.boards.has(s.place.id) ? 1 : THREE.MathUtils.clamp(1.12 - s.distance / 6000, 0.66, 1.08);
    badge.style.visibility = "visible";
    badge.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -100%) scale(${scale.toFixed(3)})`;
    badge.style.zIndex = String(force ? 100_000 : 50_000 - Math.round(s.distance));
  }

  private toNearby(s: PlaceState, headingDeg: number): NearbyPlace {
    return {
      id: s.place.id,
      name: placeName(s.place),
      jobs: s.matches.length,
      distance: s.distance,
      bearing: wrapDegrees(s.bearing - headingDeg),
      kind: s.place.kind,
      collected: this.collected.has(s.place.id),
    };
  }

  private emitStatus(headingDeg: number) {
    const nearby = this.visible
      .filter((s) => this.badges.has(s.place.id))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 5)
      .map((s) => this.toNearby(s, headingDeg));

    const target = this.targetId ? this.byId.get(this.targetId) : undefined;
    let totalJobs = 0;
    for (const s of this.visible) totalJobs += s.matches.length;
    this.emit({
      type: "status",
      status: {
        totalJobs,
        totalPlaces: this.visible.length,
        nearby,
        collected: this.collected.size,
        target: target && target.matches.length ? this.toNearby(target, headingDeg) : null,
      },
    });
  }
}
