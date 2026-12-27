// Builds the static site the Worker serves as assets (wrangler.jsonc: assets.directory = ../dist/site):
//   dist/site/  <- nexus-web build (the 3D app at /), incl. _redirects (/3d -> /), _headers and
//                  service-worker.js, which retires the old Blazor app's service worker.
// The old Blazor app (Nexus.App) is no longer published; its code stays in the repo.
// Usage (from repo root or nexus-web): npm --prefix nexus-web run build:site
// Builds only. Never deploys.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const webDir = path.join(root, "nexus-web");
const webOut = path.join(webDir, "dist");
const site = path.join(root, "dist", "site");

function run(cmd, args, cwd) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  // One command string (paths quoted) so Windows can resolve npm through the shell.
  const line = [cmd, ...args].map((a) => /[\s"]/.test(a) ? `"${a}"` : a).join(" ");
  const r = spawnSync(line, { cwd, stdio: "inherit", shell: true });
  if (r.status !== 0) { console.error(`Failed: ${cmd} ${args.join(" ")}`); process.exit(r.status ?? 1); }
}

run("npm", ["run", "build"], webDir);

for (const f of ["index.html", "manifest.webmanifest", "service-worker.js", "_redirects", "_headers", "apple-touch-icon.png"]) {
  if (!existsSync(path.join(webOut, f))) { console.error(`Missing in nexus-web build: ${f}`); process.exit(1); }
}

rmSync(site, { recursive: true, force: true });
mkdirSync(site, { recursive: true });
cpSync(webOut, site, { recursive: true });

const count = (d) => readdirSync(d).reduce((n, f) => n + (statSync(path.join(d, f)).isDirectory() ? count(path.join(d, f)) : 1), 0);
console.log(`Site ready: ${site} (${count(site)} files)`);
