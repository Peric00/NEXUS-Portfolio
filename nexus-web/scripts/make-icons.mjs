// Renders scripts/icon.svg to the PNG app icons in public/ using headless Chrome.
// Usage: node scripts/make-icons.mjs   (needs Google Chrome; set CHROME_PATH if not in the default location)
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(here, "..", "public");
const svg = await readFile(path.join(here, "icon.svg"), "utf8");

// [file, pixel size, house scale] - maskable keeps the house inside the 80 % safe zone.
const ICONS = [
  ["apple-touch-icon.png", 180, 1],
  ["icon-192.png", 192, 1],
  ["icon-512.png", 512, 1],
  ["icon-maskable-512.png", 512, 0.72],
  ["favicon.png", 64, 1.12]
];

const chromePath = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const profile = await mkdtemp(path.join(tmpdir(), "nexus-icons-"));
const chrome = spawn(chromePath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "about:blank"],
  { stdio: ["ignore", "ignore", "pipe"] });
const ws = await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error("Chrome did not start")), 20000);
  chrome.stderr.on("data", (d) => { const m = d.toString().match(/DevTools listening on (ws:\/\/\S+)/); if (m) { clearTimeout(t); res(m[1]); } });
});
const http = ws.replace("ws://", "http://").replace(/\/devtools\/browser\/.*/, "");
const target = await (await fetch(`${http}/json/new?about:blank`, { method: "PUT" })).json();
const sock = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => sock.addEventListener("open", r));
let id = 0; const pending = new Map();
sock.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const cmd = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); sock.send(JSON.stringify({ id: i, method, params })); });

try {
  await cmd("Page.enable");
  for (const [file, size, scale] of ICONS) {
    const html = `<!doctype html><html><head><style>html,body{margin:0;background:#070a18}svg{display:block;width:512px;height:512px}
      #house{transform-box:view-box;transform-origin:256px 262px;transform:scale(${scale})}</style></head><body>${svg.replace(/transform="translate\(256 262\)[^"]*"/, "")}</body></html>`;
    await cmd("Emulation.setDeviceMetricsOverride", { width: 512, height: 512, deviceScaleFactor: size / 512, mobile: false });
    await cmd("Page.navigate", { url: "data:text/html;base64," + Buffer.from(html).toString("base64") });
    await new Promise((r) => setTimeout(r, 400));
    const shot = await cmd("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 512, height: 512, scale: 1 } });
    await writeFile(path.join(pub, file), Buffer.from(shot.result.data, "base64"));
    console.log(`wrote public/${file} (${size}x${size})`);
  }
} finally {
  sock.close(); chrome.kill();
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
