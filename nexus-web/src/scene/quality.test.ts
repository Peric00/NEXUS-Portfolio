import { describe, expect, it } from "vitest";
import { fullPixelRatio, MOTION_SCALES, MotionQuality } from "./quality";

const run = (q: MotionQuality, dt: number, frames: number) => { for (let i = 0; i < frames; i++) q.frame(dt); };

describe("sharpness", () => {
  it("uses every pixel of an iPhone screen", () => {
    expect(fullPixelRatio(3)).toBe(3);
    expect(fullPixelRatio(2)).toBe(2);
    expect(fullPixelRatio(0.8)).toBe(1);
    expect(fullPixelRatio(4)).toBe(3);
  });

  it("does not mistake Low Power Mode (30 frames per second) for a slow phone", () => {
    const q = new MotionQuality();
    q.measureScreen(Array(10).fill(33.3));
    run(q, 33.3, 600);
    expect(q.scale).toBe(1);
  });

  it("lowers the resolution in motion when frames are missed, and never below the last step", () => {
    const q = new MotionQuality();
    q.measureScreen(Array(10).fill(16.7));
    run(q, 33.3, 12);
    expect(q.scale).toBe(MOTION_SCALES[1]);
    run(q, 33.3, 600);
    expect(q.scale).toBe(MOTION_SCALES[2]);
  });

  it("raises it again when it is smooth", () => {
    const q = new MotionQuality();
    run(q, 33.3, 24);
    expect(q.scale).toBe(MOTION_SCALES[2]);
    run(q, 16.7, 24 * 2);
    expect(q.scale).toBe(1);
  });

  it("does not jump back and forth when full resolution is just too much", () => {
    const q = new MotionQuality();
    let changes = 0;
    for (let i = 0; i < 6000; i++) if (q.frame(q.scale === 1 ? 33.3 : 16.7)) changes++;
    expect(changes).toBeLessThan(70); // 6000 frames = 100 s of uninterrupted movement
  });

  it("ignores a pause in the app and a few slow frames", () => {
    const q = new MotionQuality();
    for (let i = 0; i < 200; i++) q.frame(i % 10 === 0 ? 60 : i % 33 === 0 ? 900 : 16.7);
    expect(q.scale).toBe(1);
  });
});
