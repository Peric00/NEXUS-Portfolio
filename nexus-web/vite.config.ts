/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Served by the existing Worker at / (the old Blazor app is no longer published).
// API calls use absolute /api/... paths on the same origin, so the session
// cookie (Path=/) and the Worker's Origin check work unchanged.
export default defineConfig(({ command, mode }) => ({
  base: "/",
  plugins: [react()],
  // Fake devices exist only on the dev server started with `--mode mock`.
  // A production build always compiles this to `false`, and the mock module is dropped.
  define: { __NEXUS_MOCK__: JSON.stringify(command === "serve" && mode === "mock") },
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    port: 5173,
    strictPort: true,
    // Real-API dev only (`npm run dev`): forward to a local `wrangler dev`.
    // The Worker requires Origin to equal its own origin on POST requests.
    proxy: mode === "mock" ? undefined : {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (req) => {
            if (req.getHeader("origin")) req.setHeader("origin", "http://127.0.0.1:8787");
          });
        }
      }
    }
  },
  test: { environment: "node" }
}));
