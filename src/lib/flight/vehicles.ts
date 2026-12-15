import * as THREE from "three";

/**
 * Ground vehicles for the drive and walk modes: a chunky toy car and a little walker.
 * Model space as for the plane: forward is -Z, up is +Y, origin on the ground.
 */
export interface GroundModel {
  root: THREE.Group;
  /** Wheels (car) or legs (walker), animated from the distance travelled. */
  parts: THREE.Object3D[];
  dispose: () => void;
}

function builder() {
  const root = new THREE.Group();
  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];
  const mat = (color: number, opts: Partial<THREE.MeshStandardMaterialParameters> = {}) => {
    const m = new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0.05, ...opts });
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
  const dispose = () => {
    geometries.forEach((g) => g.dispose());
    materials.forEach((m) => m.dispose());
  };
  return { root, mat, add, dispose };
}

/** Rounded box: a box with bevelled edges via a scaled capsule-ish extrusion is overkill; small radius boxes read fine. */
function roundedBox(w: number, h: number, d: number, r: number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  const x = -w / 2;
  const y = -h / 2;
  shape.moveTo(x + r, y);
  shape.lineTo(x + w - r, y);
  shape.quadraticCurveTo(x + w, y, x + w, y + r);
  shape.lineTo(x + w, y + h - r);
  shape.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  shape.lineTo(x + r, y + h);
  shape.quadraticCurveTo(x, y + h, x, y + h - r);
  shape.lineTo(x, y + r);
  shape.quadraticCurveTo(x, y, x + r, y);
  const geo = new THREE.ExtrudeGeometry(shape, { depth: d, bevelEnabled: true, bevelSize: r * 0.6, bevelThickness: r * 0.6, bevelSegments: 3, curveSegments: 4 });
  geo.translate(0, 0, -d / 2);
  // Extruded along Z: width is X, height Y, length Z.
  return geo;
}

export function createCar(): GroundModel {
  const { root, mat, add, dispose } = builder();
  const paint = mat(0xef4444, { roughness: 0.3 });
  const cream = mat(0xfff7e6);
  const glass = mat(0x93c5fd, { roughness: 0.1, metalness: 0.3 });
  const tyre = mat(0x1f2937, { roughness: 0.9 });
  const hub = mat(0xe5e7eb);
  const lamp = mat(0xfff3c4, { emissive: 0xffd27a, emissiveIntensity: 0.8 });

  add(roundedBox(1.9, 0.75, 4.1, 0.25), paint, 0, 0.75, 0);
  add(roundedBox(1.6, 0.7, 2.1, 0.25), cream, 0, 1.38, 0.25);
  add(new THREE.BoxGeometry(1.52, 0.5, 0.05), glass, 0, 1.42, -0.83);
  add(new THREE.BoxGeometry(1.52, 0.45, 0.05), glass, 0, 1.42, 1.33);
  add(new THREE.BoxGeometry(1.92, 0.12, 0.4), cream, 0, 0.98, -1.6);
  for (const x of [-0.6, 0.6]) add(new THREE.SphereGeometry(0.16, 10, 8), lamp, x, 0.85, -2.08);

  const wheels: THREE.Object3D[] = [];
  for (const [x, z] of [
    [-0.95, -1.35],
    [0.95, -1.35],
    [-0.95, 1.3],
    [0.95, 1.3],
  ]) {
    const wheel = new THREE.Group();
    wheel.position.set(x, 0.42, z);
    const t = add(new THREE.CylinderGeometry(0.42, 0.42, 0.32, 16), tyre, 0, 0, 0, wheel);
    t.rotation.z = Math.PI / 2;
    const h = add(new THREE.CylinderGeometry(0.2, 0.2, 0.34, 10), hub, 0, 0, 0, wheel);
    h.rotation.z = Math.PI / 2;
    root.add(wheel);
    wheels.push(wheel);
  }
  return { root, parts: wheels, dispose };
}

export function createWalker(): GroundModel {
  const { root, mat, add, dispose } = builder();
  const jacket = mat(0x2563eb);
  const skin = mat(0xf2c7a5);
  const pants = mat(0x334155);
  const bag = mat(0xfbbf24);
  add(new THREE.CapsuleGeometry(0.28, 0.55, 6, 12), jacket, 0, 1.25, 0);
  add(new THREE.SphereGeometry(0.22, 14, 12), skin, 0, 1.82, 0);
  add(new THREE.BoxGeometry(0.42, 0.45, 0.2), bag, 0, 1.3, 0.3);
  const legs: THREE.Object3D[] = [];
  for (const x of [-0.13, 0.13]) {
    const hip = new THREE.Group();
    hip.position.set(x, 0.85, 0);
    add(new THREE.CapsuleGeometry(0.09, 0.6, 4, 8), pants, 0, -0.42, 0, hip);
    root.add(hip);
    legs.push(hip);
  }
  return { root, parts: legs, dispose };
}

/**
 * A city bike with its rider. parts: [front wheel, rear wheel, crank, left leg, right leg];
 * the wheels and crank turn with the distance travelled and the legs follow the pedals.
 * The rider and bike sit in `lean`, which the engine tilts into turns.
 */
export function createBike(): GroundModel & { lean: THREE.Group } {
  const { root, mat, add, dispose } = builder();
  const lean = new THREE.Group();
  root.add(lean);
  const frame = mat(0x14b8a6, { roughness: 0.35 });
  const dark = mat(0x1f2937, { roughness: 0.8 });
  const chrome = mat(0xe5e7eb, { metalness: 0.4, roughness: 0.3 });
  const jacket = mat(0xf97316);
  const skin = mat(0xf2c7a5);
  const pants = mat(0x334155);
  const helmet = mat(0xfff7e6);
  const basket = mat(0xd4a373, { roughness: 0.8 });

  const R = 0.34;
  const wheels: THREE.Object3D[] = [];
  for (const z of [-0.55, 0.55]) {
    const wheel = new THREE.Group();
    wheel.position.set(0, R, z);
    const tyre = add(new THREE.TorusGeometry(R, 0.045, 8, 24), dark, 0, 0, 0, wheel);
    tyre.rotation.y = Math.PI / 2;
    for (let i = 0; i < 3; i++) {
      const spoke = add(new THREE.CylinderGeometry(0.012, 0.012, R * 2, 4), chrome, 0, 0, 0, wheel);
      spoke.rotation.x = (i * Math.PI) / 3;
    }
    lean.add(wheel);
    wheels.push(wheel);
  }

  // Frame: tubes between named points (x = 0 plane).
  const tube = (a: [number, number], b: [number, number], r = 0.03, material: THREE.Material = frame) => {
    const dy = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dy, dz);
    const m = add(new THREE.CylinderGeometry(r, r, len, 6), material, 0, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, lean);
    m.rotation.x = Math.atan2(dz, dy);
    return m;
  };
  const crankAt: [number, number] = [0.32, 0.05]; // [y, z]
  const seatAt: [number, number] = [0.85, 0.22];
  const headAt: [number, number] = [0.85, -0.42];
  tube([R, 0.55], crankAt);
  tube(crankAt, seatAt);
  tube(seatAt, headAt);
  tube(crankAt, headAt);
  tube(headAt, [R, -0.55]);
  tube([R, 0.55], seatAt, 0.025);
  tube([0.85, -0.42], [1.0, -0.38], 0.025, chrome);
  add(new THREE.CylinderGeometry(0.02, 0.02, 0.55, 6), chrome, 0, 1.0, -0.38, lean).rotation.z = Math.PI / 2;
  add(new THREE.BoxGeometry(0.16, 0.05, 0.26), dark, 0, 0.9, 0.24, lean);
  add(new THREE.BoxGeometry(0.3, 0.2, 0.22), basket, 0, 0.88, -0.62, lean);

  const crank = new THREE.Group();
  crank.position.set(0, crankAt[0], crankAt[1]);
  add(new THREE.BoxGeometry(0.03, 0.34, 0.04), chrome, 0.08, 0, 0, crank);
  add(new THREE.BoxGeometry(0.03, 0.34, 0.04), chrome, -0.08, 0, 0, crank).rotation.x = Math.PI;
  lean.add(crank);

  // Rider: leaning forward over the bars.
  const torso = add(new THREE.CapsuleGeometry(0.2, 0.42, 6, 12), jacket, 0, 1.28, 0.02, lean);
  torso.rotation.x = -0.5;
  add(new THREE.SphereGeometry(0.17, 14, 12), skin, 0, 1.62, -0.18, lean);
  add(new THREE.SphereGeometry(0.19, 14, 10, 0, Math.PI * 2, 0, Math.PI / 2), helmet, 0, 1.66, -0.18, lean);
  for (const x of [-0.2, 0.2]) {
    const arm = add(new THREE.CapsuleGeometry(0.055, 0.42, 4, 8), jacket, x, 1.2, -0.22, lean);
    arm.rotation.x = -1.0;
  }
  const legs: THREE.Object3D[] = [];
  for (const x of [-0.11, 0.11]) {
    const hip = new THREE.Group();
    hip.position.set(x, 0.95, 0.2);
    add(new THREE.CapsuleGeometry(0.075, 0.5, 4, 8), pants, 0, -0.3, 0, hip);
    lean.add(hip);
    legs.push(hip);
  }
  return { root, parts: [...wheels, crank, ...legs], dispose, lean };
}
