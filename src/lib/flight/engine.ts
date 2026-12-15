import * as THREE from "three";
import { createPlane, type PlaneModel } from "./plane";
import { createGoogleWorld, createSatelliteWorld, fromLocal, toLocal, type GroundStyle, type World } from "./world";
import { JobLayer, type JobEvent } from "./jobs";
import { createBike, createCar, createWalker, type GroundModel } from "./vehicles";
import type { Job } from "@/types";
import { REGION_NAME, REGION_RADIUS_M } from "../region";

export type CameraMode = "chase" | "far" | "cockpit";
/** How you get around: the plane, a car on the streets, or on foot. */
export type TravelMode = "fly" | "drive" | "bike" | "walk";
/** Light and sky. */
export type Atmosphere = "day" | "golden" | "dusk" | "night";

interface AtmosphereSpec {
  /** Sky gradient from the zenith down to the horizon. */
  sky: [string, string, string];
  haze: number;
  fogNear: number;
  fogFar: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  sun: number;
  sunIntensity: number;
  /** Sun elevation and azimuth (degrees; azimuth clockwise from north). */
  sunElevation: number;
  sunAzimuth: number;
  /** Disc + glow colour painted into the sky. */
  glow: string;
  clouds: number;
  /** 0..1: window lights. */
  night: number;
}

export const ATMOSPHERES: Record<Atmosphere, AtmosphereSpec> = {
  day: {
    sky: ["#2a6fd0", "#78b2ec", "#d6ebf7"],
    haze: 0xe9f1f1,
    fogNear: 4000,
    fogFar: 28_000,
    hemiSky: 0xffffff,
    hemiGround: 0x8d9a6e,
    hemiIntensity: 1.35,
    sun: 0xfff3e0,
    sunIntensity: 2.3,
    sunElevation: 55,
    sunAzimuth: 200,
    glow: "rgba(255,250,230,0.9)",
    clouds: 0xffffff,
    night: 0,
  },
  golden: {
    sky: ["#3557b8", "#9aa7e0", "#ffd3a3"],
    haze: 0xffe1c2,
    fogNear: 3500,
    fogFar: 26_000,
    hemiSky: 0xc4d2ff,
    hemiGround: 0xd8ad84,
    hemiIntensity: 1.6,
    sun: 0xffd9b0,
    sunIntensity: 2.9,
    sunElevation: 24,
    sunAzimuth: 250,
    glow: "rgba(255,214,150,0.95)",
    clouds: 0xffe2c2,
    night: 0.2,
  },
  dusk: {
    sky: ["#252a66", "#8b62a8", "#ff9f7c"],
    haze: 0xeea08c,
    fogNear: 3000,
    fogFar: 22_000,
    hemiSky: 0x9ea2e6,
    hemiGround: 0x704a5c,
    hemiIntensity: 1.25,
    sun: 0xff9466,
    sunIntensity: 1.5,
    sunElevation: 5,
    sunAzimuth: 255,
    glow: "rgba(255,170,120,0.95)",
    clouds: 0xf2a6a4,
    night: 0.75,
  },
  night: {
    sky: ["#070d26", "#18244f", "#38407a"],
    haze: 0x2a3060,
    fogNear: 2500,
    fogFar: 18_000,
    hemiSky: 0x6070b8,
    hemiGround: 0x241c30,
    hemiIntensity: 0.85,
    sun: 0xa8b8ff,
    sunIntensity: 0.6,
    sunElevation: 40,
    sunAzimuth: 140,
    glow: "rgba(220,228,255,0.9)",
    clouds: 0x4b557c,
    night: 1,
  },
};

export interface HudState {
  speedKts: number;
  altitudeFt: number;
  /** Height limits the plane is kept between. */
  minAltitudeFt: number;
  maxAltitudeFt: number;
  headingDeg: number;
  throttle: number;
  crashed: boolean;
  /** Flight is frozen (job card open or Space pressed). */
  holding: boolean;
  cameraMode: CameraMode;
  travelMode: TravelMode;
  atmosphere: Atmosphere;
  mapLabel: string;
  attribution: string;
  lat: number;
  lon: number;
  warning: string | null;
}

export interface ControlAxes {
  pitch: number; // +1 nose up
  roll: number; // +1 roll right
  yaw: number; // +1 yaw right
  throttle: number; // +1 increase, -1 decrease
}

interface Options {
  container: HTMLElement;
  mapboxToken: string;
  googleKey?: string;
  onHud: (hud: HudState) => void;
  onJobEvent?: (event: JobEvent) => void;
  /** Ids of workplaces the player has already flown over. */
  visited?: string[];
  groundStyle?: GroundStyle;
  atmosphere?: Atmosphere;
}

const MAX_RADIUS_M = REGION_RADIUS_M; // 50 miles around the region centre by default
const MIN_SPEED = 22; // slow enough to read the pins
const MAX_SPEED = 140;
/** The plane is kept between these heights above the ground: below the pins' reveal range, above the streets. */
const FLOOR_AGL = 60;
const CEILING_AGL = 760;
const LIMIT_MARGIN = 70;
const CRUISE_ALT = 320;
const SPAWN = { position: new THREE.Vector3(-2600, CRUISE_ALT, 250), yaw: -Math.PI / 2 }; // west of the region centre, heading east towards it
/** Time slows down while the pointer rests on a job pointer, so a moving target is easy to click. */
const HOVER_TIME_SCALE = 0.2;

const CLOUD_RANGE = 16_000;
/** Ground modes: top speed (m/s), acceleration, turn rate (rad/s at full lock), eye height of the chase camera. */
const GROUND_MODES = {
  drive: { maxSpeed: 32, reverse: 8, accel: 9, brake: 18, turn: 1.25, camera: new THREE.Vector3(0, 3.6, 10.5), look: 2.2 },
  bike: { maxSpeed: 9, reverse: 1.5, accel: 4, brake: 10, turn: 1.7, camera: new THREE.Vector3(0, 2.8, 6.4), look: 1.8 },
  walk: { maxSpeed: 5.5, reverse: 2.5, accel: 6, brake: 12, turn: 2.4, camera: new THREE.Vector3(0, 2.6, 5.2), look: 1.6 },
} as const;
/** Job pointers float this high above the street in the ground modes (they sit at 120 m when flying). */
const GROUND_BADGE_ALT = 45;

const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);

const KEYMAP: Record<string, [keyof ControlAxes, number]> = {
  arrowup: ["pitch", 1],
  arrowdown: ["pitch", -1],
  arrowleft: ["roll", -1],
  arrowright: ["roll", 1],
  a: ["yaw", -1],
  d: ["yaw", 1],
  w: ["throttle", 1],
  s: ["throttle", -1],
  shift: ["throttle", 1],
  control: ["throttle", -1],
};

export class FlightGame {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private sun: THREE.DirectionalLight;
  private hemi: THREE.HemisphereLight;
  private atmosphere: Atmosphere = "golden";
  private sunDirection = new THREE.Vector3(0, 1, 0);
  private plane: PlaneModel;
  private car: GroundModel;
  private walker: GroundModel;
  private bike: GroundModel & { lean: THREE.Group };
  /** Bike: current lean into the turn (radians). */
  private lean = 0;
  private travelMode: TravelMode = "fly";
  /** Ground modes: signed speed (m/s) and distance travelled (for the wheel / leg animation). */
  private groundSpeed = 0;
  private odometer = 0;
  private world: World | null = null;
  private jobs: JobLayer;
  private clock = new THREE.Clock();
  private raf = 0;
  private disposed = false;

  private position = SPAWN.position.clone();
  private quaternion = new THREE.Quaternion().setFromAxisAngle(AXIS_Y, SPAWN.yaw);
  private speed = 60;
  private throttle = 0.55;
  private crashed = false;
  private crashTimer = 0;
  /** Soft white puff shown where the plane bumped into something. */
  private explosion: THREE.Mesh;
  private skyTexture: THREE.Texture;
  private clouds: THREE.Group[] = [];
  private cloudTexture: THREE.Texture | null = null;
  private cloudMaterial: THREE.SpriteMaterial | null = null;
  private cameraMode: CameraMode = "chase";
  private holding = false;
  private snapCamera = true;
  private width: number;
  private height: number;

  private keys = new Set<string>();
  private touch: ControlAxes = { pitch: 0, roll: 0, yaw: 0, throttle: 0 };
  private raycaster = new THREE.Raycaster();
  private groundY = 0;
  private frame = 0;
  private hudTimer = 0;
  private warning: string | null = null;

  constructor(private opts: Options) {
    const { container } = opts;
    this.width = container.clientWidth;
    this.height = container.clientHeight;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(65, container.clientWidth / container.clientHeight, 1, 60_000);

    this.atmosphere = opts.atmosphere ?? "golden";
    this.skyTexture = createSkyTexture(ATMOSPHERES[this.atmosphere]);
    this.scene.background = this.skyTexture;
    this.scene.fog = new THREE.Fog(0xffffff, 2500, 22_000);

    this.hemi = new THREE.HemisphereLight(0xffffff, 0x6b7f5a, 1.4);
    this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight(0xfff4e0, 2.2);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(1024, 1024);
    const sc = this.sun.shadow.camera;
    sc.left = -40;
    sc.right = 40;
    sc.top = 40;
    sc.bottom = -40;
    sc.near = 1;
    sc.far = 2000;
    this.scene.add(this.sun, this.sun.target);

    this.plane = createPlane();
    this.scene.add(this.plane.root);
    this.car = createCar();
    this.walker = createWalker();
    this.bike = createBike();
    this.car.root.visible = this.walker.root.visible = this.bike.root.visible = false;
    this.scene.add(this.car.root, this.walker.root, this.bike.root);
    this.addClouds();
    this.applyAtmosphere();

    this.explosion = new THREE.Mesh(
      new THREE.SphereGeometry(1, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, fog: false }),
    );
    this.scene.add(this.explosion);

    this.jobs = new JobLayer(this.scene, container, this.onJobEvent, opts.visited);

    this.raycaster.far = 4000;
    (this.raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;

    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("resize", this.onResize);
  }

  async start() {
    const { googleKey, mapboxToken } = this.opts;
    let world: World | null = null;
    if (googleKey) {
      try {
        world = await createGoogleWorld(googleKey, this.camera, this.renderer);
      } catch (err) {
        console.warn("Google 3D tiles unavailable, using satellite fallback", err);
      }
    }
    if (this.disposed) {
      world?.dispose();
      return;
    }
    if (!world) world = createSatelliteWorld(mapboxToken, this.renderer, this.opts.groundStyle);
    this.world = world;
    this.scene.add(world.object);
    world.setNight?.(ATMOSPHERES[this.atmosphere].night);
    this.groundY = world.baseGround ?? 0;
    this.clock.start();
    this.loop();
  }

  setTouchAxes(axes: Partial<ControlAxes>) {
    this.touch = { ...this.touch, ...axes };
  }

  cycleCamera() {
    this.cameraMode = this.cameraMode === "chase" ? "far" : this.cameraMode === "far" ? "cockpit" : "chase";
  }

  setJobs(jobs: Job[]) {
    this.jobs.setJobs(jobs);
  }

  /** Change the light: sky, fog, sun and window lights. */
  setAtmosphere(atmosphere: Atmosphere) {
    if (atmosphere === this.atmosphere) return;
    this.atmosphere = atmosphere;
    this.skyTexture.dispose();
    this.skyTexture = createSkyTexture(ATMOSPHERES[atmosphere]);
    this.scene.background = this.skyTexture;
    this.applyAtmosphere();
    this.emitHud();
  }

  /**
   * Switch between flying, driving, cycling and walking. Landing puts the car, bike or walker on the street
   * right under the plane, facing the same way; taking off climbs from where you are.
   */
  setTravelMode(mode: TravelMode) {
    if (mode === this.travelMode) return;
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.quaternion);
    const yaw = Math.atan2(-forward.x, -forward.z);
    const previous = this.travelMode;
    this.travelMode = mode;
    this.crashed = false;
    this.crashTimer = 0;
    (this.explosion.material as THREE.MeshBasicMaterial).opacity = 0;
    this.snapCamera = true;
    this.quaternion.setFromAxisAngle(AXIS_Y, yaw);
    if (mode === "fly") {
      this.position.y = Math.max(this.groundLevel(), 0) + CRUISE_ALT * 0.55;
      this.speed = 50;
      this.throttle = 0.5;
    } else {
      // Landing: drop to the street. Stay put when switching between the two ground modes.
      if (previous === "fly") this.position.y = this.streetLevel();
      this.groundSpeed = 0;
    }
    this.jobs.setBadgeAltitude(mode === "fly" ? null : GROUND_BADGE_ALT);
    this.updateModelVisibility();
    this.emitHud();
  }

  setJobFilter(query: string) {
    this.jobs.setFilter(query);
  }

  /** Open a workplace's job card (null closes it). */
  selectPlace(id: string | null) {
    this.jobs.select(id);
  }

  selectNearestPlace() {
    this.jobs.selectNearest();
  }

  /** Set the power lever directly (0..1), e.g. from the on-screen speed control. */
  setThrottle(throttle: number) {
    this.throttle = THREE.MathUtils.clamp(throttle, 0, 1);
    this.emitHud();
  }

  nudgeThrottle(delta: number) {
    this.setThrottle(this.throttle + delta);
  }

  setGroundStyle(style: GroundStyle) {
    this.world?.setGroundStyle?.(style);
  }

  setHold(holding: boolean) {
    this.holding = holding;
    this.emitHud();
  }

  /** Take off above a place inside the launch area, heading for the nearest hiring workplace. */
  startAt(lat: number, lon: number): boolean {
    const { x, z } = toLocal(lat, lon);
    if (Math.hypot(x, z) > MAX_RADIUS_M - 500) return false;
    this.jobs.select(null);
    this.reset(new THREE.Vector3(x, CRUISE_ALT, z), this.jobs.headingFrom(x, z) ?? SPAWN.yaw);
    return true;
  }

  /** Take off a short way west of a place, heading straight at it, so its pin is in view ahead. */
  approach(lat: number, lon: number): boolean {
    const { x, z } = toLocal(lat, lon);
    if (Math.hypot(x, z) > MAX_RADIUS_M - 500) return false;
    this.jobs.select(null);
    this.reset(new THREE.Vector3(x - 900, CRUISE_ALT * 0.6, z), SPAWN.yaw);
    return true;
  }

  /** Back in the air right above where the plane is now, wings level. */
  respawn() {
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.quaternion);
    const ground = Number.isFinite(this.groundY) ? Math.max(this.groundY, 0) : 0;
    this.reset(
      new THREE.Vector3(this.position.x, ground + CRUISE_ALT, this.position.z),
      Math.atan2(-forward.x, -forward.z),
    );
  }

  private reset(position: THREE.Vector3, yaw: number) {
    this.position.copy(position);
    this.quaternion.setFromAxisAngle(AXIS_Y, yaw);
    this.snapCamera = true;
    this.holding = false;
    this.speed = 60;
    this.throttle = 0.55;
    this.crashed = false;
    this.crashTimer = 0;
    this.groundSpeed = 0;
    if (this.travelMode !== "fly") {
      this.position.y = this.streetLevel();
    }
    this.updateModelVisibility();
    (this.explosion.material as THREE.MeshBasicMaterial).opacity = 0;
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("resize", this.onResize);
    this.world?.dispose();
    this.jobs.dispose();
    this.plane.dispose();
    this.car.dispose();
    this.walker.dispose();
    this.bike.dispose();
    this.explosion.geometry.dispose();
    (this.explosion.material as THREE.Material).dispose();
    this.skyTexture.dispose();
    this.cloudTexture?.dispose();
    this.cloudMaterial?.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // -------------------------------------------------------------------------

  private onKeyDown = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === "c") return this.cycleCamera();
    if (key === "r") return this.respawn();
    if (key === "e") return this.jobs.selectNearest();
    // Space and Enter belong to a focused link or button (job card, HUD buttons).
    if ((key === " " || key === "enter") && !target?.closest("a, button")) {
      e.preventDefault();
      return key === " " ? this.setHold(!this.holding) : this.jobs.selectNearest();
    }
    if (key === "escape") return this.jobs.select(null);
    if (KEYMAP[key]) {
      e.preventDefault();
      this.keys.add(key);
    }
  };

  private onKeyUp = (e: KeyboardEvent) => {
    this.keys.delete(e.key.toLowerCase());
  };

  private onBlur = () => this.keys.clear();

  private onResize = () => {
    const { container } = this.opts;
    this.width = container.clientWidth;
    this.height = container.clientHeight;
    if (this.width === 0 || this.height === 0) return;
    this.camera.aspect = this.width / this.height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(this.width, this.height);
  };

  private onJobEvent = (event: JobEvent) => {
    // Reading a job card should not cost you the plane: hold while it is open.
    if (event.type === "select") this.holding = event.place !== null;
    this.opts.onJobEvent?.(event);
  };

  private axes(): ControlAxes {
    const a: ControlAxes = { ...this.touch };
    for (const key of this.keys) {
      const [axis, v] = KEYMAP[key];
      a[axis] += v;
    }
    a.pitch = THREE.MathUtils.clamp(a.pitch, -1, 1);
    a.roll = THREE.MathUtils.clamp(a.roll, -1, 1);
    a.yaw = THREE.MathUtils.clamp(a.yaw, -1, 1);
    a.throttle = THREE.MathUtils.clamp(a.throttle, -1, 1);
    return a;
  }

  private loop = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const realDt = Math.min(this.clock.getDelta(), 0.05);
    const dt = this.holding ? 0 : this.jobs.hovering ? realDt * HOVER_TIME_SCALE : realDt;
    this.frame++;

    if (this.travelMode !== "fly") {
      this.moveOnGround(dt);
    } else if (this.crashed) {
      this.crashTimer += dt;
      const m = this.explosion.material as THREE.MeshBasicMaterial;
      this.explosion.scale.setScalar(3 + this.crashTimer * 14);
      m.opacity = Math.max(0, 0.8 - this.crashTimer * 0.5);
      if (this.crashTimer > 2.5) this.respawn();
    } else {
      this.fly(dt);
    }

    this.plane.root.position.copy(this.position);
    this.plane.root.quaternion.copy(this.quaternion);
    this.plane.propeller.rotation.z += dt * (20 + this.throttle * 60);
    for (const model of [this.car, this.walker, this.bike]) {
      model.root.position.copy(this.position);
      model.root.quaternion.copy(this.quaternion);
    }

    this.updateCamera(realDt);

    // Keep the shadow camera tight around the plane, lit from the atmosphere's sun direction.
    this.sun.position.copy(this.sunDirection).multiplyScalar(700).add(this.position);
    this.sun.target.position.copy(this.position);

    if (this.frame % 30 === 0) this.wrapClouds();
    this.world?.update(this.camera, this.renderer, this.position);
    this.camera.updateMatrixWorld();
    this.jobs.update(realDt, this.camera, this.position, this.headingDeg(), this.width, this.height);
    this.renderer.render(this.scene, this.camera);

    this.hudTimer += realDt;
    if (this.hudTimer > 0.1) {
      this.hudTimer = 0;
      this.emitHud();
    }
  };

  private fly(dt: number) {
    const input = this.axes();
    const q = this.quaternion;
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(q);

    const bank = Math.asin(THREE.MathUtils.clamp(-right.y, -1, 1)); // + = right wing down
    const pitchAngle = Math.asin(THREE.MathUtils.clamp(forward.y, -1, 1));

    // Throttle & airspeed (diving trades height for speed, climbing bleeds it).
    this.throttle = THREE.MathUtils.clamp(this.throttle + input.throttle * dt * 0.6, 0, 1);
    const target = MIN_SPEED + this.throttle * (MAX_SPEED - MIN_SPEED);
    this.speed += (target - this.speed) * 0.5 * dt - forward.y * 9.8 * dt;
    this.speed = THREE.MathUtils.clamp(this.speed, 15, MAX_SPEED * 1.4);

    // Angular rates (rad/s) in the plane's local frame.
    let pitchRate = input.pitch * 1.1;
    let rollRate = input.roll * 2.0;
    const yawRate = input.yaw * 0.45;

    // Gentle auto-levelling keeps it a toy: let go of the keys and the plane flies itself.
    if (input.roll === 0) rollRate -= bank * 1.6;
    if (input.pitch === 0) pitchRate -= pitchAngle * 0.35;
    // Stall: well below the slowest cruise the nose drops.
    if (this.speed < MIN_SPEED - 4) pitchRate -= (MIN_SPEED - 4 - this.speed) * 0.04;
    // Height limits: the nose is eased level near the floor and the ceiling instead of hitting a wall.
    const height = this.position.y - this.groundLevel();
    if (pitchAngle < 0 && height < FLOOR_AGL + LIMIT_MARGIN) {
      pitchRate -= pitchAngle * 3 * (1 - THREE.MathUtils.clamp((height - FLOOR_AGL) / LIMIT_MARGIN, 0, 1));
    } else if (pitchAngle > 0 && height > CEILING_AGL - LIMIT_MARGIN) {
      pitchRate -= pitchAngle * 3 * (1 - THREE.MathUtils.clamp((CEILING_AGL - height) / LIMIT_MARGIN, 0, 1));
    }

    const tmp = new THREE.Quaternion();
    q.multiply(tmp.setFromAxisAngle(AXIS_X, pitchRate * dt));
    q.multiply(tmp.setFromAxisAngle(AXIS_Z, -rollRate * dt));
    q.multiply(tmp.setFromAxisAngle(AXIS_Y, -yawRate * dt));
    // Banked turn: lift vector tilts, so the plane turns toward the low wing.
    q.premultiply(tmp.setFromAxisAngle(AXIS_Y, -Math.sin(bank) * 0.9 * dt));

    // Soft boundary: steer back toward the centre beyond the region radius.
    const dist = Math.hypot(this.position.x, this.position.z);
    this.warning = null;
    if (dist > MAX_RADIUS_M) {
      this.warning = `Leaving the ${REGION_NAME} area — turning back`;
      const toCenter = Math.atan2(-this.position.x, -this.position.z);
      const heading = Math.atan2(forward.x, forward.z);
      const diff = Math.atan2(Math.sin(toCenter - heading), Math.cos(toCenter - heading));
      q.premultiply(tmp.setFromAxisAngle(AXIS_Y, Math.sign(diff) * 0.6 * dt));
    }
    q.normalize();

    forward.set(0, 0, -1).applyQuaternion(q);
    const step = this.speed * dt;

    // Forward collision with buildings / 3D tiles.
    if (this.world && step > 0 && this.frame % 2 === 0) {
      this.raycaster.set(this.position, forward);
      this.raycaster.far = step * 2 + 6;
      const hit = this.raycaster.intersectObjects(this.world.colliders, true)[0];
      if (hit) return this.crash();
    }

    this.position.addScaledVector(forward, step);
    const level = this.groundLevel();
    this.position.y = THREE.MathUtils.clamp(this.position.y, level + FLOOR_AGL, level + CEILING_AGL);

    // Ground height under the plane.
    if (this.world && this.frame % 3 === 0) {
      this.raycaster.set(new THREE.Vector3(this.position.x, this.position.y + 50, this.position.z), new THREE.Vector3(0, -1, 0));
      this.raycaster.far = 6000;
      const hit = this.raycaster.intersectObjects(this.world.colliders, true)[0];
      const base = this.world.baseGround ?? -Infinity;
      this.groundY = Math.max(hit ? hit.point.y : -Infinity, base);
      if (!Number.isFinite(this.groundY)) this.groundY = this.position.y - 500;
    }
    if (this.position.y - this.groundY < 1.6) this.crash();
  }

  /** Street level under the plane: the flat ground of tile worlds, else whatever the last raycast hit. */
  private groundLevel(): number {
    return this.world?.baseGround ?? this.groundY;
  }

  /** Street height under (x, z): flat ground for tile worlds, else the last ground raycast. */
  private streetLevel(): number {
    if (this.world?.baseGround != null) return this.world.baseGround;
    if (this.world) {
      this.raycaster.set(new THREE.Vector3(this.position.x, this.position.y + 50, this.position.z), new THREE.Vector3(0, -1, 0));
      this.raycaster.far = 8000;
      const hit = this.raycaster.intersectObjects(this.world.colliders, true)[0];
      if (hit) return hit.point.y;
    }
    return 0;
  }

  /** Driving and walking: throttle / brake on W S (or ↑ ↓), steer with A D (or ← →); walls stop you. */
  private moveOnGround(dt: number) {
    if (this.travelMode === "fly" || dt === 0) return;
    const spec = GROUND_MODES[this.travelMode];
    const input = this.axes();
    const push = THREE.MathUtils.clamp(input.throttle + input.pitch, -1, 1);
    const steer = THREE.MathUtils.clamp(input.roll + input.yaw, -1, 1);

    if (push > 0) this.groundSpeed += (this.groundSpeed < 0 ? spec.brake : spec.accel) * push * dt;
    else if (push < 0) this.groundSpeed += (this.groundSpeed > 0 ? spec.brake : spec.accel) * push * dt;
    else this.groundSpeed -= Math.sign(this.groundSpeed) * Math.min(Math.abs(this.groundSpeed), spec.accel * 0.6 * dt);
    this.groundSpeed = THREE.MathUtils.clamp(this.groundSpeed, -spec.reverse, spec.maxSpeed);

    // Cars and bikes turn with speed (and reverse steering backwards); walkers can turn on the spot.
    const rolling = this.travelMode === "drive" ? 6 : this.travelMode === "bike" ? 2 : 0;
    const grip = rolling ? THREE.MathUtils.clamp(Math.abs(this.groundSpeed) / rolling, 0, 1) * Math.sign(this.groundSpeed || 1) : 1;
    const targetLean = this.travelMode === "bike" ? -steer * 0.35 * THREE.MathUtils.clamp(this.groundSpeed / spec.maxSpeed, 0, 1) : 0;
    this.lean += (targetLean - this.lean) * (1 - Math.exp(-6 * dt));
    this.bike.lean.rotation.z = this.lean;
    this.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(AXIS_Y, -steer * spec.turn * grip * dt));
    this.quaternion.normalize();

    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.quaternion);
    const step = this.groundSpeed * dt;
    if (this.world && Math.abs(step) > 0) {
      const dir = forward.clone().multiplyScalar(Math.sign(step));
      this.raycaster.set(new THREE.Vector3(this.position.x, this.position.y + 1, this.position.z), dir);
      this.raycaster.far = Math.abs(step) + (this.travelMode === "drive" ? 2.4 : this.travelMode === "bike" ? 1.1 : 0.6);
      if (this.raycaster.intersectObjects(this.world.colliders, true)[0]) {
        this.groundSpeed = 0;
        return;
      }
    }
    this.position.addScaledVector(forward, step);

    // Stay inside the region.
    const dist = Math.hypot(this.position.x, this.position.z);
    this.warning = null;
    if (dist > MAX_RADIUS_M) {
      this.warning = `That's the edge of the ${REGION_NAME} area`;
      this.position.multiplyScalar(MAX_RADIUS_M / dist);
    }
    if (this.frame % 3 === 0 || this.world?.baseGround != null) this.position.y = this.streetLevel();
    this.groundY = this.position.y;

    this.odometer += step;
    const model = this.travelMode === "drive" ? this.car : this.travelMode === "bike" ? this.bike : this.walker;
    if (this.travelMode === "drive") {
      for (const wheel of model.parts) wheel.rotation.x -= step / 0.42;
    } else if (this.travelMode === "bike") {
      const [front, rear, crank, left, right] = model.parts;
      front.rotation.x -= step / 0.34;
      rear.rotation.x -= step / 0.34;
      // Pedalling at a gear of about 2.2 wheel turns per crank turn; legs follow the pedals.
      crank.rotation.x -= step / 0.34 / 2.2;
      left.rotation.x = 0.55 + Math.sin(crank.rotation.x) * 0.45;
      right.rotation.x = 0.55 - Math.sin(crank.rotation.x) * 0.45;
    } else {
      const swing = Math.sin(this.odometer * 2.2) * Math.min(1, Math.abs(this.groundSpeed) / 2) * 0.6;
      model.parts[0].rotation.x = swing;
      model.parts[1].rotation.x = -swing;
    }
  }

  private updateModelVisibility() {
    const ground = this.travelMode !== "fly";
    this.plane.root.visible = !ground && !this.crashed && this.cameraMode !== "cockpit";
    this.car.root.visible = this.travelMode === "drive";
    this.walker.root.visible = this.travelMode === "walk";
    this.bike.root.visible = this.travelMode === "bike";
  }

  private applyAtmosphere() {
    const spec = ATMOSPHERES[this.atmosphere];
    const fog = this.scene.fog as THREE.Fog;
    fog.color.set(spec.haze);
    fog.near = spec.fogNear;
    fog.far = spec.fogFar;
    this.hemi.color.set(spec.hemiSky);
    this.hemi.groundColor.set(spec.hemiGround);
    this.hemi.intensity = spec.hemiIntensity;
    this.sun.color.set(spec.sun);
    this.sun.intensity = spec.sunIntensity;
    const el = THREE.MathUtils.degToRad(Math.max(spec.sunElevation, 8));
    const az = THREE.MathUtils.degToRad(spec.sunAzimuth);
    this.sunDirection.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)).normalize();
    this.cloudMaterial?.color.set(spec.clouds);
    this.world?.setNight?.(spec.night);
  }

  private crash() {
    if (this.crashed) return;
    this.crashed = true;
    this.crashTimer = 0;
    this.speed = 0;
    this.plane.root.visible = false;
    this.explosion.position.copy(this.position);
  }

  private updateCamera(dt: number) {
    const q = this.quaternion;
    const cam = this.camera;
    if (this.travelMode !== "fly") {
      const spec = GROUND_MODES[this.travelMode];
      const desired = spec.camera.clone().applyQuaternion(q).add(this.position);
      // Keep the camera out of the street and, roughly, out of walls (pull in toward the vehicle).
      desired.y = Math.max(desired.y, this.position.y + 1.2);
      if (this.world) {
        const toCam = desired.clone().sub(this.position);
        const length = toCam.length();
        this.raycaster.set(new THREE.Vector3(this.position.x, this.position.y + 1.5, this.position.z), toCam.normalize());
        this.raycaster.far = length;
        const hit = this.raycaster.intersectObjects(this.world.colliders, true)[0];
        if (hit) desired.copy(this.position).addScaledVector(toCam, Math.max(1.5, hit.distance - 0.6)).setY(desired.y);
      }
      const k = this.snapCamera ? 1 : 1 - Math.exp(-8 * dt);
      this.snapCamera = false;
      cam.position.lerp(desired, k);
      cam.up.set(0, 1, 0);
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
      cam.lookAt(forward.multiplyScalar(8).add(this.position).setY(this.position.y + spec.look));
      return;
    }
    if (this.cameraMode === "cockpit") {
      this.plane.root.visible = false;
      cam.position.copy(new THREE.Vector3(0, 1.2, -1.2).applyQuaternion(q).add(this.position));
      cam.quaternion.copy(q);
      return;
    }
    if (!this.crashed) this.plane.root.visible = true;

    const offset = this.cameraMode === "far" ? new THREE.Vector3(0, 14, 48) : new THREE.Vector3(0, 5, 19);
    // Follow heading & pitch but only part of the roll, so the horizon stays readable.
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
    const yaw = Math.atan2(-forward.x, -forward.z);
    const pitch = Math.asin(THREE.MathUtils.clamp(forward.y, -1, 1));
    const followQ = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch * 0.7, yaw, 0, "YXZ"));
    const desired = offset.applyQuaternion(followQ).add(this.position);
    const k = this.snapCamera ? 1 : 1 - Math.exp(-6 * dt);
    this.snapCamera = false;
    cam.position.lerp(desired, k);

    const planeUp = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
    cam.up.lerp(new THREE.Vector3(0, 1, 0).lerp(planeUp, 0.25), k).normalize();
    cam.lookAt(new THREE.Vector3().copy(forward).multiplyScalar(18).add(this.position));
  }

  /** Compass heading in degrees: 0 = north, 90 = east. */
  private headingDeg(): number {
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.quaternion);
    return (THREE.MathUtils.radToDeg(Math.atan2(forward.x, -forward.z)) + 360) % 360;
  }

  private emitHud() {
    const heading = this.headingDeg();
    const { lat, lon } = fromLocal(this.position.x, this.position.z);
    this.opts.onHud({
      speedKts: (this.travelMode === "fly" ? this.speed : Math.abs(this.groundSpeed)) * 1.944,
      altitudeFt: this.travelMode === "fly" ? Math.max(0, (this.position.y - this.groundLevel()) * 3.281) : 0,
      minAltitudeFt: FLOOR_AGL * 3.281,
      maxAltitudeFt: CEILING_AGL * 3.281,
      headingDeg: heading,
      throttle: this.throttle,
      crashed: this.crashed,
      holding: this.holding,
      cameraMode: this.cameraMode,
      travelMode: this.travelMode,
      atmosphere: this.atmosphere,
      mapLabel: this.world?.label ?? "Loading map…",
      attribution: this.world?.attribution ?? "",
      lat,
      lon,
      warning: this.warning,
    });
  }

  /** Soft billboard clouds scattered in a box that follows the plane. */
  private addClouds() {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const gradient = ctx.createRadialGradient(64, 64, 4, 64, 64, 64);
    gradient.addColorStop(0, "rgba(255,255,255,0.95)");
    gradient.addColorStop(0.45, "rgba(255,255,255,0.55)");
    gradient.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 128, 128);
    this.cloudTexture = new THREE.CanvasTexture(canvas);
    this.cloudTexture.colorSpace = THREE.SRGBColorSpace;
    this.cloudMaterial = new THREE.SpriteMaterial({ map: this.cloudTexture, transparent: true, depthWrite: false });

    const rand = (a: number, b: number) => a + Math.random() * (b - a);
    for (let i = 0; i < 60; i++) {
      const cloud = new THREE.Group();
      const puffs = 4 + Math.floor(Math.random() * 5);
      for (let p = 0; p < puffs; p++) {
        const puff = new THREE.Sprite(this.cloudMaterial);
        const size = rand(260, 520);
        puff.scale.set(size, size * 0.5, 1);
        puff.position.set(rand(-330, 330), rand(-30, 40), rand(-200, 200));
        cloud.add(puff);
      }
      cloud.position.set(
        this.position.x + rand(-CLOUD_RANGE, CLOUD_RANGE),
        rand(650, 1100),
        this.position.z + rand(-CLOUD_RANGE, CLOUD_RANGE),
      );
      this.clouds.push(cloud);
      this.scene.add(cloud);
    }
  }

  /** Clouds left far behind reappear ahead, so the sky never empties on a long flight. */
  private wrapClouds() {
    for (const cloud of this.clouds) {
      const dx = cloud.position.x - this.position.x;
      const dz = cloud.position.z - this.position.z;
      if (Math.abs(dx) > CLOUD_RANGE) cloud.position.x -= Math.sign(dx) * CLOUD_RANGE * 2;
      if (Math.abs(dz) > CLOUD_RANGE) cloud.position.z -= Math.sign(dz) * CLOUD_RANGE * 2;
    }
  }
}

/**
 * The sky: an equirectangular gradient from the zenith to a hazy horizon, with a soft sun
 * (or moon) glow painted where the light comes from.
 */
function createSkyTexture(spec: AtmosphereSpec): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const haze = `#${new THREE.Color(spec.haze).getHexString()}`;
    const [top, middle, horizon] = spec.sky;
    const gradient = ctx.createLinearGradient(0, 0, 0, canvas.height);
    gradient.addColorStop(0, top);
    gradient.addColorStop(0.3, middle);
    gradient.addColorStop(0.47, horizon);
    gradient.addColorStop(0.5, haze);
    gradient.addColorStop(1, haze);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Where the sun sits in three.js' equirectangular mapping: u from atan2(z, x), v from the elevation.
    const el = THREE.MathUtils.degToRad(spec.sunElevation);
    const az = THREE.MathUtils.degToRad(spec.sunAzimuth);
    const dir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
    const u = Math.atan2(dir.z, dir.x) / (2 * Math.PI) + 0.5;
    const v = Math.asin(dir.y) / Math.PI + 0.5;
    const cx = u * canvas.width;
    const cy = (1 - v) * canvas.height;
    for (const offset of [-canvas.width, 0, canvas.width]) {
      const glow = ctx.createRadialGradient(cx + offset, cy, 0, cx + offset, cy, 180);
      glow.addColorStop(0, spec.glow);
      glow.addColorStop(0.08, spec.glow);
      glow.addColorStop(0.1, spec.glow.replace(/[\d.]+\)$/, "0.45)"));
      glow.addColorStop(1, spec.glow.replace(/[\d.]+\)$/, "0)"));
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.mapping = THREE.EquirectangularReflectionMapping;
  return texture;
}
