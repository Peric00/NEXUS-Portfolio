// Each floor is lit only by its own lamps and its own sun (with its own shadow map).
//
// three.js compiles the number of lights into every shader. When the lamps were shown and hidden with
// their floor, a floor change gave every material a new shader (a stall the first time) and let the lamps
// and shadows of one floor fall on the other one (light that jumped halfway through). Now all lights are
// always in the scene, in a fixed order (upper floor first), and each material picks its floor's lights
// at compile time: the same number of lights per pixel as before, and no shader ever changes.
import * as THREE from "three";

const FLOOR_INDEX = { up: 0, down: 1 } as const;

/** Wraps the body of one unrolled light loop so only the material's own floor's lights are used. */
function guardLoop(chunk: string, count: string, condition: string): string {
  const pattern = new RegExp(
    `(for \\( int i = 0; i < ${count}; i \\+\\+ \\) \\{)([\\s\\S]+?)(\\}\\s+#pragma unroll_loop_end)`);
  const patched = chunk.replace(pattern, (_all, head: string, body: string, tail: string) =>
    `${head}\n#if FLOOR == 2 || ${condition}\n${body}\n#endif\n\t${tail}`);
  if (patched === chunk) throw new Error(`floorLights: ${count} loop not found in this version of three.js`);
  return patched;
}

/** The patched light chunk (exported for tests). FLOOR 2 = not part of a floor: all lights, like plain three.js. */
export function patchLights(chunk: string): string {
  const points = guardLoop(chunk, "NUM_POINT_LIGHTS",
    "( FLOOR == 0 && UNROLLED_LOOP_INDEX < FLOOR_POINTS ) || ( FLOOR == 1 && UNROLLED_LOOP_INDEX >= FLOOR_POINTS )");
  const all = guardLoop(points, "NUM_DIR_LIGHTS", "UNROLLED_LOOP_INDEX == FLOOR");
  return `#ifndef FLOOR\n#define FLOOR 2\n#define FLOOR_POINTS 0\n#endif\n${all}`;
}

/**
 * Opaque materials normally force alpha to 1, in a separate shader. Floor materials always use their
 * opacity (1 when not fading), so the same shader also fades.
 */
export function patchOpaque(chunk: string): string {
  const patched = chunk.replace("#ifdef OPAQUE", "#if defined( OPAQUE ) && ! defined( FLOOR )");
  if (patched === chunk) throw new Error("floorLights: OPAQUE not found in this version of three.js");
  return patched;
}

let installed = false;
/** Changes three.js' shared shader code. Materials without a floor are not affected. */
export function installFloorLights(): void {
  if (installed) return;
  installed = true;
  const chunks = THREE.ShaderChunk as unknown as Record<string, string>;
  chunks.lights_fragment_begin = patchLights(chunks.lights_fragment_begin);
  chunks.opaque_fragment = patchOpaque(chunks.opaque_fragment);
}

/** Before the material's first use: light it with this floor's lights. upperPoints = point lights on the upper floor. */
export function assignFloor(m: THREE.Material, floor: "up" | "down", upperPoints: number): void {
  if ((m as THREE.ShaderMaterial).isShaderMaterial) return; // own shader (the Gaming Mode lines): not lit
  m.defines = { ...m.defines, FLOOR: FLOOR_INDEX[floor], FLOOR_POINTS: upperPoints };
}
