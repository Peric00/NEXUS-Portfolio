// The house in 3D: a precise model floating in space. Two floors, fixed camera views, no free rotation.
//
// How it stays sharp and smooth:
// - Drawn straight to the screen at its full resolution (see quality.ts), without post-processing. Glow is
//   painted: soft pictures in the scene, and light layers behind it that only the compositor moves.
// - A frame is drawn only when something in the scene changes. Pulses, dashes and fades of labels are CSS.
// - Built in short slices, so the page never locks. The ground floor is built after the upper one is shown.
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { Color } from "../api/types";
import { contactShadow, type Footprint } from "./contact";
import { daylightAt, swedishTime } from "./daylight";
import { assignFloor, installFloorLights } from "./floorLights";
import { softBox, worldUV } from "./geometry";
import { LOWER_LAYOUT, type LayoutItem } from "./lowerLayout";
import { fullPixelRatio, MotionQuality } from "./quality";
import { LD, LOWER, LW, LY, ROOMS, type DeviceId, type Floor, type RoomId, type V3, type View } from "./rooms";
import * as TX from "./textures";
export { LY, ROOMS, type DeviceId, type Floor, type RoomId };

  const W = 14, D = 7; // fictional loft
// Desktop overview.
const OVERVIEW: View = { cam: [1.2, 11.6, 14.2], tgt: [7, -0.4, 3.0] };
// Half the width the overview must keep visible (house is 14 m wide).

// Mobile: the camera keeps a fixed viewing direction and backs off / pans until
// the given box fits inside the part of the screen not covered by panels.
interface Frame { dir: V3; min: V3; max: V3; outline?: Floor }
const dirOf = (v: View): V3 => [v.cam[0] - v.tgt[0], v.cam[1] - v.tgt[1], v.cam[2] - v.tgt[2]];
// Portrait phones: from the guest-room corner, so the long house runs up the tall screen.
const PORTRAIT_DIR: V3 = [-8.8, 12.8, 3.9];
type FrameKey = RoomId | "overview" | "overviewPortrait" | "downOverview" | "downOverviewPortrait";
const FRAMES: Record<FrameKey, Frame> = {
  overview: { dir: dirOf(OVERVIEW), min: [-0.3, -1.2, -0.3], max: [14.3, 2.3, 6.8], outline: "up" },
  overviewPortrait: { dir: PORTRAIT_DIR, min: [-0.3, -1.2, -0.3], max: [14.3, 2.3, 6.8], outline: "up" },
  guest:    { dir: dirOf(ROOMS.guest), min: [0, 0, 0], max: [4, 2.3, 7] },
  allrum:   { dir: [-2.6, 6.2, 4.8], min: [4, 0, 0], max: [10.25, 2.3, 7] },
  // Desk, chair, PS5 and LED strips; a steeper angle keeps the camera above the walls.
  mitt:     { dir: [-2.4, 3.6, 3.25], min: [12.4, 0, 0.05], max: [14, 2.15, 2.75] },
  downOverview:         { dir: dirOf(OVERVIEW), min: [-0.3, LY - 0.5, -0.3], max: [LW + 0.3, LY + 2.3, LD + 0.3], outline: "down" },
  downOverviewPortrait: { dir: PORTRAIT_DIR, min: [-0.3, LY - 0.5, -0.3], max: [LW + 0.3, LY + 2.3, LD + 0.3], outline: "down" },
  ...Object.fromEntries(Object.entries(LOWER).map(([id, r]) => {
    const [x1, z1, x2, z2] = r.area, f = r.focus;
    return [id, f ? { dir: r.dir, min: [f[0], LY, f[1]], max: [f[2], LY + f[4], f[3]] }
                  : { dir: r.dir, min: [x1, LY, z1], max: [x2, LY + 1.1, z2] }];
  })) as Record<string, Frame>
} as Record<FrameKey, Frame>;
// Desktop has no measured panels: keep the ground-floor fits clear of the top-left and bottom panels.
const DESKTOP_INSETS = { top: 150, right: 24, bottom: 110, left: 24 };

export interface Insets { top: number; right: number; bottom: number; left: number }

export interface HouseHandlers {
  onRoom: (id: RoomId) => void;
  onDevice: (id: DeviceId) => void;
  onGaming: () => void;
  /** Samsung TV in the living room (no function yet). */
  onTv?: () => void;
}

/** Test/preview options. Production passes none: time is real Swedish time. */
export interface HouseOptions { hour?: number }

/** State of the 3D Gaming Mode link in "Mitt rum". active = both devices reported on. */
export interface GamingVisuals { active: boolean; disabled: boolean; busy: boolean; label: string }

/** Text and state of a device button in 3D ("Mitt rum"). */
export interface DeviceControlView { title: string; hint: string; tone: "on" | "off" | "unknown"; busy: boolean; disabled: boolean }

export interface DeviceVisuals {
  ps5: boolean | null; govee: boolean | null;
  /** The lamps' reported colour; null = the blue NEXUS sets. */
  goveeColor: Color | null;
  controls: { ps5: DeviceControlView; govee: DeviceControlView };
}

export interface House {
  setRoom(id: RoomId | null): void;
  /** Switch floor: flies through the stairs while the upper floor is lifted away. */
  setFloor(f: Floor): void;
  /** fit=true (mobile): frame views inside the uncovered screen area. fit=false: fixed desktop views. */
  setLayout(fit: boolean, insets: Insets, instant?: boolean): void;
  setDevices(v: DeviceVisuals): void;
  setGaming(v: GamingVisuals): void;
  dispose(): void;
}

const SLICE_MS = 6; // longest stretch of building before the page gets its turn

/** Resolves when the upper floor is ready to be shown. Rejects without WebGL, or when the signal is aborted. */
export async function createHouse(host: HTMLElement, labelLayer: HTMLElement, handlers: HouseHandlers,
  options: HouseOptions, signal: AbortSignal): Promise<House> {
  installFloorLights();
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  renderer.debug.checkShaderErrors = __NEXUS_MOCK__; // asking for errors makes the page wait for the compiler
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  // Nothing in the house moves: shadows are rendered once, not every frame.
  renderer.shadowMap.autoUpdate = false;
  const canvas = renderer.domElement;
  // Behind the house: the light it floats on, and the lamps' light in the space behind it.
  const under = document.createElement("div"), aura = document.createElement("div");
  under.className = "under"; aura.className = "aura";
  host.append(under, aura, canvas);

  const owned: { dispose(): void }[] = [renderer]; // to free on dispose
  const own = <T extends { dispose(): void }>(x: T) => { owned.push(x); return x; };
  let disposed = false;
  const freeAll = () => {
    disposed = true;
    owned.reverse().forEach((o) => o.dispose());
    renderer.forceContextLoss();
    host.replaceChildren(); labelLayer.replaceChildren();
  };
  const turn = new MessageChannel(), waiting: (() => void)[] = [];
  turn.port1.onmessage = () => waiting.shift()?.();
  let sliceStart = performance.now();
  /** Lets the page do its work if this slice has been long enough. */
  async function breathe() {
    if (performance.now() - sliceStart > SLICE_MS) {
      await new Promise<void>((r) => { waiting.push(r); turn.port2.postMessage(0); });
      sliceStart = performance.now();
    }
    if (signal.aborted || disposed) throw new DOMException("The house was closed", "AbortError");
  }

  try {
    return await build();
  } catch (e) {
    if (!disposed) freeAll();
    throw e;
  }

  async function build(): Promise<House> {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 200);
  const target = new THREE.Vector3();

  // Each floor is its own group: the upper floor is lifted away when the ground floor is shown.
  const upperGroup = new THREE.Group(), lowerGroup = new THREE.Group();
  lowerGroup.position.y = LY; lowerGroup.visible = false;
  scene.add(upperGroup, lowerGroup);
  const groupOf = (f: Floor) => f === "up" ? upperGroup : lowerGroup;
  // All lights are always in the scene (see floorLights.ts), upper floor first, and move with their floor.
  const floorLights: Record<Floor, THREE.Group> = { up: new THREE.Group(), down: new THREE.Group() };
  floorLights.down.position.y = LY;
  scene.add(floorLights.up, floorLights.down);
  let parent: THREE.Object3D = upperGroup;   // where the build helpers add meshes

  // Reflections (metal, glossy screen, varnished wood).
  await breathe();
  scene.environment = own(TX.studio());
  await breathe();

  /* ---------- Lights (intensities set by daylight + Gaming Mode) ---------- */
  const hemi = new THREE.HemisphereLight(0xbfd2ff, 0x1a1530, 1.1);
  scene.add(hemi);
  // One sun per floor (same direction), each with a shadow map of its own floor only.
  const suns = Object.fromEntries((["up", "down"] as const).map((f) => {
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(14.5, 13, 9.5); sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.0005; sun.shadow.normalBias = 0.025; sun.shadow.radius = 2.2;
    sun.shadow.autoUpdate = false;
    Object.assign(sun.shadow.camera, { left: -9.5, right: 9.5, top: 8, bottom: -8, near: 2, far: 40 });
    sun.target.position.set(6.8, 0, 3.6);
    floorLights[f].add(sun, sun.target);
    return [f, sun];
  })) as Record<Floor, THREE.DirectionalLight>;
  const dirtyShadows = new Set<Floor>(["up"]); // shadow maps to render in the next frame
  const ownShadowPass = () => {
    const shadowMap = renderer.shadowMap, renderShadowMap = shadowMap.render;
    shadowMap.render = (_lights, sc, cam) => {
      if (!dirtyShadows.size) return;
      const shown = { up: upperGroup.visible, down: lowerGroup.visible };
      for (const f of dirtyShadows) {
        upperGroup.visible = f === "up"; lowerGroup.visible = f === "down";
        suns[f].shadow.needsUpdate = shadowMap.needsUpdate = true;
        renderShadowMap.call(shadowMap, [suns[f]], sc, cam);
      }
      dirtyShadows.clear();
      upperGroup.visible = shown.up; lowerGroup.visible = shown.down;
    };
  };
  ownShadowPass();
  // A floor and its lights glide together, so its shadow map stays valid: only the matrix moves.
  function placeFloor(f: Floor, y: number) {
    const g = groupOf(f), l = floorLights[f];
    if (g.position.y === y && l.position.y === y) return;
    g.position.y = l.position.y = y;
    l.updateMatrixWorld(true);
    suns[f].shadow.updateMatrices(suns[f]);
  }

  // Warm room light (no visible fixtures), one per room, brighter at night. Created before anything is
  // built: the number of lights is part of every shader.
  const WH = 2.3, T = 0.12, SK = 0.08, ST = 0.014;
  const LAMPS: [Floor, number, number, RoomId | "klader", number][] = [
    ["up", 2.6, 2.6, "guest", 7], ["up", 8.2, 4.0, "allrum", 9], ["up", 12.2, 4.7, "mitt", 6.5], ["up", 2.7, 5.5, "klader", 3.4],
    ["down", 2.5, 2.0, "sovrum", 6], ["down", 1.5, 6.0, "sovrum2", 5], ["down", 6.5, 6.0, "entre", 4.4], ["down", 8.5, 2.0, "vardagsrum", 6.4],
    ["down", 4.0, 6.0, "kok", 5.4], ["down", 9.0, 6.0, "badrum", 3.4], ["down", 11.0, 6.0, "tvatt", 3]
  ];
  const lamps = LAMPS.map(([f, x, z, id, power]) => {
    const light = new THREE.PointLight(0xffb566, power, 6.5, 1.7); light.position.set(x, WH - 0.7, z);
    floorLights[f].add(light);
    return { light, room: id, power, base: power };
  });
  // Lights of the real devices: the LED strip behind the shelf, and the monitor when the PS5 is on.
  const ledLights = ([[13.72, 1.5, 0.35, 5.5], [13.72, 1.5, 1.75, 6.5]] as const).map(([x, y, z, reach]) => {
    const l = new THREE.PointLight(0x3f6cff, 0, reach, 1.35); l.position.set(x, y, z); floorLights.up.add(l); return l;
  });
  const screenLight = new THREE.PointLight(0x4f8dff, 0, 2.6, 1.6); screenLight.position.set(12.98, 1.16, 1.05); floorLights.up.add(screenLight);
  const UPPER_POINTS = floorLights.up.children.filter((o) => (o as THREE.PointLight).isPointLight).length;

  /* ---------- Materials ---------- */
  const tx = { floor: own(TX.woodFloor()) } as Record<"floor" | "grain" | "fabric" | "plaster" | "leather" | "tiles", THREE.CanvasTexture>;
  await breathe(); tx.grain = own(TX.woodGrain());
  await breathe(); tx.fabric = own(TX.fabric());
  await breathe(); tx.plaster = own(TX.plaster());
  await breathe(); tx.leather = own(TX.leather()); tx.tiles = own(TX.stoneTiles());
  await breathe();
  // Sharp texture filtering for floors and walls seen at an angle.
  for (const t of Object.values(tx)) t.anisotropy = 8;
  const uvScale = new WeakMap<THREE.Material, number>(); // texture tiles per metre (world UVs)
  const M = (c: number, o: THREE.MeshStandardMaterialParameters = {}, scale = 1) => {
    const m = new THREE.MeshStandardMaterial({ color: c, roughness: .8, ...o });
    uvScale.set(m, scale); return m;
  };
  const skyTex = { day: own(TX.sky("day")), night: own(TX.sky("night")) };
  await breathe();
  const poolTex = own(TX.softPool());
  await breathe();
  // Each floor has its own materials: it is lit by its own lamps and fades on its own.
  const makeMaterials = () => ({
    wall: M(0xced6e2, { map: tx.plaster, roughness: .92, vertexColors: true }, 0.5),
    cap: M(0xeef3ff, { roughness: .35, emissive: 0x7f9dff, emissiveIntensity: .2 }),
    skirting: M(0xf0f2f8, { roughness: .4 }),
    wood: M(0xc99a68, { map: tx.grain, roughness: .42 }, 1), white: M(0xeef0f6, { roughness: .32 }), dark: M(0x141829, { roughness: .5 }),
    plinth: M(0x0b1024, { roughness: .3, metalness: .55 }),
    edge: new THREE.MeshBasicMaterial({ color: new THREE.Color(0.16, 0.5, 1.9) }),
    fabric: M(0x3b4a92, { map: tx.fabric, roughness: .9 }, 2), sofa: M(0x5a45a0, { map: tx.fabric, roughness: .85 }, 2),
    pillow: M(0xe9ecfb, { map: tx.fabric, roughness: .85 }, 2), step: M(0xa9845c, { map: tx.grain, roughness: .5 }, 1),
    rug: M(0x46529a, { map: tx.fabric, roughness: 1 }, 3), rugEdge: M(0xe4dccb, { map: tx.fabric, roughness: 1 }, 3), accent: M(0x26a68a, { map: tx.fabric, roughness: .85 }, 2),
    chrome: M(0xd5dae6, { roughness: .16, metalness: 1 }), frameDark: M(0x2a2420, { map: tx.grain, roughness: .45 }, 2),
    door: M(0xf2f4f9, { roughness: .35 }),
    clothes: [0x2b3a77, 0x9a2d42, 0xe2dccd, 0x357a5f, 0x1c1c24, 0xc08f48, 0x6f82c4].map((c) => M(c, { map: tx.fabric, roughness: .9 }, 3)),
    window: new THREE.MeshBasicMaterial({ map: skyTex.night })
  });
  let mat = makeMaterials();
  const windowMats = [mat.window];
  const floorMat = (tint: number) => M(tint, { map: tx.floor, roughness: .38 }, 0.5);
  const tileMat = (tint: number) => M(tint, { map: tx.tiles, roughness: .25 }, 1 / 1.2);
  const floorMats: Record<RoomId | "klader" | "klader2", THREE.MeshStandardMaterial> = {
    guest: floorMat(0xf0e4f2), klader: floorMat(0xf2e8da), klader2: floorMat(0xf2e8da), allrum: floorMat(0xffffff), mitt: floorMat(0xe2e6fb),
    sovrum: floorMat(0xf0e4f2), sovrum2: floorMat(0xf4e6ea), entre: floorMat(0xf6eee0), vardagsrum: floorMat(0xffffff),
    kok: floorMat(0xfaf4e8), badrum: tileMat(0xc3cbe0), tvatt: tileMat(0xc9cedc)
  };

  /* ---------- Geometry helpers ---------- */
  let statics: THREE.Mesh[] = [];             // merged into a few draw calls when a floor is finished
  const keep = new Set<THREE.Object3D>();     // clickable / special meshes stay separate
  const containers = new Set<THREE.Object3D>([upperGroup, lowerGroup]); // pieces are merged within these

  function piece(g: THREE.BufferGeometry, x1: number, z1: number, x2: number, z2: number, y0: number, h: number, m: THREE.Material, cast: boolean) {
    const b = new THREE.Mesh(g, m);
    b.position.set((x1 + x2) / 2, y0 + h / 2, (z1 + z2) / 2);
    b.castShadow = cast; b.receiveShadow = true;
    parent.add(b); statics.push(b); return b;
  }
  // box from plan measurements: x1..x2, z1..z2, y0..y0+h
  function box(x1: number, z1: number, x2: number, z2: number, y0: number, h: number, m: THREE.Material, cast = true) {
    const g = new THREE.BoxGeometry(Math.abs(x2 - x1), h, Math.abs(z2 - z1));
    if (m === mat.wall) {
      // Walls: a little darker towards the floor, and a crisp light edge along the top.
      const p = g.attributes.position, c = new Float32Array(p.count * 3);
      for (let i = 0; i < p.count; i++) c.fill(0.66 + 0.34 * ((p.getY(i) + h / 2 + y0) / WH), i * 3, i * 3 + 3);
      g.setAttribute("color", new THREE.BufferAttribute(c, 3));
      if (Math.abs(y0 + h - WH) < 1e-6) {
        const e = 0.006, [a, b] = [Math.min(x1, x2), Math.max(x1, x2)], [q, r] = [Math.min(z1, z2), Math.max(z1, z2)];
        piece(new THREE.BoxGeometry(b - a + 2 * e, 0.03, r - q + 2 * e), a, q, b, r, WH, 0.03, mat.cap, false);
      }
    }
    return piece(g, x1, z1, x2, z2, y0, h, m, cast);
  }
  // Same, with rounded edges (furniture).
  function rbox(x1: number, z1: number, x2: number, z2: number, y0: number, h: number, m: THREE.Material, radius = 0.03, cast = true) {
    const w = Math.abs(x2 - x1), d = Math.abs(z2 - z1);
    const r = Math.min(radius, Math.min(w, h, d) / 2 - 0.002);
    if (r < 0.004) return box(x1, z1, x2, z2, y0, h, m, cast);
    return piece(rounded(w, h, d, r), x1, z1, x2, z2, y0, h, m, cast);
  }
  // Large radii (cushions) need real curves; everything else gets the light version.
  function rounded(w: number, h: number, d: number, r: number): THREE.BufferGeometry {
    if (r < 0.045) return softBox(w, h, d, r);
    const g = new RoundedBoxGeometry(w, h, d, 2, r);
    g.clearGroups(); g.setIndex(Array.from({ length: g.attributes.position.count }, (_, i) => i));
    return g;
  }

  // Walls get skirting boards on the sides that face a room.
  function wall(x1: number, z1: number, x2: number, z2: number, sides: -1 | 1 | 0 = 0) {
    const along = x1 === x2 ? "z" : "x";
    const w = along === "z" ? box(x1 - T / 2, z1, x1 + T / 2, z2, 0, WH, mat.wall) : box(x1, z1 - T / 2, x2, z1 + T / 2, 0, WH, mat.wall);
    for (const s of sides === 0 ? [-1, 1] : [sides]) {
      if (along === "z") box(x1 + s * (T / 2) - (s < 0 ? ST : 0), z1, x1 + s * (T / 2) + (s > 0 ? ST : 0), z2, 0, SK, mat.skirting, false);
      else box(x1, z1 + s * (T / 2) - (s < 0 ? ST : 0), x2, z1 + s * (T / 2) + (s > 0 ? ST : 0), 0, SK, mat.skirting, false);
    }
    return w;
  }
  /** Low front wall: you can see in over it. */
  function lowWall(x1: number, z: number, x2: number) {
    box(x1, z - T / 2, x2, z + T / 2, 0, 0.33, mat.wall); box(x1 - 0.006, z - T / 2 - 0.006, x2 + 0.006, z + T / 2 + 0.006, 0.33, 0.03, mat.cap, false);
  }
  /** A thin line of light round the base. */
  function edgeLight(w: number, d: number) {
    const o = 0.3, e = 0.312, y = -0.2, h = 0.022;
    box(-e, d + o, w + e, d + e, y, h, mat.edge, false); box(-e, -e, w + e, -o, y, h, mat.edge, false);
    box(-e, -e, -o, d + e, y, h, mat.edge, false); box(w + o, -e, w + e, d + e, y, h, mat.edge, false);
  }

  /* Upper floor: 14 x 6.5 m */
  const G = 4, R = 10.25;
  const clickables: THREE.Object3D[] = [];
  function floor(id: RoomId, x1: number, z1: number, x2: number, z2: number) {
    const f = box(x1, z1, x2, z2, -0.1, 0.1, floorMats[id], false);
    f.userData = { kind: "room", id }; clickables.push(f); keep.add(f); return f;
  }
  const GZ = D;
  floor("guest", 0, 0, G, GZ);

  // One flight, with level landings clear of the cabinet and front wall.
  const rises = 20, rise = -LY / rises, run = 0.24;
  const split = 7; // upper slab depth in risers
  const SX1 = 5.12, SX2 = 6.28, SZ1 = 1.9, SB = -split * rise;
  // The final steps on the lower floor can pass under the front landing.
  const SZ2 = SZ1 + (rises - 2) * run;
  floor("allrum", G, 0, SX1, D);
  floor("allrum", SX1, 0, SX2, SZ1);
  floor("allrum", SX1, SZ2, SX2, D);
  floor("allrum", SX2, 0, R, D);
  floor("mitt", R, 0, W, D);

  box(-0.3, -0.3, SX1, D + 0.3, SB, -0.1 - SB, mat.plinth, false);
  box(SX2, -0.3, W + 0.3, D + 0.3, SB, -0.1 - SB, mat.plinth, false);
  box(SX1, -0.3, SX2, SZ1, SB, -0.1 - SB, mat.plinth, false);
  box(SX1, SZ2, SX2, D + 0.3, SB, -0.1 - SB, mat.plinth, false);
  edgeLight(W, D);
  await breathe();

  // outer walls (front wall low so you can see in)
  wall(0, 0, W, 0, 1); wall(0, 0, 0, D, 1); wall(W, 0, W, D, -1);
  lowWall(0, D, W);
  // inner walls with door openings
  wall(G, 0, G, 2); wall(G, 3, G, 4.5);
  wall(R, 2, R, 4); wall(R, 5, R, D);


  // Doors: slightly open, with header, frame (karm) and lever handles
  function door(hx: number, hz: number, alongZ: boolean, w: number, open: number) {
    const g = new THREE.Group(); g.position.set(hx, 0, hz);
    g.rotation.y = (alongZ ? -Math.PI / 2 : 0) + open;
    const leaf = new THREE.Mesh(rounded(w - 0.02, 2.0, 0.04, 0.008), mat.door);
    leaf.position.set(w / 2, 1.0, 0); leaf.castShadow = true; leaf.receiveShadow = true;
    const lever = new THREE.Mesh(rounded(0.13, 0.022, 0.09, 0.008), mat.chrome); lever.position.set(w - 0.12, 1.0, 0);
    const rose = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.07, 16), mat.chrome);
    rose.rotation.x = Math.PI / 2; rose.position.set(w - 0.08, 1.0, 0);
    g.add(leaf, lever, rose); parent.add(g);
    const F = 0.04, FD = T / 2 + 0.015; // frame width and half depth
    if (alongZ) {
      box(hx - T / 2, hz, hx + T / 2, hz + w, 2.05, WH - 2.05, mat.wall);
      box(hx - FD, hz - F, hx + FD, hz, 0, 2.08, mat.skirting); box(hx - FD, hz + w, hx + FD, hz + w + F, 0, 2.08, mat.skirting);
      box(hx - FD, hz - F, hx + FD, hz + w + F, 2.04, F, mat.skirting);
    } else {
      box(hx, hz - T / 2, hx + w, hz + T / 2, 2.05, WH - 2.05, mat.wall);
      box(hx - F, hz - FD, hx, hz + FD, 0, 2.08, mat.skirting); box(hx + w, hz - FD, hx + w + F, hz + FD, 0, 2.08, mat.skirting);
      box(hx - F, hz - FD, hx + w + F, hz + FD, 2.04, F, mat.skirting);
    }
  }
  door(G, 2, true, 1, -0.9);
  door(R, 4, true, 1, 1.0);

  await breathe();

  // Shared workbench in the demo studio
  rbox(0.3, 0.2, 3.7, 1.0, 0, 0.75, mat.wood, 0.04);
  rbox(0.5, 3.2, 3.5, 5.5, 0, 0.02, mat.rug, 0.01);





  function rack(x: number, z1: number, z2: number, seed: number) {
    box(x - 0.02, z1, x + 0.02, z1 + 0.04, 0, 1.6, mat.chrome); box(x - 0.02, z2 - 0.04, x + 0.02, z2, 0, 1.6, mat.chrome);
    box(x - 0.015, z1, x + 0.015, z2, 1.58, 0.03, mat.chrome);
    box(x - 0.14, z1, x + 0.14, z1 + 0.06, 0, 0.03, mat.chrome); box(x - 0.14, z2 - 0.06, x + 0.14, z2, 0, 0.03, mat.chrome);
    const n = Math.floor((z2 - z1 - 0.2) / 0.14);
    for (let i = 0; i < n; i++) { const z = z1 + 0.12 + i * 0.14; rbox(x - 0.18, z, x + 0.18, z + 0.03, 0.86, 0.7, mat.clothes[(i + seed) % mat.clothes.length], 0.012); }
  }
  rack(0.4, 1.4, 2.9, 2);










  await breathe();
  // Living area: rug, TV bench + TV, stairs, sofa with cushions
  rbox(7.35, 2.0, 9.55, 4.6, 0, 0.01, mat.rugEdge, 0.004, false);   // rug with a light border
  rbox(7.45, 2.1, 9.45, 4.5, 0, 0.014, mat.rug, 0.005, false);
  rbox(7.3, 0.12, 9.3, 0.6, 0, 0.5, mat.wood, 0.025);
  rbox(7.6, 0.3, 9.0, 0.36, 0.55, 0.8, mat.dark, 0.012);
  box(8.25, 0.25, 8.35, 0.4, 0.5, 0.06, mat.dark);
  rbox(5.55, 0.12, 6.95, 0.75, 0, 0.42, mat.wood, 0.02);
  rbox(5.52, 0.09, 6.98, 0.78, 0.42, 0.05, M(0x9c7f58, { map: tx.grain, roughness: .5 }), 0.015);
  box(5.55, 0.74, 6.95, 0.76, 0.36, 0.015, mat.dark, false);
  box(6.15, 0.75, 6.35, 0.78, 0.3, 0.04, mat.chrome);
  // Each cutaway shows only its part of the same staircase.
  function stairs(floorY: number) {
    const upper = floorY === 0;
    const base = upper ? SB - 0.06 : 0;
    for (let i = upper ? 1 : split + 1; i <= (upper ? split : rises - 1); i++) {
      const top = -i * rise - floorY;
      const z = SZ1 + (i - 1) * run;
      box(SX1, z, SX2, z + run, base, top - base - 0.045, mat.wood);
      rbox(SX1, z, SX2, z + run + 0.018, top - 0.045, 0.045, mat.step, 0.009);
    }
  }
  stairs(0);
  // Close the cutaway in shadow when the lower storey is hidden.
  box(SX1, SZ1 + split * run, SX2, SZ2, SB - 0.06, 0.04, mat.dark, false);
  // Guard three sides of the opening. Leave the top landing unobstructed.
  const left = SX1 - 0.05, right = SX2 + 0.05, end = SZ2 + 0.02;
  for (const x of [left, right]) {
    rbox(x - 0.035, SZ1, x + 0.035, end + 0.035, 0.87, 0.065, mat.wood, 0.015);
    for (let i = 0; i <= 16; i++) {
      const z = SZ1 + (end - SZ1) * i / 16;
      box(x - 0.018, z - 0.018, x + 0.018, z + 0.018, 0, 0.87, mat.dark);
    }
  }
  rbox(left - 0.035, end - 0.035, right + 0.035, end + 0.035, 0.87, 0.065, mat.wood, 0.015);
  for (let i = 1; i < 5; i++) {
    const x = left + (right - left) * i / 5;
    box(x - 0.018, end - 0.018, x + 0.018, end + 0.018, 0, 0.87, mat.dark);
  }
  rbox(6.9, 5.0, 10.0, 5.6, 0, 0.45, mat.sofa, 0.06); rbox(6.9, 5.35, 10.0, 5.6, 0.45, 0.4, mat.sofa, 0.06);
  rbox(6.9, 4.2, 7.5, 5.0, 0, 0.45, mat.sofa, 0.06); rbox(9.4, 4.2, 10.0, 5.0, 0, 0.45, mat.sofa, 0.06);
  rbox(7.55, 4.25, 9.35, 5.32, 0.45, 0.1, mat.sofa, 0.05);                    // seat cushion
  rbox(7.7, 5.15, 8.25, 5.33, 0.55, 0.38, mat.pillow, 0.07);                  // throw pillows
  rbox(8.4, 5.15, 8.95, 5.33, 0.55, 0.38, mat.accent, 0.07);
  rbox(9.1, 5.17, 9.38, 5.33, 0.55, 0.3, mat.pillow, 0.06);

  await breathe();
  // Gaming desk and accent bench
  rbox(10.7, 6.1, 13.6, 6.7, 0, 0.48, mat.sofa, 0.05);


  rbox(13.15, 0.15, 13.9, 1.95, 0.72, 0.05, mat.wood, 0.015);
  box(13.15, 0.15, 13.9, 0.2, 0, 0.72, mat.white);
  box(13.15, 1.9, 13.9, 1.95, 0, 0.72, mat.white);
  box(13.55, 0.15, 13.62, 1.95, 0.77, 1.05, mat.white);
  rbox(13.15, 0.15, 13.62, 1.95, 1.82, 0.04, mat.wood, 0.012);
  box(13.15, 0.15, 13.62, 0.2, 0.77, 1.05, mat.white);
  box(13.15, 1.9, 13.62, 1.95, 0.77, 1.05, mat.white);

  await breathe();
  // Office chair in soft black leather, facing the desk
  {
    const leather = M(0x1d1f2a, { map: tx.leather, roughness: .36 });
    const chair = new THREE.Group();
    const add = (geo: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number, rz = 0, ry = 0) => {
      const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.rotation.set(0, ry, rz);
      o.castShadow = true; chair.add(o); return o;
    };
    for (let k = 0; k < 5; k++) {
      const a = k / 5 * Math.PI * 2;
      add(new THREE.BoxGeometry(0.3, 0.03, 0.04), mat.chrome, Math.cos(a) * 0.15, 0.08, Math.sin(a) * 0.15, 0, -a);
      add(new THREE.SphereGeometry(0.035, 12, 8), mat.dark, Math.cos(a) * 0.3, 0.035, Math.sin(a) * 0.3);
    }
    add(new THREE.CylinderGeometry(0.03, 0.03, 0.34, 12), mat.chrome, 0, 0.25, 0);
    add(rounded(0.52, 0.11, 0.52, 0.045), leather, 0, 0.47, 0);
    add(rounded(0.09, 0.66, 0.48, 0.04), leather, -0.25, 0.88, 0, 0.12);
    add(rounded(0.08, 0.16, 0.3, 0.035), leather, -0.33, 1.28, 0, 0.12);
    for (const s of [-1, 1]) {
      add(new THREE.BoxGeometry(0.03, 0.18, 0.03), mat.chrome, 0, 0.6, s * 0.25);
      add(rounded(0.3, 0.04, 0.07, 0.015), leather, 0.02, 0.7, s * 0.25);
    }
    chair.position.set(12.65, 0, 1.1);
    parent.add(chair);
  }

  // Monitor: glossy black panel + home screen shown only when the PS5 reports ON
  const screenMat = M(0x05060a, { roughness: .1, metalness: .2 });
  box(13.38, 1.0, 13.42, 1.1, 0.77, 0.15, mat.dark);
  box(13.32, 0.72, 13.36, 1.38, 0.92, 0.38, screenMat);
  let homeTex = own(TX.consoleHome(""));
  const homeMat = new THREE.MeshBasicMaterial({ map: homeTex });
  const home = new THREE.Mesh(new THREE.PlaneGeometry(0.64, 0.36), homeMat);
  home.rotation.y = -Math.PI / 2; home.position.set(13.316, 1.11, 1.05); home.visible = false;
  parent.add(home);

  // Living-room TV picture
  const tvMat = new THREE.MeshBasicMaterial({ map: own(TX.tvAmbient()) });
  const tv = new THREE.Mesh(new THREE.PlaneGeometry(1.34, 0.74), tvMat);
  tv.position.set(8.3, 0.95, 0.362); parent.add(tv);

  // Additive light pictures: the glow around a light source, painted instead of calculated.
  const glowTex = own(TX.radialGlow("255,255,255"));
  const glowMaterial = () => new THREE.MeshBasicMaterial({ map: glowTex, transparent: true, opacity: 0, blending: THREE.AdditiveBlending,
    depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
  /** A picture of light on a wall or floor, cut to a1..a2 x b1..b2 around its centre (metres). */
  function glowPlane(m: THREE.Material, size: number, [a1, a2, b1, b2]: [number, number, number, number]) {
    const g = new THREE.PlaneGeometry(a2 - a1, b2 - b1), uv = g.attributes.uv, p = g.attributes.position;
    for (let i = 0; i < uv.count; i++) {
      const a = p.getX(i) + (a1 + a2) / 2, b = p.getY(i) + (b1 + b2) / 2;
      uv.setXY(i, a / size + 0.5, b / size + 0.5); p.setXY(i, a, b);
    }
    const o = new THREE.Mesh(g, m); parent.add(o); return o;
  }

  // PS5
  const ps5 = new THREE.Group();
  const ps5Body = new THREE.Mesh(rounded(0.1, 0.4, 0.26, 0.02), mat.white);
  const ps5Core = new THREE.Mesh(rounded(0.11, 0.38, 0.06, 0.01), mat.dark);
  const ps5LightMat = new THREE.MeshBasicMaterial({ color: 0x10162c });
  const ps5Light = new THREE.Mesh(new THREE.BoxGeometry(0.115, 0.36, 0.012), ps5LightMat);
  ps5Body.castShadow = true;
  ps5.add(ps5Body, ps5Core, ps5Light);
  ps5.position.set(13.32, 0.97, 0.42);
  parent.add(ps5);
  ps5.traverse((o) => { o.userData = { kind: "device", id: "ps5" }; if ((o as THREE.Mesh).isMesh) clickables.push(o); });
  const ps5Halo = new THREE.Sprite(own(new THREE.SpriteMaterial({ map: glowTex, color: 0x4f9dff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false })));
  ps5Halo.position.set(13.2, 0.98, 0.42); ps5Halo.scale.setScalar(0.95); parent.add(ps5Halo);

  // LED strip behind the shelf wall (Govee), its light on the wall and on the desk side of the floor
  const ledMat = new THREE.MeshBasicMaterial({ color: 0x10162c });
  const led = box(13.7, 0.2, 13.74, 1.9, 0.8, 1.0, ledMat, false);
  led.userData = { kind: "device", id: "govee" }; clickables.push(led); keep.add(led);
  const ledWallMat = glowMaterial(), ledFloorMat = glowMaterial();
  const ledWall = glowPlane(ledWallMat, 5.2, [-1.0, 2.6, -1.35, 1.0]);
  ledWall.rotation.y = -Math.PI / 2; ledWall.position.set(W - T / 2 - 0.006, 1.3, 1.05); 
  const ledBack = glowPlane(ledWallMat, 4.2, [-2.6, 0, -1.3, 1.0]);
  ledBack.position.set(W - T / 2, 1.3, T / 2 + 0.006);
  const ledFloor = glowPlane(ledFloorMat, 5.6, [-2.6, 0, -2.7, 0.98]);
  ledFloor.rotation.x = -Math.PI / 2; ledFloor.position.set(W - T / 2, 0.02, 1.05);
  await breathe();

  /* ---------- Windows with sky, paintings, plants, room light ---------- */
  const pools: THREE.Mesh[] = [];
  // Sky planes keep the texture's proportions (crop instead of stretch), e.g. in the tall balcony door.
  function skyPlane(w: number, h: number) {
    const g = new THREE.PlaneGeometry(w, h), uv = g.attributes.uv;
    const sx = w >= h ? 1 : w / h, sy = h >= w ? 1 : h / w;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, 0.5 + (uv.getX(i) - 0.5) * sx, 0.5 + (uv.getY(i) - 0.5) * sy);
    return new THREE.Mesh(g, mat.window);
  }
  function lightPool(w: number) {
    // Lifted off the floor and depth-offset so it never z-fights (speckles) with the floor or rug.
    const pool = new THREE.Mesh(new THREE.PlaneGeometry(w * 1.5, 1.5),
      new THREE.MeshBasicMaterial({ map: poolTex, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }));
    pool.rotation.x = -Math.PI / 2; pools.push(pool);
    return pool;
  }
  // Wall-mounted box in wall-local coordinates: along = position on the wall, out = distance from the wall surface.
  // axis: "back" = wall z=0, "left" = wall x=0, "right" = wall x=W (all facing into the house).
  type WallAxis = "back" | "left" | "right";
  let wallW = W; // x of the right outer wall for the floor being built
  function onWall(axis: WallAxis, a1: number, a2: number, o1: number, o2: number, y0: number, h: number, m: THREE.Material, r = 0.01) {
    const s = T / 2;
    if (axis === "back") return rbox(a1, s + o1, a2, s + o2, y0, h, m, r);
    if (axis === "left") return rbox(s + o1, a1, s + o2, a2, y0, h, m, r);
    return rbox(wallW - s - o2, a1, wallW - s - o1, a2, y0, h, m, r);
  }
  function placeOnWall(axis: WallAxis, o: THREE.Object3D, along: number, y: number, out: number) {
    const s = T / 2;
    if (axis === "back") o.position.set(along, y, s + out);
    else if (axis === "left") { o.rotation.y = Math.PI / 2; o.position.set(s + out, y, along); }
    else { o.rotation.y = -Math.PI / 2; o.position.set(wallW - s - out, y, along); }
  }
  function windowOn(axis: WallAxis, a1: number, a2: number, y1: number, y2: number) {
    const w = a2 - a1, h = y2 - y1, c = (a1 + a2) / 2, F = 0.05;
    const glass = skyPlane(w, h); placeOnWall(axis, glass, c, (y1 + y2) / 2, 0.004);
    const pool = lightPool(w); placeOnWall(axis, pool, c, 0.03, 0.75); pool.rotation.set(-Math.PI / 2, 0, axis === "back" ? 0 : Math.PI / 2);
    onWall(axis, a1 - F, a1, 0, 0.05, y1 - F, h + 2 * F, mat.skirting); onWall(axis, a2, a2 + F, 0, 0.05, y1 - F, h + 2 * F, mat.skirting);
    onWall(axis, a1, a2, 0, 0.05, y2, F, mat.skirting); onWall(axis, a1, a2, 0, 0.05, y1 - F, F, mat.skirting);
    onWall(axis, c - 0.02, c + 0.02, 0, 0.04, y1, h, mat.skirting, 0.008);                       // mullion
    onWall(axis, a1 - 0.08, a2 + 0.08, 0, 0.13, y1 - F - 0.03, 0.04, mat.skirting);              // sill
    parent.add(glass, pool);
  }
  // Full-height glazed balcony door with frame, mid rail, threshold and lever handle.
  function balconyDoor(axis: WallAxis, a1: number, a2: number, top: number) {
    const w = a2 - a1, c = (a1 + a2) / 2, F = 0.06, y1 = 0.04;
    const glass = skyPlane(w - 2 * F, top - y1 - 2 * F); placeOnWall(axis, glass, c, (y1 + top) / 2, 0.004);
    const pool = lightPool(w); placeOnWall(axis, pool, c, 0.03, 0.8); pool.rotation.set(-Math.PI / 2, 0, axis === "back" ? 0 : Math.PI / 2);
    onWall(axis, a1 - 0.04, a1 + F, 0, 0.06, 0, top + 0.04, mat.skirting); onWall(axis, a2 - F, a2 + 0.04, 0, 0.06, 0, top + 0.04, mat.skirting);
    onWall(axis, a1 - 0.04, a2 + 0.04, 0, 0.06, top - F, F + 0.04, mat.skirting);                // head
    onWall(axis, a1, a2, 0, 0.06, 0, y1 + F, mat.skirting);                                     // bottom rail
    onWall(axis, a1, a2, 0, 0.05, 0.95, 0.05, mat.skirting, 0.008);                             // mid rail
    onWall(axis, a1 - 0.04, a2 + 0.04, 0, 0.1, 0, 0.02, mat.chrome, 0.005);                    // threshold
    onWall(axis, a2 - F - 0.02, a2 - F + 0.005, 0.06, 0.1, 0.92, 0.2, mat.chrome, 0.008);       // handle grip
    onWall(axis, a2 - F - 0.1, a2 - F + 0.005, 0.06, 0.085, 1.02, 0.022, mat.chrome, 0.008);   // lever
    parent.add(glass, pool);
  }
  await breathe();
  windowOn("left", 3, 5, 0.9, 2); windowOn("right", 3, 5, 0.9, 2);





  function paintingOn(axis: "back" | "x", at: number, a1: number, a2: number, y1: number, y2: number, seed: number, palette: string[]) {
    const w = a2 - a1, h = y2 - y1, c = (a1 + a2) / 2, F = 0.035;
    const art = new THREE.Mesh(new THREE.PlaneGeometry(w, h), M(0xffffff, { map: own(TX.painting(seed, palette)), roughness: .6 }));
    if (axis === "back") {
      rbox(a1 - F, at, a2 + F, at + 0.03, y1 - F, h + 2 * F, mat.frameDark, 0.008);
      art.position.set(c, (y1 + y2) / 2, at + 0.032);
    } else {
      rbox(at, a1 - F, at + 0.03, a2 + F, y1 - F, h + 2 * F, mat.frameDark, 0.008);
      art.rotation.y = Math.PI / 2; art.position.set(at + 0.032, (y1 + y2) / 2, c);
    }
    art.receiveShadow = true; parent.add(art);
  }
  paintingOn("back", T / 2, 1.5, 2.5, 1.2, 1.85, 31, ["#1f2a5a", "#3b2f6b", "#38e0a6", "#ffb547", "#7c5cff"]);
  paintingOn("x", G + T / 2, 3.2, 4.2, 1.2, 1.9, 47, ["#0f1d3a", "#1e5a7a", "#3fa9ff", "#ff7a8a", "#e8e9ee"]);
  paintingOn("x", R + T / 2, 2.9, 3.8, 1.25, 1.85, 59, ["#2a1d3f", "#14213d", "#fca311", "#e5e5e5", "#3fa9ff"]);

  await breathe();
  function plant(x: number, z: number, s = 1) {
    const g = new THREE.Group();
    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.15 * s, 0.12 * s, 0.32 * s, 20), M(0xd9d4c7, { roughness: .6 }));
    pot.position.y = 0.16 * s; pot.castShadow = true; g.add(pot);
    const leafMat = M(0x2f7a4a, { roughness: .6 });
    for (let i = 0; i < 9; i++) {
      const a = i / 9 * Math.PI * 2, tilt = 0.5 + (i % 3) * 0.2;
      const leaf = new THREE.Mesh(new THREE.SphereGeometry(0.09 * s, 8, 5), leafMat);
      leaf.scale.set(0.45, 2.6, 1);
      leaf.position.set(Math.cos(a) * 0.12 * s, (0.5 + (i % 3) * 0.08) * s, Math.sin(a) * 0.12 * s);
      leaf.rotation.set(Math.sin(a) * tilt, 0, -Math.cos(a) * tilt);
      leaf.castShadow = true; g.add(leaf);
    }
    g.position.set(x, 0, z); parent.add(g);
  }
  plant(10.25, 6.1); plant(10.9, 0.35, 0.8); plant(4.95, 3.9, 0.85);
  /* ---------- The space around the house ---------- */
  // A ring of light and a soft shadow below the house, and stars that shift gently when the camera flies.
  const stage = new THREE.Group(); scene.add(stage);
  const STAGE_DROP = 2.6; // below the floor of the storey that is shown
  {
    const shadowTex = own(TX.radialGlow("2,4,14"));
    const shade = new THREE.Mesh(new THREE.PlaneGeometry(19, 11), new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, opacity: .6, depthWrite: false }));
    shade.rotation.x = -Math.PI / 2; shade.renderOrder = -10; stage.add(shade);
    for (const [r, width, color, opacity] of [[10.6, 0.035, 0x8fc4ff, .5], [11.5, 0.012, 0x9d8bff, .4]] as const) {
      const ring = new THREE.Mesh(new THREE.RingGeometry(r, r + width, 160), new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide }));
      ring.rotation.x = -Math.PI / 2; ring.scale.y = .74; ring.renderOrder = -9; stage.add(ring);
    }
    const N = 520, pos = new Float32Array(N * 3), col = new Float32Array(N * 3), c = new THREE.Color();
    for (let i = 0; i < N; i++) { // evenly spread on a sphere, with some depth
      const y = 1 - (i + .5) / N * 2, a = i * 2.39996 + (i * 7919 % 97) / 60, r = Math.sqrt(1 - y * y), d = 62 + (i * 104729 % 1000) / 26;
      pos.set([Math.cos(a) * r * d, y * d, Math.sin(a) * r * d], i * 3);
      const bright = Math.pow((i * 15485863 % 1000) / 1000, 2.6) * .85 + .12;
      c.setHSL(.6 + (i % 7) * .025, .55, .82).multiplyScalar(bright); col.set([c.r, c.g, c.b], i * 3);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3)); g.setAttribute("color", new THREE.BufferAttribute(col, 3));
    const stars = new THREE.Points(g, new THREE.PointsMaterial({ size: 2.1, sizeAttenuation: false, map: glowTex, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    stars.frustumCulled = false; stars.renderOrder = -11; stage.add(stars);
  }
  function placeStage(floorY: number, d: number) { stage.position.set(W / 2, floorY - STAGE_DROP, d / 2); }
  placeStage(0, D);

  /* ---------- Finishing a floor: shade, merge, own lights ---------- */
  const isDrawn = (o: THREE.Object3D): o is THREE.Mesh => (o as THREE.Mesh).isMesh || (o as unknown as THREE.Sprite).isSprite;
  async function finishFloor(f: Floor, w: number, d: number, hole?: [number, number, number, number]) {
    const root = groupOf(f);
    root.updateMatrixWorld(true);
    const inv = root.matrixWorld.clone().invert(), rel = new THREE.Matrix4(), p = new THREE.Vector3();
    // Contact shadows from everything that stands on the floor
    const prints: Footprint[] = [];
    for (const mesh of statics) {
      if (!mesh.castShadow) continue;
      await breathe();
      mesh.geometry.computeBoundingBox();
      const b = mesh.geometry.boundingBox!;
      rel.multiplyMatrices(inv, mesh.matrixWorld);
      const y0 = p.copy(b.min).applyMatrix4(rel).y, y1 = p.copy(b.max).applyMatrix4(rel).y;
      if (y1 < 0.06 || y0 > 0.85 || y0 < -0.05) continue;
      const points = ([[b.min.x, b.min.z], [b.max.x, b.min.z], [b.max.x, b.max.z], [b.min.x, b.max.z]] as const)
        .map(([x, z]) => { p.set(x, b.min.y, z).applyMatrix4(rel); return [p.x, p.z] as [number, number]; });
      prints.push({ points, weight: (1 - y0) * Math.min(1, 0.45 + (y1 - y0)) });
    }
    await breathe();
    {
      const t = own(new THREE.CanvasTexture(await contactShadow(w, d, prints, hole, breathe)));
      const plane = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshBasicMaterial({ map: t, transparent: true, depthWrite: false,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
      plane.rotation.x = -Math.PI / 2; plane.position.set(w / 2, 0.018, d / 2); plane.renderOrder = -1;
      root.add(plane);
    }
    await breathe();
    // Merge the static pieces per material
    const groups = new Map<string, { m: THREE.Material; cast: boolean; geos: THREE.BufferGeometry[]; into: THREE.Object3D }>();
    for (const mesh of statics) {
      const m = mesh.material as THREE.Material, scale = uvScale.get(m) ?? 1;
      let into: THREE.Object3D = mesh.parent!;
      while (!containers.has(into)) into = into.parent!;
      rel.copy(into.matrixWorld).invert().multiply(mesh.matrixWorld);
      if (keep.has(mesh)) {
        const copy = mesh.geometry.clone().applyMatrix4(rel);
        worldUV(copy, scale);
        mesh.geometry.setAttribute("uv", copy.attributes.uv);
        continue;
      }
      const g = mesh.geometry.applyMatrix4(rel);
      worldUV(g, scale);
      const key = `${into.id}|${m.id}|${mesh.castShadow}`;
      if (!groups.has(key)) groups.set(key, { m, cast: mesh.castShadow, geos: [], into });
      groups.get(key)!.geos.push(g);
      mesh.removeFromParent();
      await breathe();
    }
    statics = [];
    for (const { m, cast, geos, into } of groups.values()) {
      const mm = new THREE.Mesh(mergeGeometries(geos, false), m);
      mm.castShadow = cast; mm.receiveShadow = true;
      into.add(mm);
      await breathe();
    }
    // The upper floor is always drawn on top of the ground floor while both are fading.
    if (f === "down") root.traverse((o) => { if ((o as THREE.Group).isGroup) o.renderOrder = -1; });
    const seen = new Set<THREE.Material>();
    root.traverse((o) => {
      if (!isDrawn(o)) return;
      const m = o.material as THREE.Material;
      if (seen.has(m)) return;
      seen.add(m);
      assignFloor(m, f, UPPER_POINTS);
      m.forceSinglePass = true; // two-sided materials would otherwise switch shaders while fading
      floorMatsOf[f].push({ m, base: m.opacity, transparent: m.transparent, depthWrite: m.depthWrite });
    });
    root.updateMatrixWorld(true);
    await prepare(root, f);
  }

  /** Compiles, uploads and draws everything once, a little at a time, so its first appearance costs nothing. */
  async function prepare(root: THREE.Object3D, f: Floor | null) {
    const objects: THREE.Mesh[] = [], textures = new Set<THREE.Texture>();
    root.traverse((o) => { if (isDrawn(o) || (o as unknown as THREE.Points).isPoints) objects.push(o as THREE.Mesh); });
    const materials = new Set(objects.map((o) => o.material as THREE.MeshStandardMaterial));
    const first = [...materials].map((m) => objects.find((o) => o.material === m)!);
    for (const o of first) {
      for (const a of f ? [.5, 1] : [1]) { // three.js uses one shader while fading and one when solid
        if (f) applyFloorAlpha(f, a);
        renderer.compile(o, camera, scene);
        if (f) applyFloorAlpha(f, floorAlpha[f]);
      }
      await breathe();
    }
    // Compiled in parallel by the driver: wait without blocking (KHR_parallel_shader_compile).
    for (const m of materials) {
      const programs = (renderer.properties.get(m) as { programs?: Map<string, { isReady(): boolean }> }).programs;
      while (programs && [...programs.values()].some((p) => !p.isReady())) { await new Promise((r) => setTimeout(r, 12)); await breathe(); }
      if (m.map) textures.add(m.map);
    }
    for (const t of textures) { renderer.initTexture(t); await breathe(); }
    if (f) dirtyShadows.add(f);
    for (let i = 0; i < objects.length; i += 6) { quietDraw(root, objects.slice(i, i + 6), f); await breathe(); }
  }
  /** Draws a few objects into a single pixel, opaque and fading, and puts the real picture back. */
  function quietDraw(root: THREE.Object3D, objects: THREE.Object3D[], f: Floor | null) {
    const before: [THREE.Object3D, boolean, boolean][] = [];
    const remember = (o: THREE.Object3D) => { before.push([o, o.visible, o.frustumCulled]); };
    scene.traverse((o) => { if (isDrawn(o) || (o as unknown as THREE.Points).isPoints) { remember(o); o.visible = false; } });
    for (const g of [upperGroup, lowerGroup]) { remember(g); g.visible = g === root; }
    for (const o of objects) { o.visible = true; o.frustumCulled = false; }
    renderer.setScissorTest(true); renderer.setScissor(0, 0, 1, 1);
    for (const a of f ? [1, .5] : [1]) { if (f) applyFloorAlpha(f, a); renderer.render(scene, camera); }
    renderer.setScissorTest(false);
    before.reverse().forEach(([o, visible, culled]) => { o.visible = visible; o.frustumCulled = culled; });
    if (f) applyFloorAlpha(f, floorAlpha[f]);
    if (started) renderer.render(scene, camera);
  }

  const floorMatsOf: Record<Floor, { m: THREE.Material; base: number; transparent: boolean; depthWrite: boolean }[]> = { up: [], down: [] };
  const floorAlpha: Record<Floor, number> = { up: 1, down: 0 };
  const shownAlpha: Record<Floor, number> = { up: 1, down: 1 };
  function applyFloorAlpha(f: Floor, a: number) {
    groupOf(f).visible = a > 0.003;
    if (Math.abs(shownAlpha[f] - a) < 0.001) return;
    shownAlpha[f] = a;
    for (const e of floorMatsOf[f]) {
      const solid = a >= 0.999;
      e.m.transparent = solid ? e.transparent : true;
      e.m.opacity = solid ? e.base : e.base * a;
      e.m.depthWrite = e.depthWrite;
    }
  }
  /** Changes a material's own opacity without undoing the fade of its floor. */
  function setOpacity(m: THREE.Material, opacity: number) {
    m.opacity = opacity;
    for (const f of ["up", "down"] as const) {
      const e = floorMatsOf[f].find((x) => x.m === m);
      if (e) { e.base = opacity; m.opacity = opacity * shownAlpha[f]; return; }
    }
  }

  /* ---------- Day/night (real Swedish time) ---------- */
  const base = { hemi: 1, sun: 1, env: 1 };
  const NIGHT = { hemi: new THREE.Color(0x5f7bff), ground: new THREE.Color(0x0d0a22), sun: new THREE.Color(0x8ea4ff) };
  const DAY = { hemi: new THREE.Color(0xd3e2ff), ground: new THREE.Color(0x38304a), sun: new THREE.Color(0xffe9cc) };
  function applyDaylight() {
    const t = swedishTime(new Date());
    if (options.hour !== undefined) t.hour = options.hour;
    const d = daylightAt(t), lerp = THREE.MathUtils.lerp;
    base.hemi = lerp(0.42, 0.5, d);
    base.sun = lerp(0.6, 2.55, d);
    base.env = lerp(0.34, 0.5, d);
    hemi.color.lerpColors(NIGHT.hemi, DAY.hemi, d);
    hemi.groundColor.lerpColors(NIGHT.ground, DAY.ground, d);
    for (const sun of Object.values(suns)) sun.color.lerpColors(NIGHT.sun, DAY.sun, d);
    for (const m of windowMats) { m.map = d > 0.5 ? skyTex.day : skyTex.night; m.color.setScalar(d > 0.5 ? 1.15 : 1.25); }
    for (const p of pools) {
      const pm = p.material as THREE.MeshBasicMaterial;
      pm.color.set(d > 0.5 ? 0xffe6bd : 0x6f8dff);
      setOpacity(pm, lerp(0.1, 0.2, d));
    }
    for (const l of lamps) l.base = l.power * lerp(1, 0.28, d);
    const hhmm = `${String(Math.floor(t.hour)).padStart(2, "0")}:${String(Math.floor((t.hour % 1) * 60 + 1e-6)).padStart(2, "0")}`;
    if (homeTex.userData.time !== hhmm && (home.visible || !homeTex.userData.time)) {
      // Drop the replaced texture from `owned` too, or its canvas stays referenced (one per minute).
      owned.splice(owned.indexOf(homeTex), 1);
      homeTex.dispose(); homeTex = own(TX.consoleHome(hhmm)); homeTex.userData.time = hhmm; homeMat.map = homeTex;
    }
    const key = `${d.toFixed(3)}|${home.visible ? hhmm : ""}`;
    if (key !== daylightKey) { daylightKey = key; wake(); }
  }
  let daylightKey = "";

  /* ---------- Ground floor, built exactly from the layout, after the upper floor is shown ---------- */
  const cutWalls: { g: THREE.Group; box: THREE.Box3; cur: number; target: number }[] = []; // walls that are lowered when they block the view of a room
  async function buildLower() {
  parent = lowerGroup; wallW = LW; mat = makeMaterials(); windowMats.push(mat.window); applyDaylight();
  const LM = {
    mirror: M(0xcfe3ff, { roughness: .05, metalness: .9 }), black: M(0x111216, { roughness: .4 }),
    wicker: M(0xc9ab7e, { map: tx.fabric, roughness: .9 }, 3), doorDark: M(0x2b2f3a, { roughness: .5 }),
    screen: M(0x05060a, { roughness: .1, metalness: .2 })
  };
  const glassMat = new THREE.MeshStandardMaterial({ color: 0x9fd0ff, transparent: true, opacity: .22, roughness: .05, depthWrite: false });

  function cutGroup(build: () => void, at?: { x: number; z: number; rot: number }) {
    const g = new THREE.Group(), prev = parent; parent.add(g); parent = g;
    if (at) { g.position.set(at.x, 0, at.z); g.rotation.y = at.rot; }
    build(); parent = prev;
    containers.add(g);  // merged by itself, so it can be lowered
    cutWalls.push({ g, box: new THREE.Box3(), cur: 1, target: 1 });
    return g;
  }
  const lowFloor = (id: RoomId, x1: number, z1: number, x2: number, z2: number) => {
    const f = box(x1, z1, x2, z2, -0.1, 0.1, floorMats[id], false);
    f.userData = { kind: "room", id }; clickables.push(f); keep.add(f); return f;
  };
  // shell: foundation, floors per room, outer walls (front wall low, with the front door in the hall)
  box(-0.3, -0.3, LW + 0.3, LD + 0.3, -0.5, 0.4, mat.plinth, false);
  edgeLight(LW, LD);
  for (const [id, room] of Object.entries(LOWER)) lowFloor(id as RoomId, ...room.area);




  const winsLeft: LayoutItem[] = [], winsRight: LayoutItem[] = [];
  const layout = LOWER_LAYOUT.filter((d): d is LayoutItem => d.namn !== "__hus" && !(d as LayoutItem).borttagen);
  for (const d of layout) if (d.namn === "Fönster" || d.namn === "Balkongdörr") (d.x < LW / 2 ? winsLeft : winsRight).push(d);
  cutGroup(() => wall(0, 0, LW, 0, 1));                                   // back wall
  cutGroup(() => {                                                         // left wall + its windows
    wall(0, 0, 0, LD, 1);
    for (const d of winsLeft) { const w = 1 * (d.skala?.[0] ?? 1); windowOn("left", d.z - w / 2, d.z + w / 2, 0.95, 2.05); }
  });
  cutGroup(() => {                                                         // right wall + windows + balcony door
    wall(LW, 0, LW, LD, -1);
    for (const d of winsRight) {
      if (d.namn === "Balkongdörr") balconyDoor("right", d.z - 0.475, d.z + 0.475, 2.08);
      else { const w = 1 * (d.skala?.[0] ?? 1); windowOn("right", d.z - w / 2, d.z + w / 2, 0.95, 2.05); }
    }
  });
  // Entry to the fictional studio
  const FD0 = 6.5, FD1 = 7.5;
  lowWall(0, LD, FD0); lowWall(FD1, LD, LW);
  await breathe();
  {
    const F = 0.06;
    rbox(FD0 - F, LD - T / 2 - 0.02, FD0, LD + T / 2 + 0.02, 0, 2.14, mat.skirting, 0.01);
    rbox(FD1, LD - T / 2 - 0.02, FD1 + F, LD + T / 2 + 0.02, 0, 2.14, mat.skirting, 0.01);
    rbox(FD0 - F, LD - T / 2 - 0.02, FD1 + F, LD + T / 2 + 0.02, 2.1, F, mat.skirting, 0.01);
    box(FD0, LD - T / 2, FD1, LD + T / 2 + 0.06, 0, 0.02, mat.chrome, false);     // threshold
    const g = new THREE.Group(); g.position.set(FD0, 0, LD); g.rotation.y = 0.55; // slightly open into the hall
    const leaf = new THREE.Mesh(rounded(FD1 - FD0 - 0.02, 2.08, 0.05, 0.01), LM.doorDark);
    leaf.position.set((FD1 - FD0) / 2, 1.04, 0); leaf.castShadow = true; leaf.receiveShadow = true;
    const handle = new THREE.Mesh(rounded(0.03, 0.3, 0.06, 0.01), mat.chrome); handle.position.set(FD1 - FD0 - 0.12, 1.05, 0);
    g.add(leaf, handle); parent.add(g);
  }

  // Layout pieces, built like the prototype's "Lägg till" types (local coordinates, then centred).
  const bed = (w: number, l: number) => {
    rbox(0, 0, w, l, 0, 0.3, mat.wood, 0.03); rbox(0.05, 0.05, w - 0.05, l - 0.05, 0.3, 0.2, mat.fabric, 0.06);
    if (w > 1.3) { rbox(0.15, 0.1, w / 2 - 0.05, 0.5, 0.5, 0.12, mat.pillow, 0.05); rbox(w / 2 + 0.05, 0.1, w - 0.15, 0.5, 0.5, 0.12, mat.pillow, 0.05); }
    else rbox(0.1, 0.1, w - 0.1, 0.5, 0.5, 0.12, mat.pillow, 0.05);
  };
  const counter = (len: number) => { rbox(0, 0, len, 0.6, 0, 0.86, mat.white, 0.01); rbox(-0.02, -0.02, len + 0.02, 0.6, 0.86, 0.04, mat.wood, 0.008); };
  const washer = () => {
    rbox(0, 0, 0.6, 0.6, 0, 0.85, mat.white, 0.02);
    const d = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.03, 24), M(0x1c2233, { roughness: .2, metalness: .5 }));
    d.rotation.z = Math.PI / 2; d.position.set(-0.01, 0.45, 0.3); d.castShadow = true; parent.add(d);
  };
  const LI: Record<string, () => void> = {
    "Garderob": () => {
      rbox(0, 0, 1.2, 0.6, 0, 2.1, mat.white, 0.015);
      for (let a = 0; a < 1.15; a += 0.6) {
        box(a, 0.594, a + 0.012, 0.606, 0.05, 2.0, mat.dark, false);
        rbox(a + 0.26, 0.6, a + 0.29, 0.63, 0.9, 0.3, mat.chrome, 0.008, false); rbox(a + 0.33, 0.6, a + 0.36, 0.63, 0.9, 0.3, mat.chrome, 0.008, false);
      }
    },
    "Sminkbord": () => { rbox(0, 0, 1.1, 0.42, 0, 0.75, mat.white, 0.015); box(0.25, 0.38, 0.85, 0.42, 0.85, 0.75, LM.mirror); },
    "Stol": () => { rbox(0, 0, 0.4, 0.4, 0, 0.45, mat.dark, 0.03); rbox(0, 0, 0.4, 0.05, 0.45, 0.45, mat.dark, 0.02); },
    "Enkelsäng": () => bed(1.0, 2.0),
    "Dubbelsäng": () => bed(1.8, 2.0),
    "Sängbord": () => rbox(0, 0, 0.5, 0.45, 0, 0.5, mat.white, 0.02),
    "Hylla": () => { rbox(0, 0, 0.9, 0.37, 0, 2.0, mat.wood, 0.012); for (let y = 0.4; y < 2; y += 0.4) box(0.02, 0.33, 0.88, 0.37, y, 0.03, mat.white); },
    "Klädhylla med hängande kläder": () => {
      rbox(0, 0, 2.0, 0.4, 1.78, 0.04, mat.wood, 0.01); box(0, 0, 0.04, 0.4, 0, 1.82, mat.white); box(1.96, 0, 2.0, 0.4, 0, 1.82, mat.white);
      box(0.04, 0.18, 1.96, 0.21, 1.52, 0.03, mat.chrome);
      for (let i = 0; i < 12; i++) { const x = 0.12 + i * 0.15; rbox(x, 0.03, x + 0.03, 0.37, 0.8, 0.7, mat.clothes[i % mat.clothes.length], 0.012); }
      for (let i = 0; i < 3; i++) { const x = 0.15 + i * 0.6; rbox(x, 0.05, x + 0.4, 0.35, 1.82, 0.1 + (i % 2) * 0.05, mat.clothes[(i + 3) % mat.clothes.length], 0.02); }
    },
    "Kyl/frys": () => { rbox(0, 0, 0.7, 0.65, 0, 1.9, mat.white, 0.02); box(0, -0.01, 0.7, 0.01, 1.1, 0.012, mat.dark, false); box(0.6, -0.04, 0.63, -0.01, 1.2, 0.4, mat.chrome, false); },
    "Tvättkorg": () => rbox(0, 0, 0.4, 0.4, 0, 0.5, LM.wicker, 0.05),
    "Tvättmaskin": washer,
    "Torktumlare": washer,
    "Diskho": () => { counter(0.9); box(0.1, 0.1, 0.8, 0.45, 0.86, 0.045, mat.chrome, false); rbox(0.42, 0.48, 0.48, 0.54, 0.9, 0.3, mat.chrome, 0.01); },
    "Köksbänk": () => counter(1.2),
    "Spis": () => { counter(0.7); box(0.02, 0.05, 0.68, 0.55, 0.9, 0.012, LM.black, false); },
    "Vägghylla": () => { rbox(0, 0, 1.0, 0.25, 1.6, 0.03, mat.wood, 0.008); box(0.1, 0, 0.13, 0.2, 1.48, 0.12, mat.chrome); box(0.87, 0, 0.9, 0.2, 1.48, 0.12, mat.chrome); },
    "Överskåp (kök)": () => {
      rbox(0, 0, 1.2, 0.35, 1.45, 0.7, mat.white, 0.01);
      for (let x = 0; x < 1.15; x += 0.6) { box(x, 0.344, x + 0.012, 0.356, 1.47, 0.66, mat.dark, false); box(x + 0.27, 0.35, x + 0.33, 0.38, 1.5, 0.03, mat.chrome, false); }
    },
    "Toa": () => { rbox(0, 0, 0.45, 0.65, 0, 0.42, mat.white, 0.06); rbox(0, -0.02, 0.45, 0.2, 0.42, 0.4, mat.white, 0.04); },
    "Handfat": () => { rbox(0, 0, 0.7, 0.42, 0.75, 0.12, mat.white, 0.03); box(0.25, 0, 0.45, 0.17, 0, 0.75, mat.white); box(0.05, -0.02, 0.65, 0.02, 1.1, 0.6, LM.mirror); },
    "Dusch": () => {
      rbox(0, 0, 1.0, 0.9, 0, 0.05, mat.white, 0.01);
      for (const [x1, z1, x2, z2] of [[0, 0, 0.02, 0.9], [0, 0, 1.0, 0.02]]) {
        const gl = new THREE.Mesh(new THREE.BoxGeometry(x2 - x1, 1.9, z2 - z1), glassMat);
        gl.position.set((x1 + x2) / 2, 0.05 + 0.95, (z1 + z2) / 2); parent.add(gl);
      }
      rbox(0.9, 0.4, 0.98, 0.5, 1.9, 0.08, mat.chrome, 0.02);
    },
    "U-soffa": () => {
      rbox(0, 0, 4.3, 0.65, 0, 0.45, mat.sofa, 0.06); rbox(0, 0, 4.3, 0.25, 0.45, 0.45, mat.sofa, 0.06);
      rbox(0, 0.65, 0.9, 1.8, 0, 0.45, mat.sofa, 0.06); rbox(3.4, 0.65, 4.3, 1.6, 0, 0.45, mat.sofa, 0.06);
      rbox(1.2, 0.2, 1.75, 0.38, 0.55, 0.38, mat.pillow, 0.07); rbox(2.6, 0.2, 3.15, 0.38, 0.55, 0.38, mat.accent, 0.07);
    },
    // TV bench with the Samsung TV; the screen faces the sofa (-z).
    "TV-bänk": () => {
      rbox(0, 0, 1.8, 0.45, 0, 0.45, mat.wood, 0.02);
      rbox(0.25, 0.2, 1.55, 0.25, 0.55, 0.75, LM.black, 0.01);
      box(0.85, 0.22, 0.95, 0.3, 0.45, 0.1, LM.black);
      const scr = new THREE.Mesh(new THREE.PlaneGeometry(1.26, 0.71), LM.screen);
      scr.rotation.y = Math.PI; scr.position.set(0.9, 0.925, 0.197); parent.add(scr);
     
    },
    "Soffbord": () => rbox(0, 0, 1.2, 0.6, 0, 0.4, mat.wood, 0.02),
    "Bord": () => {
      rbox(0, 0, 1.4, 0.7, 0.72, 0.05, mat.wood, 0.015);
      for (const [a, b] of [[0.05, 0.05], [1.3, 0.05], [0.05, 0.6], [1.3, 0.6]]) box(a, b, a + 0.05, b + 0.05, 0, 0.72, mat.white);
    }
  };
  // Walls from the layout: centred on (x, z), rotated by vridning; "Vägg med dörr" has a 0.9 m door 0.3 m from one end.
  const layoutWall = (len: number, withDoor: boolean) => {
    const seg = (a: number, b: number) => {
      if (b - a < 0.01) return;
      box(a, -T / 2, b, T / 2, 0, WH, mat.wall);
      box(a, T / 2, b, T / 2 + ST, 0, SK, mat.skirting, false); box(a, -T / 2 - ST, b, -T / 2, 0, SK, mat.skirting, false);
    };
    if (!withDoor) { seg(-len / 2, len / 2); return; }
    const dw = 0.9, a = -len / 2, d0 = Math.min(a + 0.3, len / 2 - dw);
    seg(a, d0); seg(d0 + dw, len / 2);
    door(d0, 0, false, dw, -0.9);
  };
  for (const d of layout) {
    await breathe();
    const rot = THREE.MathUtils.degToRad(d.vridning ?? 0);
    if (d.namn === "Vägg" || d.namn === "Vägg med dörr") {
      cutGroup(() => layoutWall(d.langd ?? 2, d.namn === "Vägg med dörr"), { x: d.x, z: d.z, rot });
      continue;
    }
    const build = LI[d.namn];
    if (!build) continue;                         // windows/balcony door are built with the outer walls
    const g = new THREE.Group(), prev = parent; parent = g; build(); parent = prev;
    g.updateMatrixWorld(true);
    const c = new THREE.Box3().setFromObject(g).getCenter(new THREE.Vector3());
    g.children.forEach((ch) => { ch.position.x -= c.x; ch.position.z -= c.z; });
    g.position.set(d.x, d.y ?? 0, d.z); g.rotation.y = rot;
    if (d.skala) g.scale.set(d.skala[0], 1, d.skala[1]);
    lowerGroup.add(g);
  }

    stairs(LY);
    await finishFloor("down", LW, LD);
  }

  /* ---------- Labels ---------- */
  interface Label { el: HTMLElement; pos: THREE.Vector3 }
  // Room names as map pins: a small glass label floating above the room, a thin line down to a dot
  // in the middle of the floor. Plain DOM (sharp text, never drawn through walls); the labels are
  // pushed apart on screen so they never overlap, and they fade with the floor and when flying in.
  const PIN_AT: Record<RoomId, [number, number]> = (() => {
    const areas: Record<RoomId, [number, number, number, number]> = {
      guest: [0, 0, G, GZ], allrum: [G, 0, R, D], mitt: [R, 0, W, D],
      sovrum: LOWER.sovrum.area, sovrum2: LOWER.sovrum2.area, entre: [5.5, 2.85, 7.5, LD], vardagsrum: LOWER.vardagsrum.area,
      kok: LOWER.kok.area, badrum: LOWER.badrum.area, tvatt: LOWER.tvatt.area
    };
    return Object.fromEntries(Object.entries(areas).map(([id, [x1, z1, x2, z2]]) => [id, [(x1 + x2) / 2, (z1 + z2) / 2]])) as Record<RoomId, [number, number]>;
  })();
  const SVGNS = "http://www.w3.org/2000/svg";
  const pinSvg = document.createElementNS(SVGNS, "svg"); pinSvg.setAttribute("class", "pins"); pinSvg.setAttribute("aria-hidden", "true");
  labelLayer.appendChild(pinSvg);
  const pins = (Object.keys(ROOMS) as RoomId[]).map((id) => {
    const el = document.createElement("button");
    el.type = "button"; el.className = "pin off"; el.textContent = ROOMS[id].name; el.tabIndex = -1;
    el.addEventListener("click", () => { if (id !== room) handlers.onRoom(id); });
    labelLayer.appendChild(el);
    const line = document.createElementNS(SVGNS, "line"), dot = document.createElementNS(SVGNS, "circle");
    line.setAttribute("class", "pin-line off"); dot.setAttribute("class", "pin-dot off"); dot.setAttribute("r", "3");
    pinSvg.append(line, dot);
    const [x, z] = PIN_AT[id];
    return { id, el, line, dot, floorPt: new THREE.Vector3(x, 0.02, z), topPt: new THREE.Vector3(x, WH + 0.55, z),
      shown: false, w: 0, h: 0, x: 0, y: 0, dx: 0, dy: 0 };
  });
  // Device buttons in 3D (Mitt rum): icon, status and what a tap does.
  const ICONS: Record<DeviceId, string> = {
    ps5: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 8h11a4 4 0 0 1 3.8 3l1 5a2.5 2.5 0 0 1-4 2.5L15 16H9l-3.3 2.5a2.5 2.5 0 0 1-4-2.5l1-5a4 4 0 0 1 3.8-3z"/><path d="M7 11v4M5 13h4"/><circle cx="16" cy="11.5" r=".8"/><circle cx="18.5" cy="14" r=".8"/></svg>',
    govee: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6M10 21h4"/><path d="M8 14c-1.2-1-2-2.7-2-4.5a6 6 0 1 1 12 0c0 1.8-.8 3.5-2 4.5-.8.7-1 1.3-1 2H9c0-.7-.2-1.3-1-2z"/></svg>'
  };
  function deviceButton(id: DeviceId, pos: V3): Label {
    const el = document.createElement("button");
    el.type = "button"; el.className = `dev3d hide dev3d-${id}`; el.tabIndex = -1;
    el.innerHTML = `<span class="d3-ic" aria-hidden="true">${ICONS[id]}</span><span class="d3-tx"><strong></strong><small></small></span><span class="d3-spin" aria-hidden="true"></span>`;
    el.addEventListener("click", () => handlers.onDevice(id));
    labelLayer.appendChild(el);
    return { el, pos: new THREE.Vector3(...pos) };
  }
  const devLabels = {
    // Anchors are the top of each device; the button sits just above it so the device itself stays visible.
    ps5: deviceButton("ps5", [13.32, 1.2, 0.42]),
    govee: deviceButton("govee", [13.7, 1.86, 1.6])
  };
  // Gaming Mode control in the middle of the link (same action as the panel button).
  const gmBtn = document.createElement("button");
  gmBtn.type = "button"; gmBtn.className = "gm3d hide"; gmBtn.tabIndex = -1;
  gmBtn.innerHTML = '<span class="gm3d-ic" aria-hidden="true">' + ICONS.ps5 + '</span><span class="gm3d-cap">Gaming Mode</span>';
  gmBtn.addEventListener("click", () => handlers.onGaming());
  labelLayer.appendChild(gmBtn);
  // In front of the desk, below the desk top: far enough from both devices that the two lines
  // (PS5 -> 🎮 and LED -> 🎮) are clearly visible, and it never covers the PS5 or the monitor.
  const gmLabel: Label = { el: gmBtn, pos: new THREE.Vector3(13.0, 0.42, 1.6) };
  // Samsung TV in the living room: a 3D button in the same style (no function yet).
  const tvBtn = document.createElement("button");
  tvBtn.type = "button"; tvBtn.className = "dev3d hide dev3d-tv"; tvBtn.tabIndex = -1;
  tvBtn.innerHTML = '<span class="d3-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 20h8M12 17v3"/></svg></span><span class="d3-tx"><strong>Samsung TV · Netflix</strong><small>Kommer snart</small></span>';
  tvBtn.setAttribute("aria-label", "Samsung TV · Netflix – kommer snart");
  tvBtn.addEventListener("click", () => handlers.onTv?.());
  labelLayer.appendChild(tvBtn);
  const tvLabel: Label = { el: tvBtn, pos: new THREE.Vector3(9.85, LY + 1.3, 2.4) };
  // The PS5 console itself must stay visible: its screen-space box is kept clear of the buttons.
  const ps5Corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => new THREE.Vector3(i & 1 ? 13.37 : 13.27, i & 2 ? 1.17 : 0.77, i & 4 ? 0.55 : 0.29));

  // Lines between the devices and the Gaming Mode control: drawn once, animated by CSS.
  const linkSvg = document.createElementNS(SVGNS, "svg"); linkSvg.setAttribute("class", "links hide"); linkSvg.setAttribute("aria-hidden", "true");
  labelLayer.insertBefore(linkSvg, devLabels.ps5.el);
  const linkFrom: Record<DeviceId, THREE.Vector3> = { ps5: new THREE.Vector3(13.27, 0.86, 0.56), govee: new THREE.Vector3(13.7, 1.0, 1.88) };
  const links = Object.fromEntries((["ps5", "govee"] as const).map((id) => {
    const g = document.createElementNS(SVGNS, "g"); g.setAttribute("class", `link link-${id}`);
    const paths = ["base", "dash", "fill"].map((c) => { const p = document.createElementNS(SVGNS, "path"); p.setAttribute("class", c); p.setAttribute("pathLength", "100"); g.append(p); return p; });
    linkSvg.append(g);
    return [id, { g, paths }];
  })) as Record<DeviceId, { g: SVGGElement; paths: SVGPathElement[] }>;

  /* ---------- Camera ---------- */
  let started = false; // set when the scene starts drawing
  let room: RoomId | null = null;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  interface Pose { cam: THREE.Vector3; tgt: THREE.Vector3 }
  let fly: { t0: number; dur: number; from: Pose; to: Pose } | null = null;
  const setPose = (to: Pose) => { camera.position.copy(to.cam); target.copy(to.tgt); camera.lookAt(target); };

  let fit = false;
  let panelInsets: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
  let curFloor: Floor = "up", lowerReady = false;
  // Floor change: the camera glides in one soft arc towards the stairs and on to the other overview,
  // while the floor being left glides away and fades out and the new one fades in where it stands.
  interface Arc { a: THREE.Vector3; c: THREE.Vector3; b: THREE.Vector3 }
  let floorAnim: { t0: number; dur: number; from: Floor; to: Floor; cam: Arc; tgt: Arc } | null = null;
  const arcAt = (out: THREE.Vector3, q: Arc, t: number) => out.copy(q.a).multiplyScalar((1 - t) ** 2).addScaledVector(q.c, 2 * (1 - t) * t).addScaledVector(q.b, t * t);
  let pendingFloor: Floor | null = null;
  const MARGIN = 0.05; // share of the free area kept empty on each side

  // The corners of a floor (walls and base): what the overview must show.
  const outline = (f: Floor): THREE.Vector3[] => {
    const [w, d, y, drop] = f === "up" ? [W, D, 0, 1.2] : [LW, LD, LY, 0.5], out: THREE.Vector3[] = [];
    for (const sx of [0, 1]) for (const sz of [0, 1]) {
      out.push(new THREE.Vector3(sx * w, y + WH, sz * d));
      out.push(new THREE.Vector3(sx ? w + 0.3 : -0.3, y - drop, sz ? d + 0.3 : -0.3));
    }
    return out;
  };

  // Mobile framing: same direction, distance and pan solved so the frame box fits the free area.
  function fitView(id: RoomId | null): Pose {
    const w = host.clientWidth || 1, h = host.clientHeight || 1, portrait = h > w;
    const key: FrameKey = id ?? (curFloor === "down" ? (portrait ? "downOverviewPortrait" : "downOverview") : (portrait ? "overviewPortrait" : "overview"));
    const f = FRAMES[key];
    // Desktop overview: the house stays clear of the quick panel in the top right corner.
    const insets = fit ? panelInsets : id ? DESKTOP_INSETS : { top: 84, right: Math.min(210, w * 0.15), bottom: 64, left: 24 };
    let l = -1 + 2 * insets.left / w, r = 1 - 2 * insets.right / w;
    let t = 1 - 2 * insets.top / h, b = -1 + 2 * insets.bottom / h;
    if (r - l < 0.3) { l = -1; r = 1; }
    if (t - b < 0.3) { t = 1; b = -1; }
    // Portrait overview: small margins so the house is large, but it never touches the screen edge.
    const margin = !id && portrait ? 0.015 : MARGIN;
    const availW = (r - l) * (1 - 2 * margin), availH = (t - b) * (1 - 2 * margin);
    const rx = (l + r) / 2, ry = (t + b) / 2;

    const min = new THREE.Vector3(...f.min), max = new THREE.Vector3(...f.max);
    const corners = f.outline ? outline(f.outline) : [0, 1, 2, 3, 4, 5, 6, 7].map((i) => new THREE.Vector3(
      i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z));
    const dir = new THREE.Vector3(...f.dir).normalize();
    const probe = new THREE.PerspectiveCamera(camera.fov, camera.aspect, 0.1, 400);
    const tgt = min.clone().add(max).multiplyScalar(0.5);
    const p = new THREE.Vector3();
    const extents = (d: number) => {
      probe.position.copy(tgt).addScaledVector(dir, d); probe.lookAt(tgt); probe.updateMatrixWorld();
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, behind = false;
      for (const c of corners) {
        p.copy(c).applyMatrix4(probe.matrixWorldInverse);
        if (p.z > -0.05) behind = true;
        p.applyMatrix4(probe.projectionMatrix);
        x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
      }
      return { x0, x1, y0, y1, behind };
    };
    let d = 10;
    for (let pass = 0; pass < 4; pass++) {
      let lo = 0.5, hi = 300;
      for (let i = 0; i < 24; i++) {
        d = (lo + hi) / 2;
        const e = extents(d);
        if (!e.behind && e.x1 - e.x0 <= availW && e.y1 - e.y0 <= availH) hi = d; else lo = d;
      }
      d = hi;
      // Pan so the box centre lands in the centre of the free area.
      const e = extents(d);
      const halfH = d * Math.tan(THREE.MathUtils.degToRad(probe.fov / 2)), halfW = halfH * probe.aspect;
      tgt.addScaledVector(p.set(1, 0, 0).applyQuaternion(probe.quaternion), ((e.x0 + e.x1) / 2 - rx) * halfW);
      tgt.addScaledVector(p.set(0, 1, 0).applyQuaternion(probe.quaternion), ((e.y0 + e.y1) / 2 - ry) * halfH);
    }
    return { cam: tgt.clone().addScaledVector(dir, d), tgt };
  }

  // Desktop: fixed views for the rooms upstairs.
  function viewFor(id: RoomId | null): Pose {
    // Overviews and the ground floor: always fitted (desktop uses fixed panel margins).
    if (fit || !id || curFloor === "down") return fitView(id);
    return { cam: new THREE.Vector3(...ROOMS[id].cam), tgt: new THREE.Vector3(...ROOMS[id].tgt) };
  }
  function flyTo(id: RoomId | null, dur = 1400) {
    const to = viewFor(id);
    wake();
    if (reduce) { setPose(to); fly = null; return; }
    fly = { t0: performance.now(), dur, from: { cam: camera.position.clone(), tgt: target.clone() }, to };
  }
  const smooth = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  // Starts and stops without a jerk (its speed and acceleration are zero at both ends).
  const ease = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);

  // Cutaway: lower the ground-floor walls that stand between the camera and the selected room.
  const cutRay = new THREE.Ray(), cutHit = new THREE.Vector3(), cutDir = new THREE.Vector3();
  function updateCutaway() {
    lowerGroup.updateMatrixWorld(true);
    const id = room && ROOMS[room].floor === "down" ? room : null;
    if (!id) { cutWalls.forEach((w) => { w.target = 1; }); return; }
    const pose = viewFor(id);
    const [x1, z1, x2, z2] = LOWER[id].area, pts: THREE.Vector3[] = [];
    for (const fx of [0.08, 0.5, 0.92]) for (const fz of [0.08, 0.5, 0.92]) for (const y of [0.3, 1.2])
      pts.push(new THREE.Vector3(x1 + (x2 - x1) * fx, LY + y, z1 + (z2 - z1) * fz));
    for (const w of cutWalls) {
      // full-height box of this wall (scale reset temporarily)
      const sy = w.g.scale.y; w.g.scale.y = 1; w.g.updateMatrixWorld(true); w.box.setFromObject(w.g); w.g.scale.y = sy; w.g.updateMatrixWorld(true);
      let blocks = false;
      for (const p of pts) {
        cutDir.subVectors(p, pose.cam); const len = cutDir.length(); cutRay.set(pose.cam, cutDir.normalize());
        if (cutRay.intersectBox(w.box, cutHit) && cutHit.distanceTo(pose.cam) < len - 0.15 && !w.box.containsPoint(p)) { blocks = true; break; }
      }
      w.target = blocks ? 0.3 : 1;
    }
  }

  /* ---------- Room highlight ---------- */
  let highlight: { id: RoomId; t0: number } | null = null;

  /* ---------- Clicks in 3D (tap, not drag) ---------- */
  const ray = new THREE.Raycaster(), ptr = new THREE.Vector2();
  let down: [number, number] | null = null;
  const pick = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    return ray.intersectObjects(clickables.filter(isShown), false)[0]?.object.userData as { kind: "room" | "device"; id: string } | undefined;
  };
  const isShown = (o: THREE.Object3D) => { for (let q: THREE.Object3D | null = o; q; q = q.parent) if (!q.visible) return false; return true; };
  canvas.addEventListener("pointerdown", (e) => { down = [e.clientX, e.clientY]; });
  canvas.addEventListener("pointerup", (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return;
    down = null;
    const u = pick(e);
    // Only the label buttons send commands; a tap on the device itself at most opens the room.
    if (u?.kind === "device") { if (room !== "mitt") handlers.onRoom("mitt"); }
    else if (u && u.id !== room) handlers.onRoom(u.id as RoomId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse") return;
    const u = pick(e);
    canvas.style.cursor = u && !(u.kind === "device" && room === "mitt") ? "pointer" : "default";
  });

  /* ---------- Screen labels ---------- */
  let size = { width: 1, height: 1 };
  function resize() {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    size = { width: w, height: h };
    renderer.setSize(w, h, false); camera.aspect = w / h;
    camera.fov = h > w ? 38 : 42; camera.updateProjectionMatrix();
    if (!started) return; // the camera is placed when the scene starts
    wake();
    if (!fly) setPose(viewFor(room)); else fly.to = viewFor(room);
  }

  const dpr = () => devicePixelRatio || 1;
  /** Moves a label without a new page layout, on whole screen pixels so its text stays sharp. */
  const place = (el: HTMLElement, x: number, y: number) => {
    const k = dpr();
    el.style.transform = `translate(-50%,-50%) translate(${Math.round(x * k) / k}px,${Math.round(y * k) / k}px)`;
  };
  // Label sizes change only with their text, the fonts and the screen: measured then, not in every frame.
  const sizes = new Map<HTMLElement, { w: number; h: number }>();
  const sizeOf = (el: HTMLElement) => {
    let s = sizes.get(el);
    if (!s) { s = { w: el.offsetWidth, h: el.offsetHeight }; sizes.set(el, s); }
    return s;
  };
  const v = new THREE.Vector3();
  const toScreen = (p: THREE.Vector3): [number, number, boolean] => {
    v.copy(p).project(camera);
    return [(v.x * .5 + .5) * size.width, (-v.y * .5 + .5) * size.height, v.z > 1];
  };

  // Map pins: label above the room, line to the dot on the floor; labels never overlap.
  const pinV = new THREE.Vector3();
  function placePins() {
    const ins = fit ? panelInsets : DESKTOP_INSETS, shown: typeof pins = [];
    for (const p of pins) {
      const f = ROOMS[p.id].floor;
      const want = !floorAnim && !room && !fly && f === curFloor;
      if (want !== p.shown) {
        p.shown = want; p.el.tabIndex = want ? 0 : -1; // fades with CSS
        for (const el of [p.el, p.line, p.dot]) el.classList.toggle("off", !want);
      }
      if (!want) continue;
      const g = groupOf(f), s = sizeOf(p.el);
      p.w = s.w; p.h = s.h;
      [p.dx, p.dy] = toScreen(pinV.copy(p.floorPt).add(g.position));
      [p.x, p.y] = toScreen(pinV.copy(p.topPt).add(g.position));
      p.y -= p.h / 2;
      shown.push(p);
    }
    // Push overlapping labels apart (a few relaxation passes), then keep them inside the free area.
    const gap = 6, left = ins.left + 6, right = size.width - ins.right - 6, top = ins.top + 6, bottom = size.height - ins.bottom - 6;
    const clamp = (p: (typeof pins)[number]) => {
      p.x = Math.min(Math.max(p.x, left + p.w / 2), right - p.w / 2);
      p.y = Math.min(Math.max(p.y, top + p.h / 2), bottom - p.h / 2);
    };
    shown.forEach(clamp);
    for (let it = 0; it < 24; it++) {
      let moved = false;
      for (let i = 0; i < shown.length; i++) for (let j = i + 1; j < shown.length; j++) {
        const A = shown[i], B = shown[j];
        const ox = (A.w + B.w) / 2 + gap - Math.abs(A.x - B.x), oy = (A.h + B.h) / 2 + gap - Math.abs(A.y - B.y);
        if (ox <= 0 || oy <= 0) continue;
        moved = true;
        // Separate along the axis that needs the smaller move (labels are wide, so usually vertically).
        if (oy <= ox) { const s = A.y < B.y || (A.y === B.y && i < j) ? -1 : 1; A.y += s * oy / 2; B.y -= s * oy / 2; }
        else { const s = A.x < B.x ? -1 : 1; A.x += s * ox / 2; B.x -= s * ox / 2; }
        clamp(A); clamp(B);
      }
      if (!moved) break;
    }
    for (const p of shown) {
      place(p.el, p.x, p.y);
      const set = (el: Element, o: Record<string, number>) => { for (const [k, n] of Object.entries(o)) el.setAttribute(k, n.toFixed(1)); };
      set(p.dot, { cx: p.dx, cy: p.dy });
      set(p.line, { x1: p.dx, y1: p.dy, x2: p.x, y2: p.y + p.h / 2 });
    }
  }

  // Samsung TV button: above the TV, kept inside the free screen area.
  function placeTv(show: boolean) {
    tvBtn.classList.toggle("hide", !show); tvBtn.tabIndex = show ? 0 : -1;
    if (!show) return;
    const [px, py] = toScreen(tvLabel.pos), { w, h } = sizeOf(tvBtn), ins = fit ? panelInsets : DESKTOP_INSETS;
    place(tvBtn, Math.min(Math.max(px, ins.left + 6 + w / 2), size.width - ins.right - 6 - w / 2),
      Math.min(Math.max(py - h / 2 - 10, ins.top + 6 + h / 2), size.height - ins.bottom - 6 - h / 2));
  }

  // Device buttons + 🎮 in Mitt rum: anchored to their 3D points, pushed apart if they overlap,
  // and kept inside the area not covered by panels (they are the controls, so never hidden at an edge).
  const gmIcon = gmBtn.querySelector<HTMLElement>(".gm3d-ic")!;
  function placeControls(show: boolean) {
    linkSvg.classList.toggle("hide", !show);
    for (const { el } of [devLabels.ps5, devLabels.govee, gmLabel]) { el.classList.toggle("hide", !show); el.tabIndex = show ? 0 : -1; }
    if (!show) return;
    const items = [devLabels.ps5, devLabels.govee, gmLabel].map((l) => {
      const { w, h } = sizeOf(l.el), [x, y] = toScreen(l.pos);
      // Device buttons sit above their anchor; the Gaming Mode control is centred on the link.
      return { l, x, y: l === gmLabel ? y : y - h / 2 - 10, w, h };
    });
    const [p, g, m] = items;
    const overlap = (a: typeof p, b: typeof p) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 + 6 && Math.abs(a.y - b.y) < (a.h + b.h) / 2 + 6;
    // Keep the PS5 console visible: buttons covering it move above it (devices) or to its right (🎮).
    const cs = ps5Corners.map(toScreen), xs = cs.map((c) => c[0]), ys = cs.map((c) => c[1]);
    const bx0 = Math.min(...xs), bx1 = Math.max(...xs), by0 = Math.min(...ys), by1 = Math.max(...ys);
    const coversConsole = (it: typeof p) => it.x - it.w / 2 < bx1 && it.x + it.w / 2 > bx0 && it.y - it.h / 2 < by1 && it.y + it.h / 2 > by0;
    for (const it of [p, g]) if (coversConsole(it)) it.y = by0 - it.h / 2 - 6;
    if (coversConsole(m)) m.x = bx1 + m.w / 2 + 6;
    if (overlap(p, g)) g.y = p.y - (p.h + g.h) / 2 - 8;                   // LED above PS5
    for (const o of [p, g]) if (overlap(o, m)) m.y = o.y + (o.h + m.h) / 2 + 8; // 🎮 below
    const ins = fit ? panelInsets : { top: 0, right: 0, bottom: 0, left: 0 };
    const top = ins.top + 6, bottom = size.height - ins.bottom - 6, left = ins.left + 6, right = size.width - ins.right - 6;
    const clamp = (it: typeof p) => {
      it.x = Math.min(Math.max(it.x, left + it.w / 2), right - it.w / 2);
      it.y = Math.min(Math.max(it.y, top + it.h / 2), bottom - it.h / 2);
    };
    items.forEach(clamp);
    // Short screens (landscape): not enough height to stack them, so put PS5 and LED side by side.
    if (overlap(p, g)) {
      g.y = p.y; g.x = p.x + (p.w + g.w) / 2 + 8;
      if (g.x + g.w / 2 > right) { const shift = g.x + g.w / 2 - right; g.x -= shift; p.x -= shift; }
      clamp(p); clamp(g);
      for (const o of [p, g]) if (overlap(o, m)) { m.y = o.y + (o.h + m.h) / 2 + 8; clamp(m); }
    }
    for (const it of items) place(it.l.el, it.x, it.y);
    // The lines end at the centre of the 🎮 icon (not the caption), with a slight sag like a cable.
    const ey = m.y - m.h / 2 + gmIcon.offsetTop + gmIcon.offsetHeight / 2;
    for (const id of ["ps5", "govee"] as const) {
      const [ax, ay] = toScreen(linkFrom[id]);
      const d = `M${ax.toFixed(1)} ${ay.toFixed(1)}Q${((ax + m.x) / 2).toFixed(1)} ${((ay + ey) / 2 + 16).toFixed(1)} ${m.x.toFixed(1)} ${ey.toFixed(1)}`;
      for (const path of links[id].paths) path.setAttribute("d", d);
    }
  }

  /** The light the house floats on and the lamps' light in the space behind it follow the camera. */
  function placeBackdrop() {
    const spot = (el: HTMLElement, p: THREE.Vector3, metres: number, flat: number) => {
      const [x, y, behind] = toScreen(p);
      const px = metres * size.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * Math.max(1, camera.position.distanceTo(p)));
      el.style.visibility = behind ? "hidden" : "";
      el.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px) scale(${(px / 200).toFixed(3)},${(px * flat / 200).toFixed(3)})`;
    };
    const tilt = Math.max(.35, Math.min(1, (camera.position.y - target.y) / camera.position.distanceTo(target)));
    spot(under, pinV.copy(stage.position).setY(stage.position.y - 1.6), 27, tilt * .85);
    if (curFloor === "up") spot(aura, pinV.set(14.2, 1.2, 1.0), 9, .9);
  }

  /* ---------- Loop: runs only while something changes ---------- */
  const quality = new MotionQuality();
  let needsFrame = true, raf = 0, lastFrame = 0;
  let drewMoving = false;                 // the previous frame was drawn in motion, so its time can be judged
  let idle: number[] = [], measuredAt = -Infinity;
  /** A new picture is needed. */
  function wake() { needsFrame = true; if (started && !raf) { lastFrame = 0; raf = requestAnimationFrame(loop); } }

  let dim = 1;                            // whole-house dimming while Gaming Mode is active
  let linkActive = false;
  const level = { ps5: 0, govee: 0 }, goal = { ps5: 0, govee: 0 }; // how lit each device is (soft on and off)
  const LED_BLUE: Color = { r: 0, g: 0, b: 190 }; // the colour NEXUS sets
  const ledColor = new THREE.Color(), ledGlow = new THREE.Color(), OFF = new THREE.Color(0x10162c);
  function setLedColor(c: Color) {
    // The lamps' own hue at full strength; how bright it looks depends on the light, not on the numbers.
    const max = Math.max(c.r, c.g, c.b, 1);
    ledColor.setRGB(c.r / max, c.g / max, c.b / max, THREE.SRGBColorSpace);
    // A pure blue light looks far darker than it is: let a little of it spill over, as it does to the eye.
    ledGlow.copy(ledColor).lerp(new THREE.Color(0.1, 0.3, 1), ledColor.b > .6 && ledColor.r + ledColor.g < .3 ? .6 : .08);
    ledLights.forEach((l) => l.color.copy(ledGlow));
    ledWallMat.color.copy(ledGlow); ledFloorMat.color.copy(ledGlow);
    const css = `rgb(${[ledGlow.r, ledGlow.g, ledGlow.b].map((x) => Math.round(Math.min(1, x) ** (1 / 2.2) * 255)).join(" ")})`;
    host.style.setProperty("--led", css); labelLayer.style.setProperty("--led", css);
  }

  /** Moves everything that is animating to its place now. Returns true while something still moves. */
  function advance(now: number, dt: number): boolean {
    if (fly && !floorAnim) {
      const t = Math.min(1, Math.max(0, (now - fly.t0) / fly.dur)), k = ease(t);
      // An arc: the point looked at, the direction and the distance are blended separately.
      target.lerpVectors(fly.from.tgt, fly.to.tgt, k);
      const a = new THREE.Spherical().setFromVector3(v.subVectors(fly.from.cam, fly.from.tgt));
      const b = new THREE.Spherical().setFromVector3(v.subVectors(fly.to.cam, fly.to.tgt));
      const turnBy = THREE.MathUtils.euclideanModulo(b.theta - a.theta + Math.PI, 2 * Math.PI) - Math.PI;
      a.set(a.radius * Math.pow(b.radius / a.radius, k), a.phi + (b.phi - a.phi) * k, a.theta + turnBy * k);
      camera.position.setFromSpherical(a).add(target);
      if (t >= 1) {
        fly = null;
        const to = viewFor(room);
        if (to.cam.distanceTo(camera.position) > 0.01 || to.tgt.distanceTo(target) > 0.01) flyTo(room, 350);
      }
    }
    // Floors: cross-fade + glide during a floor change; only the chosen floor is shown when settled.
    if (floorAnim) {
      const k = Math.min(1, Math.max(0, (now - floorAnim.t0) / floorAnim.dur)), e = ease(k);
      arcAt(camera.position, floorAnim.cam, e); arcAt(target, floorAnim.tgt, e);
      // One curve for both: the floor being left fades out exactly as much as the new one fades in.
      const shown = smooth(0.08, 0.92, k);
      floorAlpha[floorAnim.from] = (1 - shown) ** 2; floorAlpha[floorAnim.to] = shown ** 2;
      // The floor being left glides away: the upper floor upwards, the ground floor downwards.
      const away = smooth(0, 0.7, k), toDown = floorAnim.to === "down" ? e : 1 - e;
      placeFloor("up", floorAnim.from === "up" ? 3 * away : 0);
      placeFloor("down", LY - (floorAnim.from === "down" ? 1.5 * away : 0));
      placeStage(LY * toDown, THREE.MathUtils.lerp(D, LD, toDown));
      if (k >= 1) {
        floorAnim = null; floorAlpha.up = curFloor === "up" ? 1 : 0; floorAlpha.down = curFloor === "down" ? 1 : 0;
        placeFloor("up", 0); placeFloor("down", LY);
        const v2 = viewFor(room); if (v2.cam.distanceTo(camera.position) > 0.01) flyTo(room, 350);
        if (pendingFloor) { const pf = pendingFloor; pendingFloor = null; api.setFloor(pf); }
      }
    }
    camera.lookAt(target);
    camera.updateMatrixWorld();
    applyFloorAlpha("up", floorAlpha.up); applyFloorAlpha("down", floorAlpha.down);
    let moving = !!fly || !!floorAnim;
    const follow = (from: number, to: number, speed: number) => {
      const next = reduce || Math.abs(to - from) < 0.004 ? to : from + (to - from) * (1 - Math.exp(-dt * speed));
      if (next !== to) moving = true;
      return next;
    };
    for (const w of cutWalls) {
      const next = follow(w.cur, w.target, 6);
      if (next !== w.cur) { w.cur = next; w.g.scale.y = next; dirtyShadows.add("down"); }
    }
    dim = follow(dim, linkActive ? 0.6 : 1, 3);
    level.ps5 = follow(level.ps5, goal.ps5, 3.5); level.govee = follow(level.govee, goal.govee, 3.5);

    // Lights: daylight base x Gaming Mode dimming (my room keeps its lamp).
    hemi.intensity = base.hemi * dim;
    for (const sun of Object.values(suns)) sun.intensity = base.sun * dim;
    scene.environmentIntensity = base.env * dim;
    for (const l of lamps) l.light.intensity = l.base * (l.room === "mitt" ? 0.5 + 0.5 * dim : dim);
    // The real devices light up the room.
    ledMat.color.lerpColors(OFF, v2c.copy(ledGlow).multiplyScalar(3).addScalar(.22), level.govee);
    ledLights.forEach((l, i) => { l.intensity = level.govee * (i ? 5.5 : 3.6); });
    setOpacity(ledWallMat, level.govee * .42); setOpacity(ledFloorMat, level.govee * .22);
    ps5LightMat.color.lerpColors(OFF, SCREEN_BLUE, level.ps5);
    setOpacity(ps5Halo.material, level.ps5 * .5);
    screenLight.intensity = level.ps5 * 2;
    home.visible = level.ps5 > 0; homeMat.color.setScalar(level.ps5 * 1.5);

    // Room highlight when selected: soft blue glow on the floor that fades out.
    for (const id of Object.keys(ROOMS) as RoomId[]) {
      const m = floorMats[id], k = highlight?.id === id ? Math.max(0, 1 - (now - highlight.t0) / 1400) : 0;
      m.emissive.setHex(0x3f8cff); m.emissiveIntensity = 0.38 * Math.sin(Math.PI * k);
    }
    if (highlight) { if (now - highlight.t0 > 1400) highlight = null; else moving = true; }
    return moving;
  }
  const v2c = new THREE.Color(), SCREEN_BLUE = new THREE.Color(0.5, 1.5, 4.2);

  function setResolution(scale: number) {
    const ratio = fullPixelRatio(dpr()) * scale;
    if (Math.abs(renderer.getPixelRatio() - ratio) > 0.01) renderer.setPixelRatio(ratio);
  }
  function loop(now: number) {
    raf = 0;
    if (disposed) return;
    const dtMs = lastFrame ? now - lastFrame : 0;
    lastFrame = now;
    if (!needsFrame) {
      // Still. The next few empty frames tell the screen's own rate (Low Power Mode shows 30 per second); then stop.
      if (dtMs && now - measuredAt > 20_000) idle.push(dtMs);
      drewMoving = false;
      if (idle.length >= 10) { quality.measureScreen(idle.slice(2)); idle = []; measuredAt = now; return; }
      if (now - measuredAt > 20_000) raf = requestAnimationFrame(loop);
      return;
    }
    idle = [];
    if (drewMoving && dtMs) quality.frame(dtMs);
    needsFrame = false;
    const moving = advance(now, Math.min(0.05, dtMs / 1000));
    placePins(); placeTv(room === "vardagsrum" && !fly); placeControls(room === "mitt" && !fly); placeBackdrop();
    host.classList.toggle("inside", !!room);
    // The last picture, the one that stays, always has every pixel of the screen.
    setResolution(moving ? quality.scale : 1);
    renderer.render(scene, camera);
    if (!moving && drewMoving) quality.rest();
    drewMoving = moving;
    if (moving) needsFrame = true;
    raf = requestAnimationFrame(loop);
  }

  /* ---------- Start ---------- */
  await finishFloor("up", W, D, [SX1, SZ1, SX2, SZ2]);
  await prepare(stage, null);
  setLedColor(LED_BLUE);
  applyDaylight();
  resize();
  const ro = new ResizeObserver(() => { sizes.clear(); resize(); });
  own({ dispose: () => ro.disconnect() });
  const dayTimer = window.setInterval(applyDaylight, 60_000);
  own({ dispose: () => window.clearInterval(dayTimer) });
  // iOS can throw away the graphics of a page in the background. three.js sets itself up again (with a new
  // shadow pass, after its own listener), but nothing here moves, so the picture has to be asked for.
  canvas.addEventListener("webglcontextrestored", () => {
    ownShadowPass();
    dirtyShadows.add("up"); if (lowerReady) dirtyShadows.add("down");
    wake();
  });
  const onShown = () => { if (!document.hidden) wake(); };
  document.addEventListener("visibilitychange", onShown);
  own({ dispose: () => document.removeEventListener("visibilitychange", onShown) });
  // Web fonts can arrive after the first frames and change the size of the screen labels.
  const onFontsLoaded = () => { sizes.clear(); wake(); };
  document.fonts?.addEventListener("loadingdone", onFontsLoaded);
  own({ dispose: () => document.fonts?.removeEventListener("loadingdone", onFontsLoaded) });
  own({ dispose: () => {
    cancelAnimationFrame(raf);
    scene.traverse((o) => { if (isDrawn(o) || (o as unknown as THREE.Points).isPoints) { const m = o as THREE.Mesh; m.geometry.dispose(); (m.material as THREE.Material).dispose(); } });
    for (const sun of Object.values(suns)) sun.shadow.map?.dispose();
  } });

  /** First picture: sweep in towards the house. Called when the page has told which area is free. */
  function start() {
    if (started) return;
    started = true;
    setResolution(1);
    const to = viewFor(room);
    if (reduce || room) setPose(to);
    else {
      const from = to.cam.clone().sub(to.tgt).applyAxisAngle(new THREE.Vector3(0, 1, 0), -0.5).multiplyScalar(1.45).add(to.tgt).add(new THREE.Vector3(0, 2, 0));
      setPose({ cam: from, tgt: to.tgt });
      fly = { t0: performance.now() + 60, dur: 2100, from: { cam: from, tgt: to.tgt.clone() }, to };
    }
    advance(performance.now(), 0); placeBackdrop();
    renderer.render(scene, camera);
    host.dataset.ready = "1"; // the house fades in (CSS)
    ro.observe(host);
    wake();
    setTimeout(startLower, fly ? 2300 : 200);
  }
  let lowerStarted = false;
  function startLower() {
    if (lowerStarted || disposed) return;
    lowerStarted = true;
    buildLower().then(() => {
      lowerReady = true;
      host.dataset.lower = "1";
      if (pendingFloor === "down") { pendingFloor = null; api.setFloor("down"); }
    }).catch((e) => { if (!disposed) console.error("Bottenvåningen kunde inte byggas", e); });
  }

  // Test mode only (compiled out of production): access for automated checks.
  if (__NEXUS_MOCK__) {
    const w = window as unknown as Record<string, unknown>;
    w.__nexusDebug = { THREE, scene, camera, renderer, quality, target, upperGroup, lowerGroup, wake, get moving() { return needsFrame; } };
    w.__nexusProject = (x: number, y: number, z: number) => toScreen(new THREE.Vector3(x, y, z)).slice(0, 2);
    const shownPins = () => pins.filter((x) => x.shown);
    w.__nexusRoomPoint = (name: string) => {
      const b = shownPins().find((x) => ROOMS[x.id].name === name)?.el.getBoundingClientRect();
      return b ? [b.x + b.width / 2, b.y + b.height / 2] : null;
    };
    w.__nexusRoomTexts = () => shownPins().map((x) => ROOMS[x.id].name);
    w.__nexusBounds = () => { const c = outline(curFloor).map(toScreen), x = c.map((q) => q[0]), y = c.map((q) => q[1]); return [Math.min(...x), Math.max(...x), Math.min(...y), Math.max(...y)]; };
  }

  let devicesKey = "", gamingKey = "", gamingKnown = false, fillTimer = 0;
  const api: House = {
    setFloor(f) {
      // A choice made during a floor change, or before the ground floor is built, is carried out afterwards.
      if (floorAnim) { pendingFloor = f; return; }
      if (f === curFloor) { pendingFloor = null; return; }
      if (f === "down" && !lowerReady) { pendingFloor = f; startLower(); return; }
      const from = curFloor;
      curFloor = f; room = null; highlight = null; fly = null;
      wake();
      updateCutaway();
      const to = viewFor(null);
      if (reduce) {
        floorAlpha.up = f === "up" ? 1 : 0; floorAlpha.down = f === "down" ? 1 : 0;
        placeStage(f === "up" ? 0 : LY, f === "up" ? D : LD); setPose(to); return;
      }
      // One soft arc: the midpoint is pulled towards the stairwell (x ~ 6, front of the house).
      const mid = (a: THREE.Vector3, b: THREE.Vector3, pull: THREE.Vector3, w: number) =>
        a.clone().add(b).multiplyScalar(0.5).lerp(pull, w);
      const camFrom = camera.position.clone(), tgtFrom = target.clone();
      floorAnim = {
        // Test mode can slow it down (to capture frames); always 1.5 s in production.
        t0: performance.now(), dur: 1500 * (__NEXUS_MOCK__ ? ((window as unknown as { __nexusSlow?: number }).__nexusSlow ?? 1) : 1), from, to: f,
        cam: { a: camFrom, b: to.cam.clone(), c: mid(camFrom, to.cam, new THREE.Vector3(6, (camFrom.y + to.cam.y) / 2, 11), 0.2) },
        tgt: { a: tgtFrom, b: to.tgt.clone(), c: mid(tgtFrom, to.tgt, new THREE.Vector3(5.9, LY / 2, 4.2), 0.5) }
      };
    },
    setRoom(id) {
      if (id === room) return;
      if (id && ROOMS[id].floor !== curFloor) return;
      if (floorAnim) return;
      room = id;
      updateCutaway();
      if (id) highlight = { id, t0: performance.now() };
      flyTo(id);
    },
    setLayout(nextFit, next, instant = false) {
      const same = started && nextFit === fit && (["top", "right", "bottom", "left"] as const).every((k) => Math.abs(next[k] - panelInsets[k]) < 2);
      if (same) return;
      fit = nextFit; panelInsets = { ...next };
      if (!started) { start(); return; }
      wake();
      updateCutaway();
      if (fly) { fly.to = viewFor(room); return; } // retarget the running flight
      if (instant || reduce) { setPose(viewFor(room)); return; }
      flyTo(room, 450);
    },
    setDevices(d) {
      // Called on every React render (each second): only an actual change touches the page or the scene.
      const key = JSON.stringify(d);
      if (key === devicesKey) return;
      devicesKey = key;
      for (const id of ["ps5", "govee"] as const) {
        const c = d.controls[id], el = devLabels[id].el as HTMLButtonElement;
        const strong = el.querySelector("strong")!, small = el.querySelector("small")!;
        if (strong.textContent !== c.title || small.textContent !== c.hint) {
          strong.textContent = c.title; small.textContent = c.hint;
          sizes.delete(el);
          if (room === "mitt") wake(); // the button changed size
        }
        el.disabled = c.disabled;
        el.classList.toggle("on", c.tone === "on");
        el.classList.toggle("unknown", c.tone === "unknown");
        el.classList.toggle("busy", c.busy);
        el.setAttribute("aria-label", `${c.title}. ${c.hint}`);
        el.setAttribute("aria-busy", String(c.busy));
        // 3D effects follow reported state only
        const on = d[id] === true;
        links[id].g.classList.toggle("on", on);
        if (goal[id] !== Number(on)) { goal[id] = Number(on); wake(); }
      }
      aura.classList.toggle("on", d.govee === true);
      if (d.govee === true || !d.goveeColor) setLedColor(d.goveeColor ?? LED_BLUE);
      if (d.ps5 === true && !home.visible) { home.visible = true; applyDaylight(); } // the clock on the home screen
    },
    setGaming(g) {
      const key = JSON.stringify(g);
      if (key === gamingKey) return;
      gamingKey = key;
      if (g.active && !linkActive && gamingKnown && !reduce) { // turned on now: the lines fill with light
        linkSvg.classList.add("filling"); window.clearTimeout(fillTimer);
        fillTimer = window.setTimeout(() => linkSvg.classList.remove("filling"), 2400);
      }
      if (g.active !== linkActive) { linkActive = g.active; wake(); }
      gamingKnown = true;
      linkSvg.classList.toggle("active", g.active); aura.classList.toggle("active", g.active);
      gmBtn.disabled = g.disabled;
      gmBtn.classList.toggle("active", g.active);
      gmBtn.classList.toggle("busy", g.busy);
      gmBtn.setAttribute("aria-label", g.label);
      gmBtn.title = g.label;
    },
    dispose() { if (!disposed) { window.clearTimeout(fillTimer); freeAll(); } }
  };
  return api;
  }
}
