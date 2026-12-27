import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { assignFloor, patchLights, patchOpaque } from "./floorLights";

// Same expansion as three.js does (WebGLProgram): light counts, then loop unrolling.
const expand = (chunk: string, points: number, dirs: number) => chunk
  .replace(/NUM_POINT_LIGHTS/g, String(points)).replace(/NUM_DIR_LIGHTS/g, String(dirs))
  .replace(/#pragma unroll_loop_start\s+for\s*\(\s*int\s+i\s*=\s*(\d+)\s*;\s*i\s*<\s*(\d+)\s*;\s*i\s*\+\+\s*\)\s*{([\s\S]+?)}\s+#pragma unroll_loop_end/g,
    (_all, from: string, to: string, body: string) => Array.from({ length: Number(to) - Number(from) },
      (_x, i) => body.replace(/\[\s*i\s*\]/g, `[ ${i} ]`).replace(/UNROLLED_LOOP_INDEX/g, String(i))).join(""));

// The lights a floor's material ends up with: the loop bodies whose #if is true.
function lightsFor(floor: number, points: number, dirs: number, upperPoints: number) {
  const out = { point: [] as number[], dir: [] as number[] };
  const glsl = expand(patchLights(THREE.ShaderChunk.lights_fragment_begin), points, dirs);
  for (const [, condition, body] of glsl.matchAll(/#if FLOOR == 2 \|\| ([^\n]+)\n([\s\S]+?)RE_Direct\(/g)) {
    const on = floor === 2 || Function(`return ${condition.replace(/FLOOR_POINTS/g, String(upperPoints)).replace(/FLOOR/g, String(floor))}`)();
    const point = /= pointLights\[ (\d+) \]/.exec(body), dir = /= directionalLights\[ (\d+) \]/.exec(body);
    if (on && point) out.point.push(Number(point[1]));
    if (on && dir) out.dir.push(Number(dir[1]));
  }
  return out;
}

describe("floor lights", () => {
  it("gives each floor only its own lamps and its own sun", () => {
    expect(lightsFor(0, 5, 2, 2)).toEqual({ point: [0, 1], dir: [0] });
    expect(lightsFor(1, 5, 2, 2)).toEqual({ point: [2, 3, 4], dir: [1] });
  });

  it("leaves materials without a floor unchanged: all lights", () => {
    expect(lightsFor(2, 5, 2, 0)).toEqual({ point: [0, 1, 2, 3, 4], dir: [0, 1] });
    expect(patchLights(THREE.ShaderChunk.lights_fragment_begin)).toContain("#define FLOOR 2");
  });

  it("keeps every preprocessor block closed", () => {
    const glsl = patchLights(THREE.ShaderChunk.lights_fragment_begin);
    expect(glsl.match(/^\s*#if/gm)!.length).toBe(glsl.match(/^\s*#endif/gm)!.length);
  });

  it("lets floor materials fade without a separate opaque shader", () => {
    expect(patchOpaque(THREE.ShaderChunk.opaque_fragment)).toContain("#if defined( OPAQUE ) && ! defined( FLOOR )");
  });

  it("assigns the floor and keeps a material's own defines", () => {
    const m = new THREE.MeshStandardMaterial();
    assignFloor(m, "down", 7);
    expect(m.defines).toEqual({ STANDARD: "", FLOOR: 1, FLOOR_POINTS: 7 });
    const line = new THREE.ShaderMaterial();
    assignFloor(line, "up", 7);
    expect(line.defines).toEqual({});
  });
});
