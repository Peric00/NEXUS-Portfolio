// Procedural canvas textures: no image files, everything is drawn at startup.
import * as THREE from "three";

// Deterministic random so the house looks the same on every load.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  return [c, c.getContext("2d")!];
}

function tex(c: HTMLCanvasElement, { repeat = true, color = true } = {}): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  if (color) t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

/** Smoked oak in long, calm planks. One tile = 2 x 2 m (use world UVs with scale 0.5). */
export function woodFloor(size = 1024): THREE.CanvasTexture {
  const [c, g] = canvas(size, size), r = rng(7);
  const COLS = 11, plankW = size / COLS;
  for (let col = 0; col < COLS; col++) {
    let y = -r() * size * 0.5;
    while (y < size) {
      const len = size * (0.55 + r() * 0.35), x = col * plankW;
      const l = 39 + r() * 9, sat = 30 + r() * 6, hue = 27 + r() * 4;
      const tone = g.createLinearGradient(x, 0, x + plankW, 0);
      tone.addColorStop(0, `hsl(${hue} ${sat}% ${l - 2}%)`); tone.addColorStop(.5, `hsl(${hue} ${sat}% ${l + 1.5}%)`); tone.addColorStop(1, `hsl(${hue} ${sat}% ${l - 2}%)`);
      g.fillStyle = tone; g.fillRect(x, y, plankW, len);
      g.save(); g.beginPath(); g.rect(x, y, plankW, len); g.clip();
      for (let k = 0; k < 16; k++) {
        g.strokeStyle = `hsla(${hue - 3} ${sat}% ${l - 8 - r() * 8}% / ${0.12 + r() * 0.2})`;
        g.lineWidth = 0.6 + r() * 1.4;
        const x0 = x + r() * plankW;
        g.beginPath(); g.moveTo(x0, y);
        g.bezierCurveTo(x0 + (r() - .5) * 10, y + len * .33, x0 + (r() - .5) * 10, y + len * .66, x0 + (r() - .5) * 6, y + len);
        g.stroke();
      }
      g.restore();
      g.fillStyle = "rgba(16,9,5,.5)"; g.fillRect(x, y, plankW, 1.5);
      y += len;
    }
    g.fillStyle = "rgba(16,9,5,.5)"; g.fillRect(col * plankW, 0, 1.5, size);
  }
  return tex(c);
}

/** Large stone tiles with thin joints. One tile of the texture = 1.2 x 1.2 m (scale 1 / 1.2). */
export function stoneTiles(size = 512): THREE.CanvasTexture {
  const [c, g] = canvas(size, size), r = rng(17), half = size / 2;
  for (let i = 0; i < 4; i++) {
    const x = (i % 2) * half, y = (i >> 1) * half;
    g.fillStyle = `hsl(222 9% ${82 + r() * 5}%)`; g.fillRect(x, y, half, half);
    for (let k = 0; k < 260; k++) { g.fillStyle = `rgba(${r() < .5 ? "20,26,44" : "255,255,255"},${r() * .05})`; g.fillRect(x + r() * half, y + r() * half, 2 + r() * 26, 1 + r() * 3); }
    g.strokeStyle = "rgba(24,30,50,.55)"; g.lineWidth = 3; g.strokeRect(x, y, half, half);
  }
  return tex(c);
}

/** Fine wood grain without seams (furniture). One tile = 1 m. */
export function woodGrain(size = 512): THREE.CanvasTexture {
  const [c, g] = canvas(size, size), r = rng(11);
  g.fillStyle = "#b8956a"; g.fillRect(0, 0, size, size);
  for (let k = 0; k < 160; k++) {
    g.strokeStyle = `rgba(${90 + r() * 40},${60 + r() * 25},${30 + r() * 15},${0.15 + r() * 0.25})`;
    g.lineWidth = 0.5 + r() * 2;
    const x0 = r() * size;
    g.beginPath(); g.moveTo(x0, 0);
    g.bezierCurveTo(x0 + (r() - .5) * 30, size * .33, x0 + (r() - .5) * 30, size * .66, x0, size);
    g.stroke();
  }
  return tex(c);
}

/** Woven fabric (light grey, tinted by material colour). One tile = 0.5 m. */
export function fabric(size = 256): THREE.CanvasTexture {
  const [c, g] = canvas(size, size), r = rng(3);
  g.fillStyle = "#d9d9d9"; g.fillRect(0, 0, size, size);
  for (let i = 0; i < size; i += 2) {
    g.fillStyle = `rgba(255,255,255,${0.08 + r() * 0.08})`; g.fillRect(0, i, size, 1);
    g.fillStyle = `rgba(0,0,0,${0.06 + r() * 0.08})`; g.fillRect(i, 0, 1, size);
  }
  for (let k = 0; k < 2500; k++) { g.fillStyle = `rgba(0,0,0,${r() * 0.08})`; g.fillRect(r() * size, r() * size, 1 + r() * 2, 1); }
  return tex(c);
}

/** Matte plaster: very subtle mottling. One tile = 2 m. */
export function plaster(size = 256): THREE.CanvasTexture {
  const [c, g] = canvas(size, size), r = rng(5);
  g.fillStyle = "#f2f2f2"; g.fillRect(0, 0, size, size);
  // Fine grain only: large blotches read as stains.
  for (let k = 0; k < 6000; k++) {
    g.fillStyle = `rgba(${r() < .5 ? "0,0,0" : "255,255,255"},${0.012 + r() * 0.016})`;
    g.fillRect(r() * size, r() * size, 1 + r() * 1.5, 1 + r() * 1.5);
  }
  return tex(c);
}

/** Leather: dark with soft mottling and fine creases. */
export function leather(size = 256): THREE.CanvasTexture {
  const [c, g] = canvas(size, size), r = rng(9);
  g.fillStyle = "#cfcfcf"; g.fillRect(0, 0, size, size);
  for (let k = 0; k < 1400; k++) {
    g.fillStyle = `rgba(0,0,0,${0.03 + r() * 0.06})`;
    g.beginPath(); g.arc(r() * size, r() * size, 1 + r() * 3, 0, Math.PI * 2); g.fill();
  }
  return tex(c);
}

/** Abstract art for wall paintings. */
export function painting(seed: number, palette: string[]): THREE.CanvasTexture {
  const [c, g] = canvas(256, 320), r = rng(seed);
  const bg = g.createLinearGradient(0, 0, 256, 320);
  bg.addColorStop(0, palette[0]); bg.addColorStop(1, palette[1]);
  g.fillStyle = bg; g.fillRect(0, 0, 256, 320);
  for (let k = 0; k < 7; k++) {
    g.fillStyle = palette[2 + (k % (palette.length - 2))];
    g.globalAlpha = 0.5 + r() * 0.5;
    g.beginPath();
    if (r() < 0.5) g.arc(r() * 256, r() * 320, 20 + r() * 70, 0, Math.PI * 2);
    else g.rect(r() * 200, r() * 260, 30 + r() * 120, 10 + r() * 60);
    g.fill();
  }
  g.globalAlpha = 1;
  return tex(c, { repeat: false });
}

/** View through a window: night sky with stars and moon, or a light day sky. */
export function sky(kind: "day" | "night"): THREE.CanvasTexture {
  const [c, g] = canvas(256, 256), r = rng(kind === "day" ? 21 : 22);
  const grad = g.createLinearGradient(0, 0, 0, 256);
  if (kind === "night") {
    grad.addColorStop(0, "#040a26"); grad.addColorStop(.6, "#16286a"); grad.addColorStop(1, "#3a3f96");
    g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
    for (let k = 0; k < 90; k++) { g.fillStyle = `rgba(255,255,255,${0.3 + r() * 0.7})`; g.fillRect(r() * 256, r() * 200, 1 + (r() < .1 ? 1 : 0), 1); }
    const moon = g.createRadialGradient(180, 70, 4, 180, 70, 60);
    moon.addColorStop(0, "rgba(220,230,255,.55)"); moon.addColorStop(1, "rgba(220,230,255,0)");
    g.fillStyle = moon; g.fillRect(0, 0, 256, 256);
    g.fillStyle = "#f4f1e4"; g.beginPath(); g.arc(180, 70, 14, 0, Math.PI * 2); g.fill();
    g.fillStyle = "rgba(170,170,160,.35)"; // soft maria
    g.beginPath(); g.arc(175, 66, 4, 0, Math.PI * 2); g.arc(186, 75, 3, 0, Math.PI * 2); g.fill();
    // treeline silhouette
    g.fillStyle = "#03050f";
    g.beginPath(); g.moveTo(0, 256);
    for (let x = 0; x <= 256; x += 4) g.lineTo(x, 218 - Math.abs(Math.sin(x * .05)) * 12 - r() * 9);
    g.lineTo(256, 256); g.fill();
  } else {
    grad.addColorStop(0, "#3f86d8"); grad.addColorStop(.7, "#a9d2fb"); grad.addColorStop(1, "#e6f2ff");
    g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
    for (let k = 0; k < 16; k++) { // thin, soft clouds
      const x = r() * 256, y = 40 + r() * 120, w = 40 + r() * 60;
      g.save(); g.translate(x, y); g.scale(w, 7 + r() * 9);
      const cloud = g.createRadialGradient(0, 0, 0, 0, 0, 1);
      cloud.addColorStop(0, "rgba(255,255,255,.5)"); cloud.addColorStop(1, "rgba(255,255,255,0)");
      g.fillStyle = cloud; g.beginPath(); g.arc(0, 0, 1, 0, Math.PI * 2); g.fill(); g.restore();
    }
    g.fillStyle = "#2f5a3c";
    g.beginPath(); g.moveTo(0, 256);
    for (let x = 0; x <= 256; x += 4) g.lineTo(x, 218 - Math.abs(Math.sin(x * .05)) * 12 - r() * 9);
    g.lineTo(256, 256); g.fill();
  }
  return tex(c, { repeat: false });
}

/** A console-style home screen (generic, no brand marks) shown on the monitor when the PS5 is on. */
export function consoleHome(time: string): THREE.CanvasTexture {
  const [c, g] = canvas(640, 360);
  const bg = g.createLinearGradient(0, 0, 640, 360);
  bg.addColorStop(0, "#071a4a"); bg.addColorStop(.55, "#0c2f7a"); bg.addColorStop(1, "#04102e");
  g.fillStyle = bg; g.fillRect(0, 0, 640, 360);
  const hero = g.createRadialGradient(470, 210, 10, 470, 210, 260);
  hero.addColorStop(0, "rgba(80,170,255,.55)"); hero.addColorStop(1, "rgba(80,170,255,0)");
  g.fillStyle = hero; g.fillRect(0, 0, 640, 360);
  // top bar
  g.fillStyle = "rgba(255,255,255,.85)"; g.font = "600 15px Inter, system-ui, sans-serif";
  g.fillText("Spel", 34, 36); g.fillStyle = "rgba(255,255,255,.5)"; g.fillText("Media", 84, 36);
  g.textAlign = "right"; g.fillStyle = "rgba(255,255,255,.85)"; g.fillText(time, 606, 36); g.textAlign = "left";
  // tiles
  const colors = ["#e94f37", "#2fbf71", "#f6c344", "#7b5cff", "#20b2d8", "#ff7aa2", "#9aa3c7"];
  let x = 34;
  colors.forEach((col, i) => {
    const s = i === 0 ? 92 : 62, y = i === 0 ? 70 : 85;
    g.fillStyle = col;
    g.beginPath(); g.roundRect(x, y, s, s, 10); g.fill();
    if (i === 0) { g.strokeStyle = "rgba(255,255,255,.95)"; g.lineWidth = 3; g.stroke(); }
    x += s + 12;
  });
  g.fillStyle = "rgba(255,255,255,.95)"; g.font = "700 26px Inter, system-ui, sans-serif"; g.fillText("Välkommen tillbaka", 34, 215);
  g.fillStyle = "rgba(255,255,255,.6)"; g.font = "500 15px Inter, system-ui, sans-serif"; g.fillText("Fortsätt där du slutade", 34, 242);
  g.fillStyle = "rgba(255,255,255,.9)"; g.beginPath(); g.roundRect(34, 268, 120, 38, 19); g.fill();
  g.fillStyle = "#0b1d4d"; g.font = "600 15px Inter, system-ui, sans-serif"; g.fillText("Spela", 72, 292);
  return tex(c, { repeat: false });
}

/** Living-room TV: dim ambient picture. */
export function tvAmbient(): THREE.CanvasTexture {
  const [c, g] = canvas(512, 288);
  const bg = g.createLinearGradient(0, 0, 512, 288);
  bg.addColorStop(0, "#120a2e"); bg.addColorStop(.5, "#1d2a6b"); bg.addColorStop(1, "#0a2a3a");
  g.fillStyle = bg; g.fillRect(0, 0, 512, 288);
  const a = g.createRadialGradient(150, 200, 5, 150, 200, 220);
  a.addColorStop(0, "rgba(56,224,166,.35)"); a.addColorStop(1, "rgba(56,224,166,0)");
  g.fillStyle = a; g.fillRect(0, 0, 512, 288);
  const b = g.createRadialGradient(380, 90, 5, 380, 90, 200);
  b.addColorStop(0, "rgba(124,92,255,.45)"); b.addColorStop(1, "rgba(124,92,255,0)");
  g.fillStyle = b; g.fillRect(0, 0, 512, 288);
  return tex(c, { repeat: false });
}

/**
 * What shiny things reflect: a dark studio in space with a few large, soft lamps (high dynamic range).
 * Cool light above, a warm one to the side and a violet one behind. Written straight into the layout that
 * three.js uses for blurred reflections (cube_uv_reflection_fragment): the lamps are simple shapes, so each
 * roughness is calculated instead of blurred by the GPU, which would take several extra shaders at start.
 */
export function studio(): THREE.DataTexture {
  const MAX_MIP = 5, top = 2 ** MAX_MIP, W = 3 * Math.max(top, 112), H = 4 * top;
  const data = new Uint16Array(W * H * 4);
  const lamps = ([ // degrees round, degrees up, radius in degrees, colour x strength
    [40, 62, 26, 5.2, 6.0, 7.6], [160, 34, 17, 7.5, 4.9, 2.9], [285, 28, 20, 2.6, 2.2, 6.4], [220, 74, 18, 3.4, 4.0, 5.0]
  ] as const).map(([az, el, size, ...c]) => {
    const a = az * Math.PI / 180, e = el * Math.PI / 180;
    return { x: Math.cos(e) * Math.cos(a), y: Math.sin(e), z: Math.cos(e) * Math.sin(a), size, c };
  });
  const half = THREE.DataUtils.toHalfFloat, one = half(1);
  // Mip levels and the roughness each one is read for (roughnessToMip in three.js).
  const roughness = (mip: number) => mip >= 4 ? 2 ** (-mip / 2) / 1.16 : [1, .8, .65, .5, .4, .305][mip + 2];
  for (let mip = MAX_MIP; mip >= -2; mip--) {
    const size = 2 ** Math.max(mip, 4), x0 = Math.max(4 - mip, 0) * 48, y0 = 4 * (top - size), r = roughness(mip);
    const soft = 2.5 + 42 * r * r, spread = lamps.map((l) => l.size ** 2 / (l.size ** 2 + (soft * 1.6) ** 2));
    for (let face = 0; face < 6; face++) for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
      const u = ((i - .5) / (size - 2)) * 2 - 1, v = ((j - .5) / (size - 2)) * 2 - 1;
      const d = [[1, v, u], [-u, 1, -v], [-u, v, 1], [-1, v, -u], [-u, -1, v], [u, v, -1]][face];
      const n = Math.hypot(d[0], d[1], d[2]), x = d[0] / n, y = d[1] / n, z = d[2] / n;
      const up = (Math.max(0, y) * (1 - r) + (y * .5 + .5) * r) ;
      let cr = .10 + .26 * up, cg = .115 + .31 * up, cb = .19 + .44 * up;
      lamps.forEach((l, k) => {
        const angle = Math.acos(Math.min(1, Math.max(-1, x * l.x + y * l.y + z * l.z))) * 57.2958;
        const w = spread[k] / (1 + Math.exp((angle - l.size) / soft));
        cr += l.c[0] * w; cg += l.c[1] * w; cb += l.c[2] * w;
      });
      const at = ((y0 + j + (face > 2 ? size : 0)) * W + x0 + (face % 3) * size + i) * 4;
      data[at] = half(cr); data[at + 1] = half(cg); data[at + 2] = half(cb); data[at + 3] = one;
    }
  }
  const t = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.HalfFloatType);
  t.mapping = THREE.CubeUVReflectionMapping;
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

/** Window light on the floor: large, very soft falloff with fine dithering, so it never looks blotchy or banded. */
export function softPool(): THREE.CanvasTexture {
  const size = 256, [c, g] = canvas(size, size);
  const img = g.createImageData(size, size), r = rng(13);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = (x + 0.5) / size * 2 - 1, dy = (y + 0.5) / size * 2 - 1;
    const d = Math.min(1, Math.sqrt(dx * dx + dy * dy));
    const a = Math.pow(Math.cos(d * Math.PI / 2), 2.2);                 // smooth, reaches 0 at the edge
    const v = Math.max(0, Math.min(255, Math.round(a * 255 + (r() - 0.5) * 1.5)));
    const i = (y * size + x) * 4;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = 255; img.data[i + 3] = v;
  }
  g.putImageData(img, 0, 0);
  const t = tex(c, { repeat: false });
  t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter;
  return t;
}

/** Soft radial glow (light pools, LED halo). */
export function radialGlow(rgb: string): THREE.CanvasTexture {
  const [c, g] = canvas(128, 128);
  const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  r.addColorStop(0, `rgba(${rgb},1)`); r.addColorStop(1, `rgba(${rgb},0)`);
  g.fillStyle = r; g.fillRect(0, 0, 128, 128);
  return tex(c, { repeat: false });
}
