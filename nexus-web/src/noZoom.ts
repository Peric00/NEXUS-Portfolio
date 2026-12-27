// App feel: no page zoom on phones (pinch or double-tap). iOS Safari ignores
// user-scalable=no, so this complements the viewport tag and CSS touch-action.
// Single taps (rooms, buttons, the 3D Gaming Mode button) are never blocked.
export function installNoZoom(): () => void {
  const block = (e: Event) => e.preventDefault();
  const opts: AddEventListenerOptions = { passive: false };
  // Safari-only pinch events.
  const gestures = ["gesturestart", "gesturechange", "gestureend"];
  gestures.forEach((t) => document.addEventListener(t, block, opts));
  // Two-finger moves = pinch on other browsers.
  const onTouchMove = (e: TouchEvent) => { if (e.touches.length > 1) e.preventDefault(); };
  document.addEventListener("touchmove", onTouchMove, opts);
  // Double-click/double-tap zoom (desktop trackpads and older iOS).
  document.addEventListener("dblclick", block, opts);
  return () => {
    gestures.forEach((t) => document.removeEventListener(t, block));
    document.removeEventListener("touchmove", onTouchMove);
    document.removeEventListener("dblclick", block);
  };
}
