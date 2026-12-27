import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { NexusApi } from "./api/types";
import { Hologram } from "./Hologram";
import { GamepadIcon } from "./icons";
import type { DeviceControlView, House, HouseOptions, Insets } from "./scene/house";
import { loadHouse } from "./scene/load";
import { ROOMS, type DeviceId, type Floor, type RoomId } from "./scene/rooms";
import { DeviceController } from "./state/controller";
import { statusText } from "./state/devices";

interface Props { api: NexusApi; onUnauthorized: () => void; onLogout: () => void }

// Test mode only: ?hour=0-24 fakes the Swedish time of day.
function previewOptions(): HouseOptions {
  if (!__NEXUS_MOCK__) return {};
  const hour = new URLSearchParams(location.search).get("hour");
  return { hour: hour && !isNaN(Number(hour)) ? Number(hour) : undefined };
}

// Phones in portrait (narrow) and landscape (short) get the mobile layout.
const MOBILE_QUERY = "(max-width: 700px), (max-height: 500px)";
function useMobile(): boolean {
  const [mobile, setMobile] = useState(() => matchMedia(MOBILE_QUERY).matches);
  useEffect(() => {
    const mq = matchMedia(MOBILE_QUERY);
    const on = () => setMobile(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return mobile;
}

/** One device in the panels. An unknown state is marked as uncertain and tells the last known one. */
function StatusChip({ name, on, text, last }: { name: string; on: boolean | null; text: string; last: string | null }) {
  return (
    <div className={`chip ${on === null ? "unsure" : on ? "on" : "off"}`}>
      <i className="dot" aria-hidden="true" />
      <span className="chip-tx"><span className="chip-main"><b>{name}</b> {text}</span>{last && <small>{last}</small>}</span>
    </div>
  );
}

export function Home({ api, onUnauthorized, onLogout }: Props) {
  const sceneRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const houseRef = useRef<House | null>(null);
  const topRef = useRef<HTMLElement>(null);
  const sheetRef = useRef<HTMLElement>(null);
  const mobile = useMobile();
  const mobileRef = useRef(mobile);
  mobileRef.current = mobile;

  // Tell the 3D scene which part of the screen the panels cover (mobile framing).
  const measure = useCallback((instant = false) => {
    const house = houseRef.current;
    if (!house) return;
    if (!mobileRef.current) { house.setLayout(false, { top: 0, right: 0, bottom: 0, left: 0 }, instant); return; }
    // Measure against the 3D surface itself (in iOS Safari innerWidth/innerHeight can differ from it).
    const area = sceneRef.current?.getBoundingClientRect();
    const ox = area?.left ?? 0, oy = area?.top ?? 0;
    const W = area?.width || innerWidth, H = area?.height || innerHeight, gap = 8;
    // The 3D surface continues behind Safari's bottom bar: that strip is never free area.
    const insets: Insets = { top: 0, right: 0, bottom: Math.max(0, oy + H - innerHeight), left: 0 };
    const top = topRef.current?.getBoundingClientRect();
    if (top) {
      insets.top = top.bottom - oy + gap;
      // Toasts are placed just below the top bar on phones.
      document.documentElement.style.setProperty("--mtop-bottom", `${Math.round(top.bottom)}px`);
    }
    const sheet = sheetRef.current?.getBoundingClientRect();
    if (sheet) {
      if (sheet.left - ox > W / 2) insets.right = W - (sheet.left - ox) + gap; // landscape: docked right
      else insets.bottom = H - (sheet.top - oy) + gap;
    }
    house.setLayout(true, insets, instant);
  }, []);
  const [room, setRoom] = useState<RoomId | null>(null);
  const [floor, setFloor] = useState<Floor>("up");
  // Övervåning/Bottenvåning: switching floor goes to that floor's overview (same floor: back to its overview).
  const chooseFloor = (f: Floor) => { setQuickOpen(null); setRoom(null); setFloor(f); };
  const [quickOpen, setQuickOpen] = useState<boolean | null>(null); // null = automatic: compact inside a room
  const [webglFailed, setWebglFailed] = useState(false);
  const [toast, setToast] = useState<{ text: string; show: boolean }>({ text: "", show: false });
  const toastTimer = useRef<number>();

  // Device controller (polling + actions), recreated only if the API changes.
  const [controller] = useState(() => new DeviceController(api, {
    onMessage: (text) => showToast(text),
    onUnauthorized
  }));
  function showToast(text: string) {
    setToast({ text, show: true });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast((t) => ({ ...t, show: false })), 3000);
  }
  useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  useEffect(() => { controller.start(); return () => controller.dispose(); }, [controller]);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);
  // Read status at once when the app is opened again (timers sleep in the background) or gets its network back.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible") controller.resume(); };
    const onPageShow = (e: PageTransitionEvent) => { if (e.persisted) controller.resume(); };
    const onOnline = () => controller.resume();
    document.addEventListener("visibilitychange", onVisible);
    addEventListener("pageshow", onPageShow);
    addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      removeEventListener("pageshow", onPageShow);
      removeEventListener("online", onOnline);
    };
  }, [controller]);

  // Device actions shared by buttons and 3D clicks (assigned each render below).
  const actions = useRef<Record<DeviceId | "gaming", () => void>>({ ps5: () => {}, govee: () => {}, gaming: () => {} });

  // 3D scene. Built a little at a time once its code has been downloaded and the panels have been painted;
  // until then a drawing of the house is shown.
  const [houseReady, setHouseReady] = useState(false);
  useEffect(() => {
    if (!sceneRef.current || !labelsRef.current) return;
    const host = sceneRef.current, labels = labelsRef.current, stop = new AbortController();
    let house: House | null = null, frame = 0;
    const painted = new Promise<void>((resolve) => { frame = requestAnimationFrame(() => { setTimeout(resolve, 0); }); });
    Promise.all([loadHouse(), painted])
      .then(([{ createHouse }]) => {
        if (stop.signal.aborted) return null;
        return createHouse(host, labels, {
          onRoom: (id) => { setQuickOpen(null); setRoom(id); },
          onDevice: (id) => actions.current[id](),
          onGaming: () => actions.current.gaming(),
          onTv: () => showToast("Netflix på Samsung-TV:n kommer snart 🍿")
        }, previewOptions(), stop.signal);
      })
      .then((built) => {
        if (!built) return;
        if (stop.signal.aborted) { built.dispose(); return; }
        houseRef.current = house = built;
        setHouseReady(true); // render again so the effects below hand the current state to the scene
      }, (e) => {
        if (stop.signal.aborted) return;
        console.error("3D kunde inte startas", e);
        setWebglFailed(true);
      });
    return () => { stop.abort(); cancelAnimationFrame(frame); house?.dispose(); houseRef.current = null; setHouseReady(false); };
  }, []);

  // Re-measure when panels change size or the screen rotates (elements differ per layout).
  useEffect(() => {
    const ro = new ResizeObserver(() => measure());
    if (sheetRef.current) ro.observe(sheetRef.current);
    if (topRef.current) ro.observe(topRef.current);
    // The page is taller than Safari's visible area (see #scene); never leave it scrolled, e.g. after the login keyboard.
    const onResize = () => { scrollTo(0, 0); measure(); };
    scrollTo(0, 0);
    addEventListener("resize", onResize);
    return () => { ro.disconnect(); removeEventListener("resize", onResize); };
  }, [measure, mobile]);

  const d = controller.devices;
  const busy = controller.controlsBusy;
  const cooldown = d.cooldownSeconds;
  const ps5 = d.ps5, govee = d.govee, bothOn = d.bothOn;

  const offline = d.esp32Offline, offlineText = d.esp32OfflineText;
  // Only shown next to "Okänd". It never enables a button: commands need a current status.
  const ps5Last = d.lastKnownText("ps5"), goveeLast = d.lastKnownText("govee");

  // Same enable rules as the Blazor buttons, plus: nothing can be sent while the ESP32 is offline.
  const gmDisabled = busy || offline || !d.allKnown || (d.bothOn ? !d.standbyAvailable : d.shouldStartPs5 && cooldown > 0);
  // While a start is pending (accepted, not yet reported ON) the PS5 control waits instead of offering "start" again.
  const ps5Pending = controller.ps5StartPending;
  const ps5Disabled = busy || offline || ps5Pending || ps5 === null || (ps5 ? !d.standbyAvailable : cooldown > 0);
  const goveeDisabled = busy || offline;
  // What a running command is doing, for "Startar…" / "Släcker…" texts.
  const ps5Doing = controller.ps5Action === "rest" ? "Stänger av…"
    : controller.ps5Action === "start" || (ps5Pending && !controller.ps5Busy) ? "Startar…" : "Kontrollerar…";
  const intent = useRef<{ govee: "on" | "off" | "refresh" }>({ govee: "on" });
  actions.current = {
    ps5: () => {
      if (ps5Disabled) return;
      void controller.runPs5Action(ps5 ? "rest" : "start"); // what this render's button says
    },
    govee: () => {
      if (goveeDisabled) return;
      intent.current.govee = govee === null ? "refresh" : govee ? "off" : "on";
      void controller.toggleGovee();
    },
    // Same action and enable rules as the Gaming Mode button in the panel.
    gaming: () => { if (!gmDisabled) void controller.activateGamingMode(bothOn ? "deactivate" : "activate"); }
  };

  // 3D device buttons in "Mitt rum" (texts only; the rules above decide what is allowed).
  const ps5Control: DeviceControlView = controller.ps5Busy || ps5Pending
    ? { title: `PS5 · ${statusText(ps5)}`, hint: ps5Doing, tone: ps5 ? "on" : "off", busy: true, disabled: true }
    : offline ? { title: `PS5 · ${statusText(ps5)}`, hint: ps5Last ?? offlineText, tone: "unknown", busy: false, disabled: true }
    : ps5 === null ? { title: "PS5 · Okänd", hint: ps5Last ?? "Väntar på status", tone: "unknown", busy: false, disabled: true }
    : ps5 ? { title: "PS5 · På", hint: d.standbyAvailable ? "Tryck för att stänga av" : "Kan inte stängas av nu", tone: "on", busy: false, disabled: ps5Disabled }
    : { title: "PS5 · Av", hint: cooldown > 0 ? `Kan startas om ${cooldown} s` : "Tryck för att starta", tone: "off", busy: false, disabled: ps5Disabled };
  const goveeControl: DeviceControlView = controller.goveeBusy
    ? { title: `LED · ${statusText(govee)}`, hint: intent.current.govee === "refresh" ? "Läser status…" : intent.current.govee === "off" ? "Släcker…" : "Tänder…", tone: govee ? "on" : govee === null ? "unknown" : "off", busy: true, disabled: true }
    : offline ? { title: `LED · ${statusText(govee)}`, hint: goveeLast ?? offlineText, tone: "unknown", busy: false, disabled: true }
    : govee === null ? { title: "LED · Okänd", hint: goveeLast ?? "Tryck för att uppdatera", tone: "unknown", busy: false, disabled: goveeDisabled }
    : govee ? { title: "LED · På", hint: "Tryck för att släcka", tone: "on", busy: false, disabled: goveeDisabled }
    : { title: "LED · Av", hint: "Tryck för att tända", tone: "off", busy: false, disabled: goveeDisabled };

  // Measure first so a room flight targets the new panel size.
  useLayoutEffect(() => { measure(); houseRef.current?.setFloor(floor); houseRef.current?.setRoom(room); });
  useEffect(() => {
    houseRef.current?.setDevices({ ps5, govee, goveeColor: d.goveeColor, controls: { ps5: ps5Control, govee: goveeControl } });
  });

  const goOverview = () => { setQuickOpen(null); setRoom(null); };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setQuickOpen(null); setRoom(null); } };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  const gmLabel3d = controller.gamingBusy ? "Gaming Mode: skickar…" : offline ? `Gaming Mode: ${offlineText}` : !d.allKnown ? "Gaming Mode: status okänd"
    : d.bothOn ? "Stäng av Gaming Mode" : "Aktivera Gaming Mode";
  useEffect(() => {
    houseRef.current?.setGaming({ active: d.bothOn, disabled: gmDisabled, busy: controller.gamingBusy, label: gmLabel3d });
  });

  const compact = quickOpen === null ? !!room : !quickOpen;
  const gmTitle = controller.gamingBusy ? "Skickar…" : offline ? offlineText : !d.allKnown ? "Status okänd" : d.bothOn ? "Stäng av Gaming Mode" : "Aktivera Gaming Mode";
  const gmSub = d.bothOn ? "PS5 och lamporna är på"
    : d.shouldStartPs5 && cooldown > 0 ? `PS5 kan startas om ${cooldown} s` : "PS5 + lamporna";
  const chips = (
    <div className="chips">
      <StatusChip name="PS5" on={ps5} text={controller.ps5Busy || ps5Pending ? ps5Doing : statusText(ps5)} last={ps5Last} />
      <StatusChip name="LED" on={govee} text={controller.goveeBusy ? "Skickar…" : statusText(govee)} last={goveeLast} />
    </div>
  );
  // Small status line for "Mitt rum" (the controls themselves are in 3D).
  const lower = (v: boolean | null) => statusText(v).toLowerCase();
  const mittStatus = offline && !busy ? offlineText : `PS5 ${controller.ps5Busy || ps5Pending ? ps5Doing.toLowerCase() : lower(ps5)} · LED ${controller.goveeBusy ? "skickar…" : lower(govee)}`
    + (controller.gamingBusy ? " · Gaming Mode skickar…" : d.bothOn ? " · Gaming Mode på" : "");
  const inMitt = room === "mitt";

  return (
    <>
      <div id="scene" ref={sceneRef} />
      {!webglFailed && <Hologram portrait={mobile && innerHeight > innerWidth} done={houseReady} />}
      <div id="labels" ref={labelsRef} />
      {webglFailed && <div className="err"><p>3D kunde inte laddas i den här webbläsaren.</p></div>}

      {!mobile && (<>
        <div className="top">
          <div className="brand glass">
            <h1>NEXUS</h1>
            {__NEXUS_MOCK__ && api.mock && <span className="pill">Testläge – låtsasdata</span>}
            <button className="out" onClick={onLogout}>Logga ut</button>
          </div>
          <div className="floors glass" role="group" aria-label="Våning">
            <button aria-pressed={floor === "up"} onClick={() => chooseFloor("up")}>Övervåning</button>
            <button aria-pressed={floor === "down"} onClick={() => chooseFloor("down")}>Bottenvåning</button>
          </div>
        </div>

        {!inMitt && <aside className={`quick glass${compact ? " compact" : ""}`} aria-label="Snabbåtkomst">
          <div className="qh">
            <h2>Snabbåtkomst</h2>
            <button className="qt" aria-label="Visa eller dölj detaljer" onClick={() => setQuickOpen(compact)}>{compact ? "▾" : "▴"}</button>
          </div>
          <button className={`gm${d.bothOn ? " active" : ""}`} disabled={gmDisabled} onClick={actions.current.gaming}>
            <span className="gm-tx"><strong>{gmTitle}</strong><small>{gmSub}</small></span><span className="gm-ic"><GamepadIcon /></span>
          </button>
          {!compact && chips}
          <div className="row dim"><span>🍿 Netflix på TV:n</span><span>Kommer snart</span></div>
        </aside>}

        <section className={`room glass${room ? " show" : ""}${inMitt ? " slim" : ""}`} aria-live="polite">
          <header>
            <div className="rt">
              <h2>{room ? ROOMS[room].name : "Rum"}</h2>
              {inMitt && <small className="rstat">{mittStatus}</small>}
            </div>
            <button className="back" onClick={goOverview}>← Hela våningen</button>
          </header>
          {room && !inMitt && <p className="empty">{room === "vardagsrum" ? "Samsung TV · Netflix – kommer snart 🍿" : "Inga styrbara enheter här än – bara för syns skull 😎"}</p>}
        </section>

        {!room && <div className="hint">Tryck på ett rum för att flyga dit</div>}
      </>)}

      {mobile && (<>
        <header className="mtop glass" ref={topRef}>
          <h1>NEXUS</h1>
          {__NEXUS_MOCK__ && api.mock && <span className="pill">Test</span>}
          <div className="mfloors" role="group" aria-label="Våning">
            <button aria-pressed={floor === "up"} onClick={() => chooseFloor("up")}>Övervåning</button>
            <button aria-pressed={floor === "down"} onClick={() => chooseFloor("down")}>Bottenvåning</button>
          </div>
          <button className="out" onClick={onLogout}>Logga ut</button>
        </header>

        <section className={`sheet glass${inMitt ? " slim" : ""}`} ref={sheetRef} aria-live="polite" aria-label={room ? ROOMS[room].name : "Snabbåtkomst"}>
          {room
            ? <div className="sh-head">
                <div className="rt"><h2>{ROOMS[room].name}</h2>{inMitt && <small className="rstat">{mittStatus}</small>}</div>
                <button className="back" onClick={goOverview}>← Hela våningen</button>
              </div>
            : null}
          {room && !inMitt && <p className="empty">{room === "vardagsrum" ? "Samsung TV · Netflix – kommer snart 🍿" : "Inga styrbara enheter här än – bara för syns skull 😎"}</p>}
          {!inMitt && <>
            <button className={`gm gm-c${d.bothOn ? " active" : ""}`} disabled={gmDisabled} onClick={actions.current.gaming}>
              <span className="gm-tx"><strong>{gmTitle}</strong><small>{gmSub}</small></span><span className="gm-ic"><GamepadIcon /></span>
            </button>
            {!room && chips}
          </>}
        </section>
        {!room && <p className="sh-hint">Tryck på ett rum för att flyga dit</p>}
      </>)}
      <div className={`toast glass${toast.show ? " show" : ""}`} role="status">{toast.text}</div>
    </>
  );
}
