import { realApi } from "./client";
import type { NexusApi } from "./types";

export async function createApi(): Promise<NexusApi> {
  // __NEXUS_MOCK__ is the literal `false` in production builds, so this
  // branch and the mock module are removed from the bundle.
  if (__NEXUS_MOCK__) {
    const { createMockApi } = await import("./mock");
    return createMockApi();
  }
  return realApi;
}
