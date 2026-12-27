// Soft darkness where furniture and walls meet the floor. Calculated once from their outlines and laid on
// the floor as a picture: the depth of ambient occlusion without any cost per frame.

/** Outline on the floor (metres) and how strongly it shades (1 = stands on the floor, less when it is above). */
export interface Footprint { points: [number, number][]; weight: number }

const PX = 20; // pixels per metre

function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const pass = (a: Float32Array, len: number, lines: number, step: number, stride: number) => {
    const out = new Float32Array(a.length);
    for (let l = 0; l < lines; l++) {
      const o = l * stride;
      let sum = 0;
      for (let i = -r; i <= r; i++) sum += a[o + Math.min(len - 1, Math.max(0, i)) * step];
      for (let i = 0; i < len; i++) {
        out[o + i * step] = sum / (2 * r + 1);
        sum += a[o + Math.min(len - 1, i + r + 1) * step] - a[o + Math.max(0, i - r) * step];
      }
    }
    return out;
  };
  let a = src;
  for (let k = 0; k < 2; k++) a = pass(pass(a, w, h, 1, w), h, w, w, 1);
  return a;
}

export async function contactShadow(width: number, depth: number, prints: Footprint[], hole: [number, number, number, number] | undefined,
  breathe: () => Promise<void>): Promise<HTMLCanvasElement> {
  const c = document.createElement("canvas");
  const w = c.width = Math.round(width * PX), h = c.height = Math.round(depth * PX);
  const g = c.getContext("2d", { willReadFrequently: true })!;
  for (const f of prints) {
    g.fillStyle = `rgba(0,0,0,${f.weight})`;
    g.beginPath();
    f.points.forEach(([x, z], i) => { if (i) g.lineTo(x * PX, z * PX); else g.moveTo(x * PX, z * PX); });
    g.fill();
  }
  const img = g.getImageData(0, 0, w, h), a = new Float32Array(w * h);
  for (let i = 0; i < a.length; i++) a[i] = img.data[i * 4 + 3] / 255;
  await breathe();
  const near = boxBlur(a, w, h, 2);
  await breathe();
  const wide = boxBlur(a, w, h, 9);
  await breathe();
  for (let i = 0; i < a.length; i++) {
    const x = (i % w) / PX, z = Math.floor(i / w) / PX;
    const open = hole && x > hole[0] && x < hole[2] && z > hole[1] && z < hole[3];
    img.data[i * 4] = 4; img.data[i * 4 + 1] = 5; img.data[i * 4 + 2] = 14;
    img.data[i * 4 + 3] = open ? 0 : Math.min(255, (near[i] * 0.42 + wide[i] * 0.62) * 255);
  }
  g.putImageData(img, 0, 0);
  return c;
}
