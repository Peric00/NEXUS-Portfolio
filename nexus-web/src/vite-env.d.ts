/// <reference types="vite/client" />

/** True only on the dev server started with `vite --mode mock`. Always false in builds. */
declare const __NEXUS_MOCK__: boolean;
