import type { AppHandle, ScreenInfo } from "@tarve/core";
import { dlopen, type Pointer } from "./ffi";
import {
  monitorOf,
  ABS_ALWAYSONTOP,
  ABS_AUTOHIDE,
  cursorPos,
  explorerTray,
  explorerSecondaryTrays,
  fullscreenWindowOnMonitor,
  hasNormalWindowAboveOnMonitor,
  isOwnTaskbarWindow,
  isWindowStillFullscreen,
  isWindowVisible,
  setTaskbarState,
  showWindow,
  showWindowAsync,
  showWindowOffThread,
  foregroundWindow,
  exePathOf,
  windowClass,
  windowPid,
  SW_HIDE,
  SW_SHOWNA,
  windowRect,
  type HWND,
} from "./win32";
import { join } from "node:path";
import { existsSync, renameSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { configDir } from "../config";
import restoreScript from "../../scripts/restore-taskbar.ps1" with { type: "text" };
import { output } from "../runtime/proc";
import { exitApp, onExit } from "../services/exit";
import { onShellEvent, type ShellEvent } from "./shell-events";
import { setDockCovered, setPrimaryDockCovered } from "../services/poller";
import type { TaskbarEdge } from "../services/taskbar-prefs";
import { setWindowPeek } from "@tarve/core";

const dwmapi = dlopen("dwmapi.dll", {
  DwmSetWindowAttribute: { args: ["ptr", "u32", "ptr", "u32"], returns: "i32" },
});

/**
 * Hides the window through DWM (DWMWA_CLOAK) or shows it again: it is not drawn and takes no
 * pointer input, but stays where it is in the z-order and keeps its AppBar.
 */
export function cloak(hwnd: HWND, on: boolean) {
  const DWMWA_CLOAK = 13;
  dwmapi.symbols.DwmSetWindowAttribute(hwnd, DWMWA_CLOAK, new Uint8Array(new Uint32Array([on ? 1 : 0]).buffer), 4);
}

/** Processes that draw the shell's own surfaces: Start, Search and the taskbar's flyouts. */
const SHELL_HOSTS = /\\(StartMenuExperienceHost|SearchHost|SearchApp|ShellExperienceHost|ShellHost)\.exe$/i;
/** Explorer's taskbar windows: in front while the keyboard is on the taskbar. */
const EXPLORER_TASKBAR = new Set(["Shell_TrayWnd", "Shell_SecondaryTrayWnd"]);
/** Explorer's Task View / Alt+Tab windows. */
const EXPLORER_SWITCHER = new Set(["XamlExplorerHostIslandWindow", "MultitaskingViewFrame"]);
const shellHosts = new Map<number, boolean>();

/** Whether the window in front is part of the shell (Start, Search, a flyout, the taskbar; Task View with `switcher`). */
export function shellSurfaceInFront(switcher = true, dockHwnd?: HWND | null) {
  const fg = foregroundWindow();
  if (!fg) return false;
  if (dockHwnd) {
    const dm = monitorOf(dockHwnd).monitor;
    const fm = monitorOf(fg).monitor;
    if (dm.left !== fm.left || dm.top !== fm.top) return false;
  }
  const cls = windowClass(fg);
  if (EXPLORER_TASKBAR.has(cls) || (switcher && EXPLORER_SWITCHER.has(cls))) return true;
  const pid = windowPid(fg);
  let host = shellHosts.get(pid);
  if (host === undefined) {
    host = SHELL_HOSTS.test(exePathOf(pid));
    if (shellHosts.size > 64) shellHosts.clear();
    shellHosts.set(pid, host);
  }
  return host;
}

/** Stays visible while a window is peeked from the preview, like the real taskbar. */
function excludeFromPeek(hwnd: HWND) {
    setWindowPeek(hwnd, { excluded: true });
}

export interface DockWindowOptions {
  mode: "floating" | "full";
  /** Windows' own taskbar alignment; a floating dock follows it to the left edge. */
  align: "center" | "left";
  /** Docks the window as an AppBar: it then spans the reserved strip and the view lays itself out in it. */
  reserveSpace: boolean;
  hideNativeTaskbar: boolean;
  /** Hide Explorer's secondary taskbars (Shell_SecondaryTrayWnd) while the primary dock hides the taskbar. */
  hideSecondaryTaskbars?: boolean;
  bottomMargin: number;
  /** Logical px the window reaches up over the app above the strip, hiding its bottom frame line. */
  stripOverlap: number;
  /** Bar height in logical px (config.barHeight): the reserved strip follows it. */
  barHeight: number;
  /** The screen edge Windows' taskbar is set to (Settings > Taskbar > Taskbar location). */
  edge: TaskbarEdge;
  /** True for the primary display dock (default). */
  isPrimary?: boolean;
  /** Identifier for this bar ("primary" or "secondary:x,y"). */
  barId?: string;
  /** Tarve window id ("main" or "dock-secondary:x,y"). */
  windowId?: string;
  /** Physical origin of the target display for a secondary dock. */
  targetScreen?: { x: number; y: number };
  /** Called once a secondary dock completes its first placement on its target monitor. */
  onPlaced?: () => void;
}

/** Explorer's taskbar while the dock hides it, and the state to give back (null until the snapshot is read). */
interface HiddenTaskbar {
  hwnd: HWND;
  state: number | null;
  /** True only after snapshot persistence and watchdog launch succeed. */
  ready: boolean;
  /** Given back by #restoreTaskbarNow: the calls still queued for it do nothing. */
  restored: boolean;
}

/** The taskbar state before the dock first hid it, kept until it is given back (the watchdog reads it too). */
const SNAPSHOT = join(configDir, "taskbar-state.json");
/** PID-scoped live dock handles + secondary-restore flag, updated atomically for the watchdog. */
const HWNDS_FILE = join(configDir, `dock-hwnds-${process.pid}.txt`);

function readSnapshot(): number {
  const state = Number(readFileSync(SNAPSHOT, "utf8"));
  if (!Number.isInteger(state) || state < 0 || state > 3) throw new Error("Invalid taskbar state snapshot");
  return state;
}

/** ABS_* bits, as the snapshot and the watchdog keep the state, the way app.setTaskbarState takes them. */
const stateOf = (bits: number) => ({ autoHide: !!(bits & ABS_AUTOHIDE), alwaysOnTop: !!(bits & ABS_ALWAYSONTOP) });

/** A popup's room: the work area of the dock's screen, physical px. */
interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Owns the native side of the dock window: reserves the strip as an AppBar (app.appBar; the window
 * then covers it), or sizes a free dock to its content at the bottom of its monitor, and optionally
 * hides the Windows taskbar.
 */
export class DockWindow {
  #app: AppHandle;
  #hwnd: HWND;
  #options: DockWindowOptions;
  #isPrimary: boolean;
  #barId: string;
  #windowId: string;
  #size = { width: 0, height: 0 };
  /** Logical thickness of the current AppBar, or -1 while not docked. */
  #reserved = -1;
  /** Logical overlap the current AppBar was docked with. */
  #overlap = 0;
  #scale = 1;
  #layoutRun = 0;
  /** The window covers the hidden taskbar's own strip (off the bottom edge, see #hiddenState). */
  #covering = false;
  #taskbar: HiddenTaskbar | null = null;
  /** Hidden taskbars whose restore has not ended: what an exit gives back at once (#restoreTaskbarNow). */
  #unrestored = new Set<HiddenTaskbar>();
  /**
   * Calls that wait on Explorer (app.taskbarState/setTaskbarState, ShowWindow on its taskbar) run
   * on native threads instead of holding this thread 90-500 ms each. Queued here, they reach
   * Explorer one after another in the order the dock asks for them, as when they blocked.
   */
  #explorer: Promise<void> = Promise.resolve();
  /** Operations in #explorer not ended yet. */
  #queued = 0;
  #rehideQueued: { taskbar: HiddenTaskbar; force: boolean } | null = null;
  #hiddenForFullscreen = false;
  #fullscreenHwnd: HWND | null = null;
  #placed: boolean;
  #onPlaced?: () => void;
  #hiddenSecondaries = new Set<string>();
  #restoredSecondaries = new Set<string>();
  #offShell: () => void;
  #offScreens: () => void;
  #offAppBar: () => void;
  #offExit: () => void;
  #lostChecks = 0;
  #verifyTimer: ReturnType<typeof setTimeout> | undefined;
  #verifyGen = 0;
  #placeVerifyTimer: ReturnType<typeof setTimeout> | undefined;
  #placeAttempts = 0;
  #redock: ReturnType<typeof setTimeout> | undefined;
  #watchdog = false;
  #disposed = false;

  private constructor(app: AppHandle, hwnd: HWND, options: DockWindowOptions) {
    this.#app = app;
    this.#hwnd = hwnd;
    this.#options = options;
    this.#isPrimary = options.isPrimary !== false;
    this.#placed = this.#isPrimary;
    this.#onPlaced = options.onPlaced;
    this.#barId = options.barId ?? (this.#isPrimary ? "primary" : "secondary");
    this.#windowId = options.windowId ?? (this.#isPrimary ? "main" : `dock-${this.#barId}`);
    excludeFromPeek(hwnd);
    this.#offShell = onShellEvent((event) => this.#onShellEvent(event));
    // Monitors added or removed, resolution, scale or work area changed: lay out again and check
    // that the strip is still reserved.
    this.#offScreens = app.onScreensChange(() => {
      // Auto-hide turned off outside the dock (Windows' settings, another program) gives the hidden
      // taskbar its strip back, below the dock's: only the work area tells, the taskbar stays hidden.
      if (this.#isPrimary) this.#rehideTaskbar(true);
      void this.layout();
      this.#scheduleVerifyReservation();
    });
    // Explorer tells every AppBar when a full-screen app opens or closes (ABN_FULLSCREENAPP).
    this.#offAppBar = app.onAppBarChange(({ change }) => {
      if (change === "fullscreenOpen" || change === "fullscreenClose") this.checkFullscreen();
    });
    if (this.#isPrimary && DockWindow.#hidesTaskbar(options)) this.#hideTaskbar();
    // Exiting without dispose() and settleTaskbar() first leaves no time for the queued calls.
    this.#offExit = onExit(() => {
      this.dispose();
      if (this.#isPrimary) this.#restoreTaskbarNow();
    });
    if (this.#isPrimary) {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        process.once(signal, () => {
          for (const dock of [...DockWindow.#all]) dock.dispose();
          // Explorer hides its taskbar again a moment after the restore (see settleTaskbar).
          void this.settleTaskbar().finally(() => exitApp(0));
        });
      }
    }
    this.layout();
  }

  static #primary: DockWindow | null = null;
  static #all = new Set<DockWindow>();
  static #windowIds = new Set<string>(["main"]);
  static #fullscreenListeners = new Set<() => void>();

  static #hiddenSecondaryOrigins(): string[] {
    const primary = DockWindow.#primary;
    return primary ? [...primary.#hiddenSecondaries] : [];
  }

  static #writeHwndsFile(force = false): boolean {
    const primary = DockWindow.#primary;
    if (!force && (!primary || (!primary.#taskbar && !primary.#watchdog))) return true;
    try {
      const tmp = `${HWNDS_FILE}.tmp`;
      const payload = JSON.stringify({
        hwnds: DockWindow.handles().map((h) => Number(h)),
        secondaryMonitors: DockWindow.#hiddenSecondaryOrigins(),
      });
      writeFileSync(tmp, payload);
      renameSync(tmp, HWNDS_FILE);
      return true;
    } catch (error) {
      console.error("[dock] hwnd list", error);
      return false;
    }
  }

  static #syncDockCovered() {
    const live = DockWindow.all();
    setDockCovered(live.length > 0 && live.every((d) => d.#hiddenForFullscreen));
    const primary = DockWindow.#primary;
    setPrimaryDockCovered(!primary || primary.#hiddenForFullscreen);
    for (const fn of DockWindow.#fullscreenListeners) fn();
  }

  /** Subscribes to per-dock fullscreen state changes (used by auto-hide edge sensors). */
  static onFullscreenChange(fn: () => void): () => void {
    DockWindow.#fullscreenListeners.add(fn);
    return () => DockWindow.#fullscreenListeners.delete(fn);
  }

  /** Live dock matching `barId`, or null when not present. */
  static byBarId(barId: string): DockWindow | null {
    for (const dock of DockWindow.#all) {
      if (!dock.#disposed && dock.#barId === barId) return dock;
    }
    return null;
  }

  /** Monitor origin keys ("x,y") of secondary docks that have completed placement on their target screen. */
  static activeSecondaryMonitors(): Set<string> {
    const origins = new Set<string>();
    for (const dock of DockWindow.#all) {
      if (dock.#disposed || dock.#isPrimary || !dock.#placed) continue;
      const t = dock.#options.targetScreen;
      if (t) origins.add(`${t.x},${t.y}`);
      else {
        const m = monitorOf(dock.#hwnd).monitor;
        origins.add(`${m.left},${m.top}`);
      }
    }
    return origins;
  }

  /** True when at least one placed secondary dock window is live. */
  static hasLiveSecondary(): boolean {
    for (const dock of DockWindow.#all) {
      if (!dock.#disposed && !dock.#isPrimary && dock.#placed) return true;
    }
    return false;
  }

  static #searchFor(barId?: string): DockWindow[] {
    if (!barId) return DockWindow.#searchOrder();
    const matched = DockWindow.byBarId(barId);
    return matched ? [matched] : [];
  }

  /** All live (non-disposed) dock windows. */
  static all(): DockWindow[] {
    return [...DockWindow.#all].filter((d) => !d.#disposed);
  }

  /** All live dock window handles. */
  static handles(): HWND[] {
    return DockWindow.all().map((d) => d.#hwnd);
  }

  /** Whether a Tarve focus-change window id belongs to one of the dock bars. */
  static isDockWindowId(id: string | undefined): boolean {
    return !!id && DockWindow.#windowIds.has(id);
  }

  /** The primary dock's window; null once disposed (the dock is quitting). */
  static handle(): HWND | null {
    const dock = DockWindow.#primary;
    return dock && !dock.#disposed ? dock.#hwnd : null;
  }

  /** The dock whose monitor (or window) contains `p`, falling back to primary. */
  static forPoint(p: { x: number; y: number } = cursorPos()): DockWindow | null {
    const live = DockWindow.all();
    for (const dock of live) {
      const r = windowRect(dock.#hwnd);
      if (p.x >= r.left && p.x < r.right && p.y >= r.top && p.y < r.bottom) return dock;
    }
    for (const dock of live) {
      const m = monitorOf(dock.#hwnd).monitor;
      if (p.x >= m.left && p.x < m.right && p.y >= m.top && p.y < m.bottom) return dock;
    }
    return DockWindow.#primary ?? live[0] ?? null;
  }

  /** The dock whose monitor overlaps `area` (centred), falling back to cursor/primary. */
  static forArea(area: Area): DockWindow | null {
    const cx = area.x + area.width / 2;
    const cy = area.y + area.height / 2;
    const live = DockWindow.all();
    for (const dock of live) {
      const m = monitorOf(dock.#hwnd).monitor;
      if (cx >= m.left && cx < m.right && cy >= m.top && cy < m.bottom) return dock;
    }
    return DockWindow.forPoint() ?? DockWindow.#primary ?? live[0] ?? null;
  }

  /** Live docks ordered with the one under the pointer (or `preferred`) first. */
  static #searchOrder(preferred?: DockWindow | null): DockWindow[] {
    const ordered: DockWindow[] = [];
    const add = (d: DockWindow | null | undefined) => {
      if (d && !d.#disposed && !ordered.includes(d)) ordered.push(d);
    };
    add(preferred);
    add(DockWindow.forPoint());
    add(DockWindow.#primary);
    for (const d of DockWindow.#all) add(d);
    return ordered;
  }

  static #vertical(dock: DockWindow) {
    return dock.#options.edge === "left" || dock.#options.edge === "right";
  }

  /** A point's coordinate along the dock: x on a horizontal dock, y on a vertical one (physical px). */
  static along(p: { x: number; y: number } | null | undefined, area: Area): number {
    const dock = DockWindow.forArea(area);
    const vertical = !!dock && DockWindow.#vertical(dock);
    if (!p) return vertical ? area.y + area.height / 2 : area.x + area.width / 2;
    return vertical ? p.y : p.x;
  }

  /** The centre of a laid-out node's box along the dock, in physical screen px. */
  static #center(dock: DockWindow, box: { x: number; y: number; borderWidth: number; borderHeight: number }) {
    const r = windowRect(dock.#hwnd);
    return DockWindow.#vertical(dock) ? r.top + (box.y + box.borderHeight / 2) * dock.#scale : r.left + (box.x + box.borderWidth / 2) * dock.#scale;
  }

  /** Centre of a dock node (by id) along the dock, in physical screen px; null if it is not laid out. */
  static nodeCenter(id: string, barId?: string): number | null {
    for (const dock of DockWindow.#searchFor(barId)) {
      const box = dock.#app.layout([id])?.[id];
      if (box) return DockWindow.#center(dock, box);
    }
    return null;
  }

  /** A dock node's border box on screen (physical px); null if it is not laid out. */
  static nodeScreenRect(id: string, barId?: string): { x: number; y: number; width: number; height: number } | null {
    for (const dock of DockWindow.#searchFor(barId)) {
      const box = dock.#app.layout([id])?.[id];
      if (!box) continue;
      const r = windowRect(dock.#hwnd);
      const s = dock.#scale;
      return { x: Math.round(r.left + box.x * s), y: Math.round(r.top + box.y * s), width: Math.round(box.borderWidth * s), height: Math.round(box.borderHeight * s) };
    }
    return null;
  }

  /** nodeCenter without blocking the JS thread: resolves once the renderer answers. */
  static async nodeCenterAsync(id: string, barId?: string): Promise<number | null> {
    for (const dock of DockWindow.#searchFor(barId)) {
      const box = (await dock.#app.layoutAsync([id]).catch(() => undefined))?.[id];
      if (box && !dock.#disposed) return DockWindow.#center(dock, box);
    }
    return null;
  }

  /**
   * Where a popup (menu, preview, tip, flyout) of `width` x `height` physical px opens: beside the
   * dock on its inner side (above a bottom dock, below a top one, right of a left one, left of a
   * right one), `gap` px away, centred on `center` (a coordinate along the dock, see nodeCenter)
   * or the pointer, and kept inside `area`. The taskbar opens its flyouts the same way.
   */
  static placePopup(width: number, height: number, gap: number, area: Area, center: number | null, fallback = 56): { x: number; y: number } {
    const dock = DockWindow.forArea(area);
    const edge = dock ? dock.#options.edge : "bottom";
    const scale = dock ? dock.#scale : 1;
    const vertical = edge === "left" || edge === "right";
    const at = center ?? DockWindow.along(cursorPos(), area);
    const clampX = (x: number) => Math.max(area.x + gap, Math.min(Math.round(x), area.x + area.width - width - gap));
    const clampY = (y: number) => Math.max(area.y + gap, Math.min(Math.round(y), area.y + area.height - height - gap));
    // A floating dock in its strip sits inside the strip's margin.
    const inset = dock && dock.#spansStrip() && dock.#options.mode === "floating" ? Math.round(dock.#options.bottomMargin * scale) : 0;
    const r = dock ? windowRect(dock.#hwnd) : null;
    const thick = Math.round(fallback * scale);
    if (vertical) {
      const y = clampY(at - height / 2);
      if (edge === "left") return { x: (r ? r.right - inset : area.x + thick) + gap, y };
      return { x: (r ? r.left + inset : area.x + area.width - thick) - gap - width, y };
    }
    const x = clampX(at - width / 2);
    if (edge === "top") return { x, y: (r ? r.bottom - inset : area.y + thick) + gap };
    return { x, y: Math.max(area.y + gap, (r ? r.top + inset : area.y + area.height - thick) - gap - height) };
  }

  /**
   * Whether the pointer is on dock node `id` now (physical screen px), across the whole bar where
   * its HitReach reaches.
   */
  static pointerOn(id: string, barId?: string): boolean {
    const p = cursorPos();
    for (const dock of DockWindow.#searchFor(barId)) {
      const r = windowRect(dock.#hwnd);
      const inBar = p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
      if (!inBar) continue;
      const box = dock.#app.layout([id])?.[id];
      if (!box) continue;
      const s = dock.#scale;
      const x0 = r.left + box.x * s;
      const y0 = r.top + box.y * s;
      const inX = p.x >= x0 && p.x <= x0 + box.borderWidth * s;
      const inY = p.y >= y0 && p.y <= y0 + box.borderHeight * s;
      if (DockWindow.#vertical(dock) ? inY : inX) return true;
    }
    return false;
  }

  /** The window spans a whole strip (its own AppBar, or the hidden taskbar's) rather than hugging the dock. */
  #spansStrip() {
    return this.#reserved > 0 || this.#covering;
  }

  /**
   * Whether the press a blur's `pointerTarget` names landed on dock node `anchor`: the node itself
   * or one inside its span along the dock (a button's HitReach reaches across the bar, not along it).
   */
  static pressedOn(anchor: string, target: string | undefined, windowId?: string): boolean {
    if (!target) return false;
    const matched = windowId ? DockWindow.all().find((d) => d.#windowId === windowId) : undefined;
    if (matched && target === anchor) return true;
    const candidates = matched ? [matched] : DockWindow.#searchOrder();
    for (const dock of candidates) {
      if (target === anchor) {
        if (dock.#app.layout([anchor])?.[anchor]) return true;
        continue;
      }
      const boxes = dock.#app.layout([anchor, target]);
      const a = boxes?.[anchor];
      const t = boxes?.[target];
      if (!a || !t) continue;
      const inside = DockWindow.#vertical(dock)
        ? t.y >= a.y - 0.5 && t.y + t.borderHeight <= a.y + a.borderHeight + 0.5
        : t.x >= a.x - 0.5 && t.x + t.borderWidth <= a.x + a.borderWidth + 0.5;
      if (inside) return true;
    }
    return false;
  }

  /** The full-width bar replaces the Windows taskbar, so it always hides it. */
  static #hidesTaskbar(options: DockWindowOptions) {
    return options.hideNativeTaskbar || options.mode === "full";
  }

  /** Takes over the primary app window; call after `app.ready`. */
  static attach(app: AppHandle, options: DockWindowOptions): DockWindow {
    const handle = app.nativeHandle();
    if (!handle) throw new Error("dock window has no native handle");
    const dock = new DockWindow(app, Number(handle) as Pointer, { ...options, isPrimary: true, barId: options.barId ?? "primary", windowId: options.windowId ?? "main" });
    DockWindow.#primary = dock;
    DockWindow.#all.add(dock);
    DockWindow.#windowIds.add(dock.#windowId);
    DockWindow.#writeHwndsFile();
    DockWindow.#syncDockCovered();
    return dock;
  }

  /** Attaches a secondary monitor dock window; never touches the primary taskbar snapshot or watchdog. */
  static attachSecondary(app: AppHandle, options: DockWindowOptions): DockWindow {
    const handle = app.nativeHandle();
    if (!handle) throw new Error("secondary dock window has no native handle");
    const dock = new DockWindow(app, Number(handle) as Pointer, { ...options, isPrimary: false, hideNativeTaskbar: false, hideSecondaryTaskbars: false });
    DockWindow.#all.add(dock);
    DockWindow.#windowIds.add(dock.#windowId);
    DockWindow.#writeHwndsFile();
    DockWindow.#syncDockCovered();
    return dock;
  }

  /** Checks fullscreen occlusion across all live dock windows. */
  static checkAllFullscreen() {
    for (const dock of DockWindow.all()) dock.checkFullscreen();
  }

  get hwnd() {
    return this.#hwnd;
  }

  get isPrimary() {
    return this.#isPrimary;
  }

  get barId() {
    return this.#barId;
  }

  get windowId() {
    return this.#windowId;
  }

  get hiddenForFullscreen() {
    return this.#hiddenForFullscreen;
  }

  update(options: Partial<DockWindowOptions>) {
    const before = this.#options;
    const next = { ...before, ...options };
    // New settings may fix what made the reservation fail; only reset retry count when reservation inputs change.
    const reservationChanged =
      before.mode !== next.mode ||
      before.reserveSpace !== next.reserveSpace ||
      before.edge !== next.edge ||
      before.barHeight !== next.barHeight ||
      before.bottomMargin !== next.bottomMargin ||
      before.stripOverlap !== next.stripOverlap ||
      before.hideNativeTaskbar !== next.hideNativeTaskbar ||
      !!before.hideSecondaryTaskbars !== !!next.hideSecondaryTaskbars ||
      before.targetScreen?.x !== next.targetScreen?.x ||
      before.targetScreen?.y !== next.targetScreen?.y;
    if (reservationChanged) this.#lostChecks = 0;
    this.#options = next;
    if (this.#isPrimary) {
      const hide = DockWindow.#hidesTaskbar(this.#options);
      const beforeHide = DockWindow.#hidesTaskbar(before);
      if (beforeHide !== hide) {
        if (hide) this.#hideTaskbar();
        else this.#restoreTaskbar();
      } else {
        if (hide && before.edge !== this.#options.edge) {
          // Moved to another edge: auto-hide at the bottom, the normal state elsewhere.
          this.#rehideTaskbar(true);
        }
        if (hide && !!before.hideSecondaryTaskbars !== !!this.#options.hideSecondaryTaskbars) {
          this.syncSecondaryTrays();
        }
      }
    }
    this.layout();
  }

  /** Its thickness in physical px as last asked for. */
  #asked = 0;

  /** Done once the window is as its settings make it: Explorer docks it a moment after it is asked to, and at most every 0.4 s (#dock). */
  static async placed() {
    const dock = DockWindow.#primary;
    if (!dock) return;
    await dock.layout();
    const until = performance.now() + 1000;
    while (!dock.#disposed && performance.now() < until) {
      const r = windowRect(dock.#hwnd);
      if (Math.abs((DockWindow.#vertical(dock) ? r.right - r.left : r.bottom - r.top) - dock.#asked) <= 1) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  /** Border-box size in logical px, as reported by the dock view's onSize. */
  setContentSize(width: number, height: number) {
    if (width <= 0 || height <= 0) return;
    if (width === this.#size.width && height === this.#size.height) return;
    this.#size = { width, height };
    this.layout();
  }

  #targetScreenKey = "";

  async layout() {
    if (this.#disposed) return;
    const run = ++this.#layoutRun;
    const full = this.#options.mode === "full";
    const screens = (await this.#app.screens().catch(() => undefined))?.screens ?? [];
    const target = this.#options.targetScreen;
    const screen = this.#isPrimary
      ? screens.find((s) => s.primary)
      : target
        ? screens.find((s) => !s.primary && s.x === target.x && s.y === target.y)
        : screens.find((s) => !s.primary);
    if (run !== this.#layoutRun || this.#disposed) return;
    if (!screen && !this.#isPrimary) return;
    if (screen) {
      this.#scale = screen.scale;
      const sk = `${screen.x},${screen.y}`;
      if (sk !== this.#targetScreenKey) {
        this.#targetScreenKey = sk;
        this.#movedTo = "";
        this.#placeAttempts = 0;
      }
    }

    const edge = this.#options.edge;
    // Off the bottom edge Windows does not auto-hide its taskbar: it stays in the normal state,
    // hidden, and keeps its strip reserved. The bar and the strip-spanning dock cover that strip.
    const primary = DockWindow.#primary;
    const primaryTaskbarReady = !!primary && !!primary.#taskbar?.ready;
    const coverTray =
      edge !== "bottom" && (this.#options.reserveSpace || full)
        ? this.#isPrimary
          ? this.#taskbar?.ready ? this.#taskbar.hwnd : null
          : screen && primaryTaskbarReady && primary.#options.hideSecondaryTaskbars && primary.#hiddenSecondaries.has(`${screen.x},${screen.y}`)
            ? (explorerSecondaryTrays().find((h) => {
                const m = monitorOf(h).monitor;
                return m.left === screen.x && m.top === screen.y;
              }) ?? null)
            : null
        : null;
    if (coverTray) {
      this.#unreserve();
      if (!this.#size.width) return;
      const r = windowRect(coverTray);
      if (r.right - r.left <= 0 || r.bottom - r.top <= 0) return;
      this.#covering = true;
      this.#setBounds({ x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, physical: true });
      if (!this.#isPrimary && screen) void this.#confirmPlaced(screen, run);
      return;
    }
    this.#covering = false;

    if (this.#options.reserveSpace) {
      // Not before the first render: the strip's thickness depends on the dock's size.
      if (!this.#size.width) return;
      // The window spans the reserved strip and the view adds the margins.
      const thickness = this.#options.barHeight + (full ? 0 : this.#options.bottomMargin * 2);
      if (screen) {
        const moved = this.#moveToScreen(screen, edge);
        // Wait for the window to land on its target monitor before registering/positioning its AppBar.
        if (moved && !this.#isPrimary) {
          await this.#app.layoutAsync([]).catch(() => undefined);
          if (run !== this.#layoutRun || this.#disposed) return;
        }
      }
      this.#dock(edge, thickness, edge === "bottom" ? this.#options.stripOverlap : 0);
      if (!this.#isPrimary && screen) void this.#confirmPlaced(screen, run);
      return;
    }
    this.#unreserve();
    if (!screen || !this.#size.width) return;

    const scale = screen.scale;
    const vertical = edge === "left" || edge === "right";
    // The full bar is as thick as the bar height, not its measured content: that fills the window
    // across, so a taller window (the floating dock's edit room, kept on a switch to full) never shrank back.
    const thick = Math.ceil(this.#options.barHeight * scale);
    const width = full ? (vertical ? thick : screen.width) : Math.ceil(this.#size.width * scale);
    const height = full ? (vertical ? screen.height : thick) : Math.ceil(this.#size.height * scale);
    const margin = full ? 0 : Math.round(this.#options.bottomMargin * scale);
    // With the taskbar hidden the dock takes its place; otherwise it stays beside what it reserves.
    const secondaryHidden =
      !this.#isPrimary && primaryTaskbarReady && !!primary.#options.hideSecondaryTaskbars && primary.#hiddenSecondaries.has(`${screen.x},${screen.y}`);
    const outer = (this.#isPrimary ? !!this.#taskbar?.ready : secondaryHidden) ? screen : screen.workArea;
    // Along the edge: centred, or at its start (left, or top on a side edge) like the taskbar's icons.
    const start = this.#options.align === "left";
    const x = vertical
      ? edge === "left" ? outer.x + margin : outer.x + outer.width - margin - width
      : full ? screen.x : start ? screen.x + margin : screen.x + Math.round((screen.width - width) / 2);
    const y = vertical
      ? full ? screen.y : start ? screen.y + margin : screen.y + Math.round((screen.height - height) / 2)
      : edge === "top" ? outer.y + margin : outer.y + outer.height - margin - height;
    this.#setBounds({ x, y, width, height, physical: true });
    if (!this.#isPrimary && screen) void this.#confirmPlaced(screen, run);
  }

  async #confirmPlaced(screen: ScreenInfo, run: number) {
    if (this.#isPrimary || this.#placed || this.#disposed || run !== this.#layoutRun) return;
    clearTimeout(this.#placeVerifyTimer);
    this.#placeVerifyTimer = undefined;
    if (this.#placesQueued > 0) await this.#explorer;
    let layoutOk = false;
    try {
      layoutOk = (await this.#app.layoutAsync([])) !== undefined;
    } catch {
      layoutOk = false;
    }
    if (this.#placed || this.#disposed || run !== this.#layoutRun) return;
    const m = monitorOf(this.#hwnd).monitor;
    const r = windowRect(this.#hwnd);
    if (layoutOk && m.left === screen.x && m.top === screen.y && r.right > r.left && r.bottom > r.top) {
      this.#placeAttempts = 0;
      this.#markPlaced();
      return;
    }
    if (this.#placeAttempts < 3) {
      this.#placeAttempts++;
      this.#placeVerifyTimer = setTimeout(() => {
        this.#placeVerifyTimer = undefined;
        void this.#confirmPlaced(screen, run);
      }, 150);
    }
  }

  #markPlaced() {
    if (this.#isPrimary || this.#placed || this.#disposed) return;
    this.#placed = true;
    DockWindow.#syncDockCovered();
    const primary = DockWindow.#primary;
    primary?.syncSecondaryTrays();
    this.#onPlaced?.();
  }

  /**
   * Docks the window as an AppBar on the bottom edge, `thickness` logical px reserved and the window
   * `overlap` px over the app above. Only a new thickness or overlap docks again: every ABM_SETPOS
   * makes Explorer recompute the work area and move windows. app.appBar reaches Explorer's
   * Shell_TrayWnd past the dock's own tray host, re-docks on ABN_POSCHANGED and moves the window
   * without touching its z-order (behind a full-screen app it stays behind).
   */
  #dock(edge: TaskbarEdge, thickness: number, overlap: number) {
    this.#asked = (thickness + overlap) * this.#scale;
    if (thickness === this.#reserved && overlap === this.#overlap && edge === this.#reservedEdge) return;
    this.#reserved = thickness;
    this.#overlap = overlap;
    this.#reservedEdge = edge;
    // A new work area holds the window manager (cursor included) for ~0.65 s whatever the app does
    // (measured with a bare AppBar), so a burst of changes (the bar height or margin slider dragged)
    // docks once now and once more with the last values when it settles.
    if (this.#dockSettle) {
      this.#dockPending = true;
      return;
    }
    this.#applyDock();
  }

  #dockSettle: ReturnType<typeof setTimeout> | undefined;
  #dockPending = false;
  /** The display the docked window was last moved off to the primary one (its monitor rect). */
  #movedTo = "";

  /**
   * An AppBar docks on the display its window is on: off `screen`, the strip is released and the
   * window moved to `screen`'s `edge`, so #dock reserves it there. Once per display it is moved
   * off: every docking changes a work area, which runs layout() again (app.onScreensChange). The
   * primary display always starts at 0,0, so the display left behind tells the moves apart.
   */
  #moveToScreen(screen: ScreenInfo, edge: TaskbarEdge): boolean {
    const m = monitorOf(this.#hwnd).monitor;
    if (m.left === screen.x && m.top === screen.y) {
      this.#movedTo = "";
      return false;
    }
    const key = `${m.left},${m.top},${m.right},${m.bottom}`;
    if (this.#movedTo === key) return false;
    this.#movedTo = key;
    this.#unreserve();
    const r = windowRect(this.#hwnd);
    const width = Math.min(r.right - r.left, screen.width);
    const height = Math.min(r.bottom - r.top, screen.height);
    this.#setBounds({
      x: edge === "right" ? screen.x + screen.width - width : screen.x,
      y: edge === "bottom" ? screen.y + screen.height - height : screen.y,
      width,
      height,
      physical: true,
    });
    return true;
  }

  /** app.appBar and app.setBounds calls waiting in #explorer. */
  #placesQueued = 0;

  /**
   * Sends app.appBar or app.setBounds in the order the dock asks for them. An appBar (`bar`; Tarve
   * docks on its own thread) waits for every taskbar call asked for before it: the taskbar
   * auto-hides before the dock's AppBar takes its strip, as when they blocked. A setBounds waits
   * for the appBar and setBounds calls before it: on a bar not let go yet it would dock it again.
   */
  #place(send: () => void, bar: boolean) {
    if (!(bar ? this.#queued : this.#placesQueued)) return send();
    this.#placesQueued++;
    this.#enqueue(() => {
      this.#placesQueued--;
      send();
    });
  }

  #appBar(edge: TaskbarEdge | null, options?: { size: number; overlap: number }) {
    this.#place(() => this.#app.appBar(edge, options), true);
  }

  #setBounds(bounds: { x: number; y: number; width: number; height: number; physical: true }) {
    this.#asked = DockWindow.#vertical(this) ? bounds.width : bounds.height;
    this.#place(() => this.#app.setBounds(bounds), false);
  }

  #applyDock() {
    this.#appBar(this.#reservedEdge, { size: this.#reserved, overlap: this.#overlap });
    this.#dockSettle = setTimeout(() => {
      this.#dockSettle = undefined;
      if (!this.#dockPending || this.#reserved <= 0 || this.#disposed) return;
      this.#dockPending = false;
      this.#applyDock();
    }, 400);
  }

  #reservedEdge: TaskbarEdge = "bottom";

  #unreserve() {
    if (this.#reserved <= 0) return;
    this.#reserved = -1;
    this.#dockPending = false;
    clearTimeout(this.#redock);
    this.#appBar(null);
  }

  /** Runs `op` after the operations queued before it (see #explorer); a failure is logged. */
  #enqueue(op: () => void | Promise<void>) {
    this.#queued++;
    this.#explorer = this.#explorer
      .then(op)
      .catch((error) => console.error("[dock] taskbar", error))
      .finally(() => {
        this.#queued--;
      });
  }

  /** Serializes secondary taskbar hide/restore on the Explorer queue after the primary hide is ready. */
  syncSecondaryTrays() {
    if (!this.#isPrimary || this.#disposed || !this.#taskbar) return;
    this.#enqueue(() => this.#applySecondaryTrays());
  }

  #applySecondaryTrays() {
    if (!this.#isPrimary || this.#disposed || !this.#taskbar?.ready) return;
    const active = this.#options.hideSecondaryTaskbars ? DockWindow.activeSecondaryMonitors() : null;
    if (!active && !this.#hiddenSecondaries.size) return;
    let changedOrigins = false;
    for (const tray of explorerSecondaryTrays()) {
      const m = monitorOf(tray).monitor;
      const origin = `${m.left},${m.top}`;
      if (active && active.has(origin)) {
        const wasHidden = this.#hiddenSecondaries.has(origin);
        this.#hiddenSecondaries.add(origin);
        // Persist recovery metadata BEFORE hiding; revert & skip hiding if persistence fails.
        if (!DockWindow.#writeHwndsFile()) {
          if (!wasHidden) this.#hiddenSecondaries.delete(origin);
          continue;
        }
        if (!wasHidden) changedOrigins = true;
        showWindowAsync(tray, SW_HIDE);
      } else if (this.#hiddenSecondaries.has(origin)) {
        // Keep origin in recovery metadata until ShowWindowAsync actually succeeds.
        if (!showWindowAsync(tray, SW_SHOWNA)) continue;
        this.#hiddenSecondaries.delete(origin);
        changedOrigins = true;
        DockWindow.#writeHwndsFile();
      }
    }
    if (changedOrigins) {
      for (const d of DockWindow.all()) if (!d.#isPrimary) void d.layout();
    }
  }

  #hideTaskbar() {
    if (!this.#isPrimary || this.#taskbar) return;
    const tray = explorerTray();
    if (!tray) return;
    // Exclusive creation preserves the first clean snapshot across crashes/restarts: one already
    // there is the state to give back.
    let initialState: number | null = null;
    if (existsSync(SNAPSHOT)) {
      try {
        initialState = readSnapshot();
      } catch {
        initialState = null;
      }
    }
    const taskbar: HiddenTaskbar = { hwnd: tray, state: initialState, ready: false, restored: false };
    this.#taskbar = taskbar;
    this.#unrestored.add(taskbar);
    this.#enqueue(async () => {
      let createdSnapshot = false;
      const abortBeforeReady = () => {
        if (createdSnapshot) rmSync(SNAPSHOT, { force: true });
        if (!this.#watchdog) rmSync(HWNDS_FILE, { force: true });
        taskbar.restored = true;
        this.#unrestored.delete(taskbar);
        if (this.#taskbar === taskbar) this.#taskbar = null;
      };
      try {
        const current = taskbar.state === null ? await this.#taskbarState() : null;
        if (taskbar.restored || this.#taskbar !== taskbar) return abortBeforeReady();
        try {
          // Written here also when it was read above: a restore queued before this hide removes it.
          writeFileSync(SNAPSHOT, String(taskbar.state ?? current), { flag: "wx" });
          createdSnapshot = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        try {
          taskbar.state = readSnapshot();
        } catch {
          const fallbackState = current ?? (await this.#taskbarState());
          writeFileSync(SNAPSHOT, String(fallbackState));
          taskbar.state = readSnapshot();
        }
        const ok = await this.#startWatchdog(taskbar.state);
        if (!ok || taskbar.restored || this.#taskbar !== taskbar) return abortBeforeReady();
        taskbar.ready = true;
      } catch (error) {
        console.error("[dock] hide taskbar", error);
        return abortBeforeReady();
      }
      try {
        await this.#setTaskbarState(stateOf(this.#hiddenState(taskbar)));
        // Async: a plain ShowWindow on Explorer's window waits for its busy thread (up to ~300 ms).
        if (!taskbar.restored && this.#taskbar === taskbar) {
          showWindowAsync(taskbar.hwnd, SW_HIDE);
          this.#applySecondaryTrays();
          // Re-layout bars now that taskbar.ready is true (top/left/right non-reserved bars cover tray / use screen bounds).
          for (const d of DockWindow.all()) void d.layout();
        }
      } catch (error) {
        console.error("[dock] hide taskbar apply", error);
        if (this.#taskbar === taskbar) this.#restoreTaskbar();
      }
    });
  }

  /**
   * A helper outside this process that brings the taskbar back when the dock dies, even when it
   * is killed or crashes. It is started through WMI so it is not part of this process's job.
   */
  async #startWatchdog(state: number): Promise<boolean> {
    if (this.#watchdog) return DockWindow.#writeHwndsFile(true);
    try {
      if (!DockWindow.#writeHwndsFile(true)) throw new Error("Could not persist dock HWNDs file");
      const script = join(configDir, "restore-taskbar.ps1");
      writeFileSync(script, restoreScript);
      const hwnds = DockWindow.handles().map((h) => String(Number(h))).join(",") || String(Number(this.#hwnd));
      const command = `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${script}" -dockPid ${process.pid} -state ${state} -dockHwnd "${hwnds}" -stateFile "${join(configDir, "taskbar-state.json")}" -hwndFile "${HWNDS_FILE}"`;
      // Bounded timeout prevents a hung WMI/PowerShell call from stalling the Explorer queue and shutdown.
      // WMI rejects CreateFlags here (return 21); ShowWindow=0 hides the independent watchdog.
      const { code, stdout } = await output([
        "powershell.exe", "-NoProfile", "-Command",
        `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; ` +
        `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${command.replace(/'/g, "''")}'; ProcessStartupInformation = $si } | ConvertTo-Json -Compress`,
      ], 6000);
      const parsed = JSON.parse(stdout.trim()) as { ReturnValue?: number };
      if (code !== 0 || parsed.ReturnValue !== 0) throw new Error(`Watchdog launch failed: ${code} ${stdout}`);
      this.#watchdog = true;
      return true;
    } catch (error) {
      console.error("[dock] watchdog", error);
      this.#watchdog = false;
      return false;
    }
  }

  #restoreTaskbar() {
    const taskbar = this.#taskbar;
    if (!taskbar) return;
    this.#taskbar = null;
    this.#enqueue(async () => {
      if (taskbar.restored) return;
      // Only restore Explorer when hide actually reached the ready state (watchdog + snapshot succeeded).
      if (taskbar.ready && taskbar.state !== null) {
        let restoredOk = false;
        try {
          // Disposed, the dock is quitting: its window may have closed, and Tarve answers no request then.
          if (this.#disposed) setTaskbarState(taskbar.state);
          else await this.#setTaskbarState(stateOf(taskbar.state));
          // A plain ShowWindow, on a worker: the snapshot goes once the taskbar is back.
          await showWindowOffThread(taskbar.hwnd, SW_SHOWNA);
          const hidden = new Set(this.#hiddenSecondaries);
          this.#hiddenSecondaries.clear();
          this.#restoredSecondaries = hidden;
          if (hidden.size) {
            for (const secondary of explorerSecondaryTrays()) {
              const m = monitorOf(secondary).monitor;
              if (hidden.has(`${m.left},${m.top}`)) await showWindowOffThread(secondary, SW_SHOWNA);
            }
          }
          this.#restored = taskbar.hwnd;
          restoredOk = true;
        } catch (error) {
          // Keep snapshot + hwnd file intact so the watchdog restores Explorer on exit.
          console.error("[dock] restore taskbar", error);
        }
        if (restoredOk) {
          rmSync(SNAPSHOT, { force: true });
          rmSync(HWNDS_FILE, { force: true });
        }
      }
      taskbar.restored = true;
      this.#unrestored.delete(taskbar);
    });
  }

  /**
   * Gives the taskbar back before returning, with blocking calls: the session or the process ends
   * right after, with no time for the queued ones.
   */
  #restoreTaskbarNow() {
    this.#taskbar = null;
    const pending = [...this.#unrestored];
    this.#unrestored.clear();
    for (const taskbar of pending) taskbar.restored = true;
    const last = pending.filter((taskbar) => taskbar.ready && taskbar.state !== null).pop();
    // None got past snapshot + watchdog: Explorer's state was not changed.
    if (!last || last.state === null) return;
    setTaskbarState(last.state);
    showWindow(last.hwnd, SW_SHOWNA);
    const hidden = new Set(this.#hiddenSecondaries);
    this.#hiddenSecondaries.clear();
    this.#restoredSecondaries = hidden;
    if (hidden.size) {
      for (const secondary of explorerSecondaryTrays()) {
        const m = monitorOf(secondary).monitor;
        if (hidden.has(`${m.left},${m.top}`)) showWindow(secondary, SW_SHOWNA);
      }
    }
    this.#restored = last.hwnd;
    // A call still running on a worker may reach Explorer after these: the snapshot stays for the
    // watchdog, which gives the taskbar back once more after the exit.
    if (!this.#queued) {
      rmSync(SNAPSHOT, { force: true });
      rmSync(HWNDS_FILE, { force: true });
    }
  }

  /** Explorer's taskbar, just shown again by #restoreTaskbar. */
  #restored: HWND | null = null;

  /**
   * After quitting: Explorer hides its taskbar once more a moment after ABM_SETSTATE turns
   * auto-hide off (measured: hidden again within 150 ms, then left hidden), so the restore is
   * repeated until it holds. Call after dispose(), before the process exits.
   */
  async settleTaskbar(ms = 900) {
    // The restore dispose() queued, after the calls before it.
    await this.#explorer;
    const tray = this.#restored;
    if (!tray) return;
    const hidden = this.#restoredSecondaries;
    for (let waited = 0; waited < ms; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (!isWindowVisible(tray)) await showWindowOffThread(tray, SW_SHOWNA);
      if (hidden.size) {
        for (const secondary of explorerSecondaryTrays()) {
          const m = monitorOf(secondary).monitor;
          if (hidden.has(`${m.left},${m.top}`) && !isWindowVisible(secondary)) await showWindowOffThread(secondary, SW_SHOWNA);
        }
      }
    }
  }

  /**
   * Gets out of the way of a full-screen window as soon as one takes the screen, and comes back
   * over it while Start, Search, a taskbar flyout or Task View is in front, as Explorer's taskbar
   * does. Driven by the shell's full-screen notice to the dock's AppBar and by shell events
   * (foreground change, foreground window resized, a window shown, gone, minimized or cloaked);
   * what decides is the window in front
   * (fullscreenAppActive), never the notice itself.
   *
   * Explorer drops its taskbar to the bottom of the z-order and raises it again for Start; raising
   * a window above the app in front takes foreground rights only the shell has (measured: the
   * dock's HWND_TOPMOST was ignored, it stayed under the app and lost "always on top" for good).
   * So the dock stays on top and is cloaked instead (not drawn, no input, AppBar kept: a hidden
   * AppBar loses its strip, windows grow over it and look full-screen themselves).
   */
  checkFullscreen() {
    if (this.#disposed) return false;
    let fullscreen = false;
    const fg = foregroundWindow();
    const ownOnMonitor =
      !!fg &&
      isOwnTaskbarWindow(fg) &&
      (() => {
        const dm = monitorOf(this.#hwnd).monitor;
        const fm = monitorOf(fg).monitor;
        return dm.left === fm.left && dm.top === fm.top;
      })();
    if (ownOnMonitor) {
      this.#fullscreenHwnd = null;
      fullscreen = false;
    } else if (!shellSurfaceInFront(true, this.#hwnd)) {
      const fgFull = fullscreenWindowOnMonitor(this.#hwnd);
      if (fgFull) {
        this.#fullscreenHwnd = fgFull;
        fullscreen = true;
      } else if (
        this.#fullscreenHwnd &&
        isWindowStillFullscreen(this.#fullscreenHwnd, this.#hwnd) &&
        !hasNormalWindowAboveOnMonitor(this.#fullscreenHwnd, this.#hwnd)
      ) {
        fullscreen = true;
      } else {
        this.#fullscreenHwnd = null;
        fullscreen = false;
      }
    }
    if (fullscreen !== this.#hiddenForFullscreen) {
      this.#hiddenForFullscreen = fullscreen;
      // Pollers and timers rest only when every live dock is covered.
      DockWindow.#syncDockCovered();
      this.#applyCloak();
      // With the dock still on top, Explorer does not take the app for full screen and shows its
      // own taskbar over it: it stays hidden in full screen too.
      if (this.#isPrimary) this.#rehideTaskbar();
      else {
        const primary = DockWindow.#primary;
        if (primary) primary.#rehideTaskbar();
      }
    }
    return fullscreen;
  }

  #autoHidden = false;

  /** Auto-hide (dock/auto-hide.ts) has put the dock away: cloaked like in full screen, pointer goes through. */
  setAutoHidden(on: boolean) {
    if (this.#disposed || on === this.#autoHidden) return;
    this.#autoHidden = on;
    this.#applyCloak();
  }

  #applyCloak() {
    const on = this.#hiddenForFullscreen || this.#autoHidden;
    cloak(this.#hwnd, on);
    if (this.#isPrimary) DockWindow.#cloakListener?.(on);
  }

  static #cloakListener: ((on: boolean) => void) | null = null;

  /** Tells `fn` whether the dock is cloaked, now and at each change: its glass window goes with it. */
  static onCloak(fn: (on: boolean) => void) {
    DockWindow.#cloakListener = fn;
    const dock = DockWindow.#primary;
    if (dock) fn(dock.#hiddenForFullscreen || dock.#autoHidden);
  }

  /** Physical px per logical px on the given dock's screen (defaults to primary). */
  static scale(dock?: DockWindow | null): number {
    const target = dock ?? DockWindow.#primary;
    return target ? target.#scale : 1;
  }

  /**
   * Explorer showing its taskbar again (Start menu, notifications) and Explorer restarting. The
   * AppBar itself is docked again by app.appBar on TaskbarCreated (Tarve 0.13.4); a reservation that
   * still went missing is caught by #verifyReservation. Screens and work areas come from
   * app.onScreensChange, full screen from app.onAppBarChange and the shell events in main.tsx.
   */
  #onShellEvent(event: ShellEvent) {
          if (this.#disposed) return;
          if (event.type === "trayShown" || event.type === "explorerRestarted") this.#rehideTaskbar();
          // Restart, shut down or log off: Windows kills the dock (and its watchdog) without an exit, and
          // Explorer keeps the auto-hide state across the restart (StuckRects3), so the next session had no
          // taskbar at all until the dock started again. Put Explorer's own state back now, while it still
          // runs: the next session starts with Windows' taskbar, which the dock hides when it starts.
          // Windows ends the process once the handler returns (shell-events.ts), so not queued.
          if (event.type === "sessionEnd") this.#restoreTaskbarNow();
  }

  /** Releases the AppBar and docks it anew after a short pause, so Explorer is ready for AppBars. */
  #reregister() {
    this.#unreserve();
    this.#redock = setTimeout(() => void this.layout(), 1500);
  }

  /**
   * The state the hidden taskbar is kept in: auto-hide at the bottom, so the dock's own AppBar
   * takes the strip; elsewhere Windows ignores auto-hide (Settings says so too), so there it stays
   * in the user's state without auto-hide and keeps its strip, which the dock covers.
   */
  #hiddenState(taskbar: HiddenTaskbar) {
    const state = taskbar.state ?? 0;
    return this.#options.edge === "bottom" ? ABS_AUTOHIDE : state & ~ABS_AUTOHIDE;
  }

  /** Explorer's taskbar state as ABS_* bits; throws when the shell reports an error so hide aborts cleanly. */
  async #taskbarState() {
    const state = await this.#app.taskbarState();
    if (state.error) throw new Error(`taskbar state: ${state.error}`);
    return (state.autoHide ? ABS_AUTOHIDE : 0) | (state.alwaysOnTop ? ABS_ALWAYSONTOP : 0);
  }

  /** Sets Explorer's taskbar state; throws on error so hide/restore can roll back or retain recovery files. */
  async #setTaskbarState(state: { autoHide: boolean; alwaysOnTop?: boolean }) {
    const answer = await this.#app.setTaskbarState(state);
    if (answer.error) throw new Error(`setTaskbarState: ${answer.error}`);
  }

  /** Explorer shows the taskbar again on its own (Start menu, notifications, Explorer restart). */
  #rehideTaskbar(force = false) {
    const taskbar = this.#taskbar;
    if (!taskbar || !taskbar.ready) return;
    // One re-hide waiting is enough for a burst of "shown again" events.
    if (this.#rehideQueued?.taskbar === taskbar) {
      this.#rehideQueued.force ||= force;
      return;
    }
    const request = (this.#rehideQueued = { taskbar, force });
    this.#enqueue(async () => {
      if (this.#rehideQueued === request) this.#rehideQueued = null;
      // Given back since: the restore queued after this one does the rest.
      if (this.#taskbar !== taskbar || !taskbar.ready) return;
      const tray = explorerTray();
      if (tray && tray !== taskbar.hwnd) taskbar.hwnd = tray;
      const primaryNeedsHide = !!tray && (request.force || isWindowVisible(tray));
      // ABM_SETSTATE makes Explorer lay its taskbar out again, which shows it once more: only the
      // auto-hide bit is given, which Tarve sets only when it differs, or the two keep answering
      // each other (26 rounds in 30 s while the widgets window opened).
      if (primaryNeedsHide && tray) {
        try {
          await this.#setTaskbarState({ autoHide: !!(this.#hiddenState(taskbar) & ABS_AUTOHIDE) });
        } catch (error) {
          console.error("[dock] rehide taskbar state", error);
        }
        // Async: a plain ShowWindow on Explorer's window waits for its busy thread (up to ~300 ms).
        if (this.#taskbar === taskbar && taskbar.ready) showWindowAsync(tray, SW_HIDE);
      }
      if (this.#taskbar !== taskbar || !taskbar.ready) return;
      // Re-read active secondary monitors AFTER any await so monitors disabled meanwhile are not re-hidden.
      const active = this.#options.hideSecondaryTaskbars ? DockWindow.activeSecondaryMonitors() : null;
      if (!active) return;
      let changedOrigins = false;
      for (const h of explorerSecondaryTrays()) {
        const m = monitorOf(h).monitor;
        const origin = `${m.left},${m.top}`;
        if (!active.has(origin) || !(request.force || isWindowVisible(h))) continue;
        const wasHidden = this.#hiddenSecondaries.has(origin);
        this.#hiddenSecondaries.add(origin);
        if (!DockWindow.#writeHwndsFile()) {
          if (!wasHidden) this.#hiddenSecondaries.delete(origin);
          continue;
        }
        if (!wasHidden) changedOrigins = true;
        showWindowAsync(h, SW_HIDE);
      }
      if (changedOrigins) {
        for (const d of DockWindow.all()) if (!d.#isPrimary) void d.layout();
      }
    });
  }

  #scheduleVerifyReservation() {
    clearTimeout(this.#verifyTimer);
    const gen = ++this.#verifyGen;
    this.#verifyTimer = setTimeout(() => {
      this.#verifyTimer = undefined;
      void this.#verifyReservation(gen);
    }, 250);
  }

  /**
   * Checks, after screens changes settle, that the strip is really reserved: the work area must end
   * where the strip starts. Explorer re-docks moved bars itself (ABN_POSCHANGED); one that dropped
   * the AppBar gets it registered anew, twice at most until the reservation holds again.
   */
  async #verifyReservation(gen: number) {
    if (gen !== this.#verifyGen || this.#reserved <= 0 || this.#disposed || this.#hiddenForFullscreen) return;
    if (this.#dockSettle || this.#placesQueued > 0) return this.#scheduleVerifyReservation();
    const screen = await this.#app.screen().catch(() => undefined);
    if (gen !== this.#verifyGen || !screen || this.#reserved <= 0 || this.#disposed) return;
    const r = windowRect(this.#hwnd);
    const over = Math.round(this.#overlap * screen.scale);
    const w = screen.workArea;
    const edge = this.#reservedEdge;
    // The work area must end where the strip starts.
    const ok =
      edge === "bottom" ? Math.abs(w.y + w.height - (r.top + over)) <= 1
      : edge === "top" ? Math.abs(w.y - r.bottom) <= 1
      : edge === "left" ? Math.abs(w.x - r.right) <= 1
      : Math.abs(w.x + w.width - r.left) <= 1;
    this.#lostChecks = ok ? 0 : this.#lostChecks + 1;
    if (!ok && this.#lostChecks <= 2) this.#reregister();
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#verifyGen++;
    clearTimeout(this.#verifyTimer);
    clearTimeout(this.#placeVerifyTimer);
    clearTimeout(this.#redock);
    clearTimeout(this.#dockSettle);
    try {
      this.#unreserve();
    } catch {
      // The window is already gone, and its AppBar with it.
    }
    const hadTaskbar = this.#isPrimary && !!this.#taskbar;
    if (!this.#isPrimary) this.#offExit();
    DockWindow.#all.delete(this);
    if (DockWindow.#primary === this) DockWindow.#primary = null;
    if (this.#windowId !== "main") DockWindow.#windowIds.delete(this.#windowId);
    const primary = DockWindow.#primary;
    if (primary && primary.#taskbar) {
      DockWindow.#writeHwndsFile();
    } else if (DockWindow.#all.size === 0 && !hadTaskbar && !existsSync(SNAPSHOT)) {
      rmSync(HWNDS_FILE, { force: true });
    }
    DockWindow.#syncDockCovered();
    if (!this.#isPrimary && primary) primary.syncSecondaryTrays();
    this.#offShell();
    this.#offScreens();
    this.#offAppBar();
    if (this.#isPrimary) this.#restoreTaskbar();
  }

  /** The first of `ids` whose dock node holds the point (window coordinates, logical px), or null. */
  static nodeAt(ids: readonly string[], x: number, y: number, barId?: string): string | null {
    for (const dock of DockWindow.#searchFor(barId)) {
      const boxes = dock.#app.layout([...ids]);
      for (const id of ids) {
        const b = boxes?.[id];
        if (b && x >= b.x && x < b.x + b.borderWidth && y >= b.y && y < b.y + b.borderHeight) return id;
      }
    }
    return null;
  }
}
