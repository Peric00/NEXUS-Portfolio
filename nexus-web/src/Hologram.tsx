import { useMemo } from "react";

// Shown at once while the 3D house is being built: the floor plan as a drawing of light, seen from the same
// direction as the house (see FRAMES in scene/house.ts). Plain SVG, so it needs none of the 3D code.
type P = [number, number, number];
const W = 14, D = 6.5, H = 2.3, G = 5.36, R = 10.6, GZ = 4.5;
const WALLS: [number, number, number, number][] = [
  [0, 0, W, 0], [0, 0, 0, D], [W, 0, W, D], [G, 0, G, D], [R, 0, R, D], [0, GZ, G, GZ]
];

export function Hologram({ portrait, done }: { portrait: boolean; done: boolean }) {
  const { viewBox, floor, walls } = useMemo(() => {
    const dir: P = portrait ? [-8.8, 12.8, 3.9] : [-5.8, 12, 11.2];
    const n = Math.hypot(...dir), f = dir.map((v) => v / n) as P, side = Math.hypot(f[0], f[2]);
    const right: P = [f[2] / side, 0, -f[0] / side];
    const up: P = [-f[1] * right[2], f[2] * right[0] - f[0] * right[2], f[1] * right[0]].map((v) => v * 1) as P;
    const all: [number, number][] = [];
    const at = (p: P): string => {
      const q: [number, number] = [p[0] * right[0] + p[2] * right[2], -Math.abs(up[1]) * p[1] - (p[0] * -f[0] + p[2] * -f[2]) / side * f[1]];
      all.push(q); return `${q[0].toFixed(2)} ${q[1].toFixed(2)}`;
    };
    const floor = `M${at([0, 0, 0])}L${at([W, 0, 0])}L${at([W, 0, D])}L${at([0, 0, D])}Z`;
    const walls = WALLS.map(([x1, z1, x2, z2]) => `M${at([x1, 0, z1])}L${at([x1, H, z1])}L${at([x2, H, z2])}L${at([x2, 0, z2])}Z`);
    const xs = all.map((q) => q[0]), ys = all.map((q) => q[1]), x0 = Math.min(...xs) - .3, y0 = Math.min(...ys) - .3;
    return { viewBox: `${x0} ${y0} ${Math.max(...xs) - x0 + .3} ${Math.max(...ys) - y0 + .3}`, floor, walls };
  }, [portrait]);
  return (
    <div className={`holo${done ? " done" : ""}`} role="status" aria-label={done ? undefined : "Huset byggs upp"}>
      <svg viewBox={viewBox} aria-hidden="true">
        <path className="holo-floor" d={floor} />
        {walls.map((d, i) => <path key={i} className="holo-wall" d={d} pathLength={100} style={{ animationDelay: `${i * .09}s` }} />)}
      </svg>
    </div>
  );
}
