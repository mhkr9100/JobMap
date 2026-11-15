import * as THREE from "three";

/**
 * JobMap's toy plane: a rounded, glossy high-wing courier in the pin colours
 * (yellow body, blue trim, map-pin roundel on the fin).
 * Model space: nose points to -Z, up is +Y, right wing is +X.
 * Roughly 8 m long with an 11 m wingspan.
 */
export interface PlaneModel {
  root: THREE.Group;
  propeller: THREE.Object3D;
  dispose: () => void;
}

const YELLOW = 0xfbbf24;
const BLUE = 0x2563eb;
const WHITE = 0xf8fafc;
const DARK = 0x1e293b;

export function createPlane(): PlaneModel {
  const root = new THREE.Group();
  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];

  const mat = (color: number, opts: Partial<THREE.MeshStandardMaterialParameters> = {}) => {
    const m = new THREE.MeshStandardMaterial({ color, roughness: 0.35, metalness: 0.05, ...opts });
    materials.push(m);
    return m;
  };
  const add = (geo: THREE.BufferGeometry, material: THREE.Material, x = 0, y = 0, z = 0, parent: THREE.Object3D = root) => {
    geometries.push(geo);
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    parent.add(mesh);
    return mesh;
  };
  /** Rounded slab lying along X (wings, tailplane): `span` tip to tip, `chord` front to back. */
  const slab = (span: number, chord: number, thickness: number) => {
    const geo = new THREE.CapsuleGeometry(chord / 2, span - chord, 8, 20);
    geo.rotateZ(Math.PI / 2);
    geo.scale(1, thickness / chord, 1);
    return geo;
  };

  const body = mat(YELLOW);
  const trim = mat(BLUE);
  const white = mat(WHITE);
  const dark = mat(DARK, { roughness: 0.7 });
  const glass = mat(0x7dd3fc, { roughness: 0.05, metalness: 0.4, transparent: true, opacity: 0.88 });

  // Teardrop fuselage: profile radius along the nose-to-tail axis, spun around it.
  const profile = [
    [0, -3.4],
    [0.45, -3.3],
    [0.78, -2.9],
    [0.96, -2.0],
    [1.0, -0.8],
    [0.92, 0.4],
    [0.7, 1.8],
    [0.45, 3.2],
    [0.25, 4.2],
    [0, 4.4],
  ].map(([radius, along]) => new THREE.Vector2(radius, along));
  const fuselage = new THREE.LatheGeometry(profile, 24);
  fuselage.rotateX(Math.PI / 2);
  add(fuselage, body);

  // Bubble canopy
  const canopy = new THREE.SphereGeometry(1, 20, 14);
  canopy.scale(0.72, 0.62, 1.25);
  add(canopy, glass, 0, 0.7, -1.0);

  // High wing on a pylon, with blue tips and bracing struts
  const pylon = new THREE.CapsuleGeometry(0.3, 0.5, 4, 10);
  pylon.scale(0.6, 1, 2);
  add(pylon, body, 0, 1.2, -0.7);
  add(slab(10.8, 1.9, 0.24), white, 0, 1.6, -0.7);
  for (const side of [-1, 1]) {
    const tip = new THREE.SphereGeometry(0.97, 16, 10);
    tip.scale(0.8, 0.14, 1.02);
    add(tip, trim, side * 4.7, 1.6, -0.7);
    const strut = add(new THREE.CylinderGeometry(0.05, 0.05, 2.2, 6), trim, side * 1.6, 0.8, -0.7);
    strut.rotation.z = -side * Math.atan2(1.6, 1.5);
  }

  // Tailplane and fin with the map-pin roundel
  add(slab(4.0, 1.1, 0.14), white, 0, 0.5, 3.9);
  const finGeo = new THREE.CapsuleGeometry(0.6, 0.9, 6, 14);
  finGeo.scale(0.1, 1, 1);
  const fin = add(finGeo, trim, 0, 1.25, 3.85);
  fin.rotation.x = 0.25;
  for (const side of [-1, 1]) {
    const disc = add(new THREE.CircleGeometry(0.34, 20), white, side * 0.07, 0.2, 0, fin);
    disc.rotation.y = (side * Math.PI) / 2;
    const dot = add(new THREE.CircleGeometry(0.14, 16), body, side * 0.075, 0.2, 0, fin);
    dot.rotation.y = (side * Math.PI) / 2;
  }

  // Chunky toy wheels
  for (const side of [-1, 1]) {
    const leg = add(new THREE.CylinderGeometry(0.07, 0.07, 0.9, 6), dark, side * 0.85, -0.8, -1.3);
    leg.rotation.z = side * 0.18;
    const wheel = new THREE.CylinderGeometry(0.4, 0.4, 0.3, 18);
    wheel.rotateZ(Math.PI / 2);
    add(wheel, dark, side * 0.95, -1.25, -1.3);
    const hub = new THREE.CylinderGeometry(0.16, 0.16, 0.32, 12);
    hub.rotateZ(Math.PI / 2);
    add(hub, body, side * 0.95, -1.25, -1.3);
  }
  const tailWheel = new THREE.CylinderGeometry(0.17, 0.17, 0.14, 12);
  tailWheel.rotateZ(Math.PI / 2);
  add(tailWheel, dark, 0, -0.45, 3.7);

  // Spinner + three rounded blades
  const propeller = new THREE.Group();
  propeller.position.set(0, 0, -3.45);
  const spinner = new THREE.SphereGeometry(0.42, 16, 12);
  spinner.scale(1, 1, 1.5);
  add(spinner, trim, 0, 0, 0, propeller);
  const bladeGeo = new THREE.CapsuleGeometry(0.14, 1.3, 4, 8);
  bladeGeo.scale(1, 1, 0.3);
  bladeGeo.translate(0, 0.95, -0.15);
  for (let i = 0; i < 3; i++) {
    const blade = add(bladeGeo, dark, 0, 0, 0, propeller);
    blade.rotation.z = (i * Math.PI * 2) / 3;
  }
  root.add(propeller);

  return {
    root,
    propeller,
    dispose: () => {
      geometries.forEach((g) => g.dispose());
      materials.forEach((m) => m.dispose());
    },
  };
}
