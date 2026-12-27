import type { AppHandle } from "@tarve/core";
import { config, onConfigSaved } from "../config";
import { cursorPos, monitorOf, mouseButtonDown, windowRect, type Rect } from "../native/win32";
import { DockWindow, shellSurfaceInFront } from "../native/dock-window";
import { EdgeSensor } from "../native/edge-sensor";
import { onShellEvent, watchCapturedMoves, watchPointerLeave, watchPointerMoves, type ShellEvent } from "../native/shell-events";
import { dockAway, dockCovered, onDockCoveredChange } from "../services/poller";
import { dockEdge, onTaskbarPrefsChange } from "../services/taskbar-prefs";
import { dockUi } from "./state";
import { onSurfaceChange } from "./surfaces";

/** Physical px from the screen edge that count as touching it. */
const EDGE_PX = 2;

const delayOf = (ms: unknown) => Math.max(0, Number(ms) || 0);

let cloakTimer: ReturnType<typeof setTimeout> | undefined;
let cloaked = false;

function hide() {
  dockUi.autoHidden = true;
  clearTimeout(cloakTimer);
  // Once the animation has run the window is cloaked: not drawn and the pointer goes through it.
  const ms = config.autoHideAnimation === "none" ? 0 : delayOf(config.autoHideDuration);
  if (ms === 0) {
    cloaked = true;
    for (const d of DockWindow.all()) d.setAutoHidden(true);
    return;
  }
  cloaked = false;
  cloakTimer = setTimeout(() => {
    if (!dockUi.autoHidden) return;
    cloaked = true;
    for (const d of DockWindow.all()) d.setAutoHidden(true);
  }, ms);
}

function show() {
  clearTimeout(cloakTimer);
  cloaked = false;
  for (const d of DockWindow.all()) d.setAutoHidden(false);
  dockUi.autoHidden = false;
}

let app: AppHandle;
let dockOf: () => DockWindow | undefined = () => undefined;
let busy: () => boolean = () => false;
let enabled = false;
/** What auto-hide listens to while it is on. */
let offs: (() => void)[] = [];
/** One edge sensor per live dock window (keyed by barId). */
const sensors = new Map<string, EdgeSensor>();
let hideTimer: ReturnType<typeof setTimeout> | undefined;
/** The hide delay ran out: the next check hides the dock unless something keeps it. */
let hideDue = false;
let revealTimer: ReturnType<typeof setTimeout> | undefined;
let revealSensorHwnd = 0;
let stopRevealWatch: (() => void) | undefined;
let following: (() => void) | null = null;
let stopFollowing: (() => void) | undefined;
/** The dock's window while its pointerLeft is awaited, 0 otherwise. */
let leaveOwner = 0;
let stopLeaveWatch: (() => void) | undefined;
let stopDragWatch: (() => void) | undefined;
/** A press that began on the dock is held (a drag). */
let held = false;

/** Its own menus and the widgets window keep the dock out, and so do Start, Search or a taskbar flyout in front. */
function blocked() {
  return dockUi.editing || busy() || shellSurfaceInFront(false);
}

function isHeld() {
  // A window that comes to the front mid-press ends the dock's mouse capture, and the release then
  // never reaches it: the button itself tells.
  if (held && !mouseButtonDown()) held = false;
  return held;
}

/**
 * Where the pointer is: on the dock's window, in the gap between it and the screen edge it sits on
 * (under a floating dock: that still counts as on the dock), or off the dock.
 */
function zoneOf(dock: DockWindow): "window" | "gap" | "off" {
  const p = cursorPos();
  const r = windowRect(dock.hwnd);
  const inX = p.x >= r.left && p.x < r.right;
  const inY = p.y >= r.top && p.y < r.bottom;
  if (inX && inY) return "window";
  const m = monitorOf(dock.hwnd).monitor;
  const edge = dockEdge();
  const gap =
    edge === "bottom" ? inX && p.y >= r.bottom && p.y <= m.bottom
    : edge === "top" ? inX && p.y < r.top && p.y >= m.top - 1
    : edge === "left" ? inY && p.x < r.left && p.x >= m.left - 1
    : inY && p.x >= r.right && p.x <= m.right;
  return gap ? "gap" : "off";
}

/** The last EDGE_PX physical px of `dock`'s monitor on the edge it sits on, along that whole edge. */
function edgeStripFor(dock: DockWindow): Rect {
  const m = monitorOf(dock.hwnd).monitor;
  const edge = dockEdge();
  if (edge === "top") return { ...m, bottom: m.top + EDGE_PX };
  if (edge === "left") return { ...m, right: m.left + EDGE_PX };
  if (edge === "right") return { ...m, left: m.right - EDGE_PX };
  return { ...m, top: m.bottom - EDGE_PX };
}

function hideSensors() {
  for (const s of sensors.values()) s.hide();
}

function disposeSensors() {
  for (const s of sensors.values()) s.dispose();
  sensors.clear();
  revealSensorHwnd = 0;
}

function ensureSensorsForHide(): boolean {
  const live = DockWindow.all();
  const away = dockAway();
  const targets = away ? [] : live.filter((d) => !d.hiddenForFullscreen);
  if (!targets.length) return true;
  let shownCount = 0;
  for (const d of targets) {
    try {
      let s = sensors.get(d.barId);
      if (!s) {
        let created!: EdgeSensor;
        created = new EdgeSensor(() => touched(created.hwnd));
        s = created;
        sensors.set(d.barId, s);
      }
      if (s.show(edgeStripFor(d))) shownCount++;
    } catch (error) {
      console.error("[auto-hide] failed to create edge sensor", d.barId, error);
    }
  }
  if (shownCount < targets.length) {
    hideSensors();
    return false;
  }
  return true;
}

function syncSensors() {
  const live = DockWindow.all();
  const liveIds = new Set(live.map((d) => d.barId));
  for (const [barId, s] of [...sensors.entries()]) {
    if (liveIds.has(barId)) continue;
    if (revealSensorHwnd === s.hwnd) cancelReveal();
    s.dispose();
    sensors.delete(barId);
  }
  const away = dockAway();
  let shownCount = 0;
  let neededCount = 0;
  for (const d of live) {
    if (away || d.hiddenForFullscreen) {
      const existing = sensors.get(d.barId);
      if (existing) {
        if (revealSensorHwnd === existing.hwnd) cancelReveal();
        existing.hide();
      }
      continue;
    }
    neededCount++;
    try {
      let s = sensors.get(d.barId);
      if (!s) {
        let created!: EdgeSensor;
        created = new EdgeSensor(() => touched(created.hwnd));
        s = created;
        sensors.set(d.barId, s);
      }
      if (s.show(edgeStripFor(d))) shownCount++;
    } catch (error) {
      console.error("[auto-hide] failed to show edge sensor", d.barId, error);
    }
  }
  watchDrags(shownCount > 0);
  if (shownCount === 0) cancelReveal();
  // Never leave bars auto-hidden if any uncovered monitor failed to activate its edge sensor.
  if (dockUi.autoHidden && neededCount > 0 && shownCount < neededCount) {
    show();
    cancelReveal();
    watchDrags(false);
    hideSensors();
  }
}

function cancelHide() {
  clearTimeout(hideTimer);
  hideTimer = undefined;
  hideDue = false;
}

function cancelReveal() {
  clearTimeout(revealTimer);
  revealTimer = undefined;
  revealSensorHwnd = 0;
  stopRevealWatch?.();
  stopRevealWatch = undefined;
}

/** Runs `listener` at every pointer move (null: none), only while nothing else would tell. */
function follow(listener: (() => void) | null) {
  if (listener === following) return;
  stopFollowing?.();
  following = listener;
  stopFollowing = listener ? watchPointerMoves(listener) : undefined;
}

/** Awaits the pointer leaving `owner` (0: nothing), which the hover-out misses on a fast exit. */
function watchLeave(owner: number) {
  if (owner === leaveOwner) return;
  stopLeaveWatch?.();
  leaveOwner = owner;
  stopLeaveWatch = owner ? watchPointerLeave(owner) : undefined;
}

/** Another window holding the capture (an OLE file drag) gets the moves the strip would have got. */
function watchDrags(on: boolean) {
  if (on === !!stopDragWatch) return;
  if (on) stopDragWatch = watchCapturedMoves(dragged);
  else {
    stopDragWatch?.();
    stopDragWatch = undefined;
  }
}

function dragged() {
  const p = cursorPos();
  for (const s of sensors.values()) {
    if (s.contains(p)) {
      touched(s.hwnd);
      return;
    }
  }
}

/** A move made while a press of the dock's is held off it: a release it never got (lost capture) shows here. */
function released() {
  if (!mouseButtonDown()) evaluate();
}

/** Decides from the current state, on each event that can change it. */
function evaluate() {
  const dock = dockOf();
  if (!enabled || !dock) return;
  if (blocked()) {
    cancelHide();
    cancelReveal();
    follow(null);
    watchLeave(0);
    watchDrags(false);
    if (dockUi.autoHidden) show();
    hideSensors();
    return;
  }
  if (dockUi.autoHidden) {
    cancelHide();
    follow(null);
    watchLeave(0);
    // Over a full-screen app each bar's own edge sensor stays hidden; other monitors remain reachable.
    syncSensors();
    return;
  }
  cancelReveal();
  watchDrags(false);
  hideSensors();
  // Cloaked over a full-screen app (or session locked/display off), the dock has no pointer on it.
  const live = DockWindow.all();
  let activeDock = dock;
  let zone: "window" | "gap" | "off" = "off";
  if (!dockAway()) {
    for (const d of live) {
      if (d.hiddenForFullscreen) continue;
      const z = zoneOf(d);
      if (z === "window") {
        zone = "window";
        activeDock = d;
        break;
      }
      if (z === "gap") {
        zone = "gap";
        activeDock = d;
      }
    }
  }
  const holding = isHeld();
  watchLeave(zone === "window" ? activeDock.hwnd : 0);
  // No window of the dock's is in the gap to tell where the pointer goes.
  follow(zone === "gap" ? evaluate : zone === "off" && holding ? released : null);
  if (zone !== "off" || holding) return cancelHide();
  if (hideDue) {
    hideDue = false;
    if (!ensureSensorsForHide()) return;
    hide();
    return evaluate();
  }
  hideTimer ??= setTimeout(() => {
    hideTimer = undefined;
    hideDue = true;
    evaluate();
  }, delayOf(config.autoHideHideDelay));
}

/** The pointer moved onto the strip at a screen edge. */
function touched(sensorHwnd: number) {
  if (!enabled || !dockUi.autoHidden || revealTimer) return;
  const ms = delayOf(config.autoHideShowDelay);
  if (!ms) return reveal();
  revealSensorHwnd = sensorHwnd;
  revealTimer = setTimeout(() => {
    revealTimer = undefined;
    revealSensorHwnd = 0;
    stopRevealWatch?.();
    stopRevealWatch = undefined;
    reveal();
  }, ms);
  // Leaving the strip before the delay ran out calls the reveal off.
  stopRevealWatch = watchPointerLeave(sensorHwnd);
}

function reveal() {
  const dock = dockOf();
  if (!enabled || !dock || !dockUi.autoHidden || dockCovered()) return;
  show();
  evaluate();
}

function onShell(event: ShellEvent) {
  if (event.type === "foreground") return evaluate();
  if (event.type !== "pointerLeft") return;
  // This report ends the watch.
  if (event.owner === leaveOwner) {
    stopLeaveWatch = undefined;
    leaveOwner = 0;
    evaluate();
  } else if (revealSensorHwnd && event.owner === revealSensorHwnd) {
    stopRevealWatch = undefined;
    cancelReveal();
  }
}

function enable() {
  enabled = true;
  offs = [
    onShellEvent(onShell),
    onSurfaceChange(evaluate),
    onDockCoveredChange(evaluate),
    DockWindow.onFullscreenChange(evaluate),
    onTaskbarPrefsChange(evaluate),
    app.onScreensChange(() => evaluate()),
    // pointerEvents (main.tsx): the dock's presses and releases.
    app.onEvent((event) => {
      if (event.type !== "pointer" || event.phase === "wheel") return;
      held = event.phase === "down" && !dockUi.autoHidden;
      evaluate();
    }),
  ];
  evaluate();
}

function disable() {
  enabled = false;
  for (const off of offs.splice(0)) off();
  cancelHide();
  cancelReveal();
  follow(null);
  watchLeave(0);
  watchDrags(false);
  held = false;
  cloaked = false;
  disposeSensors();
  const dock = dockOf();
  if (dock && dockUi.autoHidden) show();
}

function sync() {
  if (config.autoHide === enabled) return evaluate();
  if (config.autoHide) enable();
  else disable();
}

/**
 * Auto-hide driven by the dock itself, not Windows' auto-hide AppBar slot (Explorer's hidden taskbar
 * holds the bottom edge's only one, docs/taskbar-gaps.md §6), and like the taskbar on events only.
 * Hidden, the dock leaves an invisible strip at the screen edge it sits on (EdgeSensor) and comes
 * back when the pointer moves onto it, during a drag held by another window too. Shown, it leaves
 * once the pointer has been off it (its window stretched to that edge) for the hide delay: told by
 * the hover on its window and the pointer leaving it (watchPointerLeave), by the pointer hook while
 * the pointer is in the gap under it, and checked again when the delay runs out. It stays while a
 * press that began on it is held (a drag), and stays or comes back while a menu, preview or
 * flyout of the dock or the widgets window is open, and while Start, Search or a taskbar flyout is
 * in front, as the taskbar does. Turned off, nothing is hooked or timed.
 */
export function startAutoHide(handle: AppHandle, dock: () => DockWindow | undefined, isBusy: () => boolean) {
  app = handle;
  dockOf = dock;
  busy = isBusy;
  onConfigSaved(sync);
  sync();
}

/** Registers a secondary bar window so drags starting on it keep auto-hide revealed. */
export function registerAutoHideHandle(handle: AppHandle): () => void {
  return handle.onEvent((event) => {
    if (event.type !== "pointer" || event.phase === "wheel") return;
    held = event.phase === "down" && !dockUi.autoHidden;
    evaluate();
  });
}

/** Syncs auto-hide cloak state onto a newly attached dock and updates edge sensors across live bars. */
export function syncAutoHideForDock(dock?: DockWindow) {
  if (dock) dock.setAutoHidden(enabled && dockUi.autoHidden && cloaked);
  if (enabled) evaluate();
}

/** Hover on the dock's root (Dock.tsx, only while auto-hide is on): the pointer came onto its window or left it. */
export function dockHovered() {
  evaluate();
}
