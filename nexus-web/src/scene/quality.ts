// Sharpness first. A still picture is always drawn at the screen's full resolution. Only while something
// moves may the resolution be lowered, and only when the phone cannot keep up with its own screen. It is
// raised again as soon as there is room. The screen's own rate is measured, so 30 frames per second in
// iPhone's Low Power Mode is never mistaken for a slow phone.

/** Share of the full resolution used while moving, best first. */
export const MOTION_SCALES = [1, 0.8, 0.62] as const;

/** Full resolution: every pixel of the screen (iPhones have 3 per point), but no more than 3. */
export const fullPixelRatio = (deviceRatio: number): number => Math.min(Math.max(deviceRatio, 1), 3);

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1];

const DECIDE_AFTER = 12;       // frames
const SLOWER = 1.4;            // times the screen's own frame time: frames are being missed
const FASTER = 1.12;
const MAX_WAIT = 16;

export class MotionQuality {
  private level = 0;
  private samples: number[] = [];
  private smooth = 0;           // smooth rounds in a row at this level
  private wait = 2;             // rounds needed before trying a higher level (doubles when that failed)
  private raised = false;
  private refresh = 1000 / 60;  // the screen's own frame time

  get scale(): number { return MOTION_SCALES[this.level]; }

  /** Frame times while nothing was drawn: the screen's own rate (60 or 120 Hz, or 30 in Low Power Mode). */
  measureScreen(idleFrames: number[]): void {
    const usable = idleFrames.filter((dt) => dt > 4 && dt < 60);
    if (usable.length >= 5) this.refresh = median(usable);
  }

  /** One frame while moving. Returns true when the scale changed. */
  frame(dtMs: number): boolean {
    if (dtMs > 250) return false; // the app was away, not slow
    this.samples.push(dtMs);
    if (this.samples.length < DECIDE_AFTER) return false;
    const dt = median(this.samples);
    this.samples = [];
    if (dt > this.refresh * SLOWER && this.level < MOTION_SCALES.length - 1) {
      if (this.raised) this.wait = Math.min(this.wait * 2, MAX_WAIT);
      this.level++; this.smooth = 0; this.raised = false;
      return true;
    }
    this.smooth = dt < this.refresh * FASTER ? this.smooth + 1 : 0;
    if (this.level > 0 && this.smooth >= this.wait) {
      this.level--; this.smooth = 0; this.raised = true;
      return true;
    }
    return false;
  }

  /** The movement ended: a new one is judged on its own frames. */
  rest(): void { this.samples = []; }
}
