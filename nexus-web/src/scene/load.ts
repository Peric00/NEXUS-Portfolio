// The 3D code (three.js and the house) is a separate file, loaded only once a session is known.
// Started as early as possible and shared, so the download runs while the panels are being drawn.
import type * as HouseModule from "./house";

let loading: Promise<typeof HouseModule> | null = null;

export function loadHouse(): Promise<typeof HouseModule> {
  loading ??= import("./house").catch((e) => { loading = null; throw e; }); // a failed download can be tried again
  return loading;
}
