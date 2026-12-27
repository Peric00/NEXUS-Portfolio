// Boxes with soft edges for almost no cost: 24 corners and 44 triangles. The faces are flat and the normals
// turn over the narrow edge, so the edge catches the light like a rounded one.
import * as THREE from "three";

const CORNERS = [-1, 1].flatMap((x) => [-1, 1].flatMap((y) => [-1, 1].map((z) => [x, y, z] as const)));
const corner = (x: number, y: number, z: number) => ((x + 1) / 2) * 4 + ((y + 1) / 2) * 2 + (z + 1) / 2;
/** Vertex of a corner on the face of one axis (0 = x, 1 = y, 2 = z). */
const vertex = (c: number, axis: number) => c * 3 + axis;

const INDEX: number[] = (() => {
  // Any box shows which way round each triangle must go.
  const pos = positions(2, 2, 2, 0.5), out: number[] = [];
  const at = (i: number) => new THREE.Vector3(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
  const tri = (a: number, b: number, c: number) => {
    const A = at(a), n = at(b).sub(A).cross(at(c).sub(A));
    if (n.dot(A) < 0) out.push(a, c, b); else out.push(a, b, c);
  };
  const quad = (a: number, b: number, c: number, d: number) => { tri(a, b, c); tri(a, c, d); };
  for (let axis = 0; axis < 3; axis++) for (const s of [-1, 1]) {
    const c = (u: number, v: number) => { const p = [0, 0, 0]; p[axis] = s; p[(axis + 1) % 3] = u; p[(axis + 2) % 3] = v; return corner(p[0], p[1], p[2]); };
    quad(vertex(c(-1, -1), axis), vertex(c(1, -1), axis), vertex(c(1, 1), axis), vertex(c(-1, 1), axis));
    const other = (axis + 1) % 3; // the four edges along the third axis
    for (const u of [-1, 1]) quad(vertex(c(u, -1), axis), vertex(c(u, 1), axis), vertex(c(u, 1), other), vertex(c(u, -1), other));
  }
  for (let i = 0; i < 8; i++) tri(vertex(i, 0), vertex(i, 1), vertex(i, 2));
  return out;
})();

function positions(w: number, h: number, d: number, r: number): Float32Array {
  const out = new Float32Array(72), half = [w / 2, h / 2, d / 2];
  CORNERS.forEach((c, i) => {
    for (let axis = 0; axis < 3; axis++) for (let k = 0; k < 3; k++)
      out[(i * 3 + axis) * 3 + k] = c[k] * (half[k] - (k === axis ? 0 : r));
  });
  return out;
}

const NORMALS = (() => {
  const out = new Float32Array(72);
  CORNERS.forEach((c, i) => { for (let axis = 0; axis < 3; axis++) out[(i * 3 + axis) * 3 + axis] = c[axis]; });
  return out;
})();

/** Box centred on the origin with edges of radius r (r must be smaller than half of every side). */
export function softBox(w: number, h: number, d: number, r: number): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(positions(w, h, d, r), 3));
  g.setAttribute("normal", new THREE.BufferAttribute(NORMALS.slice(), 3));
  g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(48), 2)); // set from world coordinates when merged
  g.setIndex(INDEX);
  return g;
}

/** Texture coordinates from the position (1 unit = 1 m x scale), so patterns continue across pieces. */
export function worldUV(g: THREE.BufferGeometry, scale: number): void {
  const p = g.attributes.position.array, n = g.attributes.normal.array, uv = g.attributes.uv;
  for (let i = 0; i < uv.count; i++) {
    const k = i * 3, ax = Math.abs(n[k]), ay = Math.abs(n[k + 1]), az = Math.abs(n[k + 2]);
    if (ay >= ax && ay >= az) uv.setXY(i, p[k] * scale, p[k + 2] * scale);
    else if (ax >= az) uv.setXY(i, p[k + 2] * scale, p[k + 1] * scale);
    else uv.setXY(i, p[k] * scale, p[k + 1] * scale);
  }
  uv.needsUpdate = true;
}
