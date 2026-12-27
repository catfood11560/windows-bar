import type { AppHandle, ScreenInfo } from "@tarve/core";
import { config } from "../config";
import { syncAutoHideForDock } from "./auto-hide";
import { DOCK_TITLE, DockView, disposeBarState } from "./Dock";
import { placeTrayOverDock } from "./state";
import { POPUP_RENDERER } from "./surfaces";
import { DockWindow, type DockWindowOptions } from "../native/dock-window";
import { dockVertical, multiMonitorActive } from "../services/taskbar-prefs";
import { releaseTrayIcon } from "../services/taskbar-host";
import { scheduleRefresh } from "../services/windows";
import { windowOverlapPx } from "../theme";
import { disposeWidget } from "../widgets/host";
import { disposeAppBarState, watchBarPresses } from "../widgets/builtin/apps";
import { disposeTrayBarState } from "../widgets/builtin/tray";
import { watchBarVolumeWheel } from "../widgets/builtin/tray-status";
import { disposePointerLight } from "../widgets/lights";
import { deleteBarRoom, roomOf } from "../widgets/magnify";
import { store } from "@tarve/core";

export interface SecondaryDockEntry {
  key: string;
  barId: string;
  windowId: string;
  handle: AppHandle;
  dock?: DockWindow;
  appliedOpts?: string;
  pendingSize?: [number, number];
  stopPresses?: () => void;
  stopAutoHide?: () => void;
  stopTrayRelease?: () => void;
  stopVolumeWheel?: () => void;
  stopWindowChange?: () => void;
  screen: ScreenInfo;
}

export interface SecondaryDockDeps {
  app: AppHandle;
  isClosing: () => boolean;
  getPrimaryDock: () => DockWindow | undefined;
  getMaxFps: () => number | null;
  nativeOptions: () => DockWindowOptions;
  openBarMenu: () => void;
  registerAutoHideHandle: (handle: AppHandle) => () => void;
}

const MAX_SECONDARY_RETRIES = 2;
const ORPHAN_DISPOSE_GRACE_MS = 5000;

const secondaryDocks = new Map<string, SecondaryDockEntry>();
const secondaryScales = store<Record<string, number>>({});
const closingWindows = new Map<string, Promise<void>>();
const retryCounts = new Map<string, number>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const exhaustedRetries = new Set<string>();
let orphanDisposeTimer: ReturnType<typeof setTimeout> | undefined;
let latestScreens: readonly ScreenInfo[] = [];
let lastTopology = "";
let lastMultiMonitorActive = false;
let deps: SecondaryDockDeps | null = null;

export function initSecondaryDocks(nextDeps: SecondaryDockDeps) {
  deps = nextDeps;
  lastMultiMonitorActive = multiMonitorActive();
}

export function getLatestScreens(): readonly ScreenInfo[] {
  return latestScreens;
}

function topologyOf(screens: readonly ScreenInfo[]): string {
  return screens
    .map((s) => `${s.x},${s.y},${s.width}x${s.height},${s.primary ? 1 : 0}`)
    .sort()
    .join("|");
}

function updateScreenWidth(barId: string, screen: ScreenInfo) {
  const width = (dockVertical() ? screen.height : screen.width) / screen.scale;
  const room = roomOf(barId);
  if (width && Math.abs(room.screen - width) > 0.5) room.screen = width;
}

function buildSecondaryOptions(baseOptions: DockWindowOptions, barId: string, windowId: string, screen: ScreenInfo): DockWindowOptions {
  return {
    ...baseOptions,
    isPrimary: false,
    barId,
    windowId,
    targetScreen: { x: screen.x, y: screen.y },
    stripOverlap: windowOverlapPx(screen.scale),
    hideNativeTaskbar: false,
    hideSecondaryTaskbars: false,
  };
}

/** Disposes secondary-only mounted widgets once no secondary bar remains alive (with grace on transient disconnects). */
export function disposeOrphanSecondaryWidgets(immediate = true) {
  if (secondaryDocks.size > 0) {
    clearTimeout(orphanDisposeTimer);
    orphanDisposeTimer = undefined;
    return;
  }
  const run = () => {
    orphanDisposeTimer = undefined;
    if (secondaryDocks.size > 0) return;
    const mainIds = new Set(config.widgets.map((w) => w.id));
    for (const w of config.secondaryWidgets) {
      if (!mainIds.has(w.id)) disposeWidget(w.id);
    }
  };
  if (immediate || !multiMonitorActive()) {
    clearTimeout(orphanDisposeTimer);
    run();
    return;
  }
  if (!orphanDisposeTimer) orphanDisposeTimer = setTimeout(run, ORPHAN_DISPOSE_GRACE_MS);
}

function cleanupEntryResources(entry: SecondaryDockEntry) {
  entry.stopPresses?.();
  entry.stopAutoHide?.();
  entry.stopTrayRelease?.();
  entry.stopVolumeWheel?.();
  entry.stopWindowChange?.();
  entry.dock?.dispose();
  deleteBarRoom(entry.barId);
  disposeBarState(entry.barId);
  disposeAppBarState(entry.barId);
  disposeTrayBarState(entry.barId);
  disposePointerLight(entry.barId);
  delete secondaryScales[entry.key];
}

function disposeSecondaryDock(entry: SecondaryDockEntry, alreadyClosed = false) {
  const closing = deps?.isClosing() ?? true;
  cleanupEntryResources(entry);
  if (!closing) {
    syncAutoHideForDock();
    placeTrayOverDock();
  }
  if (alreadyClosed) return;
  const closed = entry.handle.closed
    .catch(() => undefined)
    .finally(() => {
      if (closingWindows.get(entry.windowId) === closed) closingWindows.delete(entry.windowId);
    });
  closingWindows.set(entry.windowId, closed);
  try {
    entry.handle.close();
  } catch {}
}

function scheduleRetry(key: string) {
  if (!deps || deps.isClosing() || !multiMonitorActive()) return;
  const attempt = (retryCounts.get(key) ?? 0) + 1;
  if (attempt > MAX_SECONDARY_RETRIES) {
    retryCounts.delete(key);
    exhaustedRetries.add(key);
    return;
  }
  retryCounts.set(key, attempt);
  clearTimeout(retryTimers.get(key));
  retryTimers.set(
    key,
    setTimeout(() => {
      retryTimers.delete(key);
      if (deps && !deps.isClosing() && multiMonitorActive()) syncSecondaryDocks(latestScreens);
    }, 1500),
  );
}

/** Updates maxFps on every live secondary bar window. */
export function setSecondaryMaxFps(fps: number | null) {
  for (const entry of secondaryDocks.values()) {
    try {
      entry.handle.setMaxFps(fps);
    } catch {}
  }
}

export function disposeAllSecondaryDocks() {
  clearTimeout(orphanDisposeTimer);
  orphanDisposeTimer = undefined;
  for (const timer of retryTimers.values()) clearTimeout(timer);
  retryTimers.clear();
  retryCounts.clear();
  exhaustedRetries.clear();
  for (const entry of secondaryDocks.values()) {
    cleanupEntryResources(entry);
    try {
      entry.handle.close();
    } catch {}
  }
  secondaryDocks.clear();
}

export function syncSecondaryDocks(screens: readonly ScreenInfo[] = latestScreens) {
  if (!deps) return;
  const d = deps;
  latestScreens = screens;
  const mmActive = multiMonitorActive();
  const topology = topologyOf(screens);
  const topologyChanged = !!lastTopology && topology !== lastTopology;
  const mmChanged = mmActive !== lastMultiMonitorActive;
  if (topologyChanged || mmChanged) exhaustedRetries.clear();
  lastTopology = topology;
  lastMultiMonitorActive = mmActive;
  if (topologyChanged) scheduleRefresh();

  const wanted = new Map<string, ScreenInfo>();
  if (mmActive && !d.isClosing()) {
    for (const s of screens) {
      if (!s.primary) wanted.set(`${s.x},${s.y}`, s);
    }
  }
  for (const key of [...retryCounts.keys()]) {
    if (!wanted.has(key)) {
      retryCounts.delete(key);
      exhaustedRetries.delete(key);
    }
  }
  for (const [key, timer] of [...retryTimers.entries()]) {
    if (!wanted.has(key)) {
      clearTimeout(timer);
      retryTimers.delete(key);
    }
  }
  for (const [key, entry] of [...secondaryDocks.entries()]) {
    if (!wanted.has(key)) {
      secondaryDocks.delete(key);
      disposeSecondaryDock(entry);
    }
  }
  if (secondaryDocks.size === 0) disposeOrphanSecondaryWidgets(false);

  const baseOptions = d.nativeOptions();
  for (const [key, screen] of wanted) {
    const existing = secondaryDocks.get(key);
    if (existing) {
      existing.screen = screen;
      if (secondaryScales[key] !== screen.scale) secondaryScales[key] = screen.scale;
      updateScreenWidth(existing.barId, screen);
      if (existing.dock) {
        const nextOpts = buildSecondaryOptions(baseOptions, existing.barId, existing.windowId, screen);
        const nextJson = JSON.stringify(nextOpts);
        if (nextJson !== existing.appliedOpts) {
          existing.appliedOpts = nextJson;
          existing.dock.update(nextOpts);
        }
      }
      continue;
    }
    if (exhaustedRetries.has(key) || retryTimers.has(key)) continue;
    const barId = `secondary:${key}`;
    const windowId = `dock-${barId}`;
    const pendingClose = closingWindows.get(windowId);
    if (pendingClose) {
      void pendingClose.then(() => {
        if (!d.isClosing() && multiMonitorActive()) syncSecondaryDocks(latestScreens);
      });
      continue;
    }
    secondaryScales[key] = screen.scale;
    let handle: AppHandle;
    const entryRef: { current?: SecondaryDockEntry } = {};
    try {
      handle = d.app.openWindow(
        () => (
          <DockView
            barId={barId}
            role="secondary"
            title={`${DOCK_TITLE} (${key})`}
            monitorOrigin={{ x: screen.x, y: screen.y }}
            monitorScale={secondaryScales[key] ?? screen.scale}
            onContextMenu={d.openBarMenu}
            onSize={(width, height) => {
              const cur = entryRef.current;
              if (!cur) return;
              if (cur.dock) cur.dock.setContentSize(width, height);
              else cur.pendingSize = [width, height];
            }}
          />
        ),
        // closeBehavior "exit" avoids invisible stuck windows if force-closed; onCloseRequest blocks user closes.
        { id: windowId, renderer: POPUP_RENDERER, pointerEvents: true, closeBehavior: "exit" },
      );
    } catch (error) {
      console.error(`[dock ${barId}]`, error);
      delete secondaryScales[key];
      scheduleRetry(key);
      continue;
    }
    const entry: SecondaryDockEntry = { key, barId, windowId, screen, handle };
    entryRef.current = entry;
    secondaryDocks.set(key, entry);
    updateScreenWidth(barId, screen);

    void entry.handle.closed
      .catch(() => undefined)
      .then(() => {
        if (secondaryDocks.get(key) !== entry) return;
        secondaryDocks.delete(key);
        disposeSecondaryDock(entry, true);
        d.getPrimaryDock()?.syncSecondaryTrays();
        disposeOrphanSecondaryWidgets(false);
        scheduleRefresh();
        if (!d.isClosing() && multiMonitorActive()) scheduleRetry(key);
      });

    void entry.handle.ready
      .then(() => {
        if (secondaryDocks.get(key) !== entry || d.isClosing()) return;
        try {
          entry.handle.setMaxFps(d.getMaxFps());
        } catch {}
        const attachOpts: DockWindowOptions = {
          ...buildSecondaryOptions(d.nativeOptions(), barId, windowId, entry.screen),
          onPlaced: () => {
            if (secondaryDocks.get(key) !== entry || d.isClosing()) return;
            clearTimeout(orphanDisposeTimer);
            orphanDisposeTimer = undefined;
            retryCounts.delete(key);
            exhaustedRetries.delete(key);
            entry.dock?.checkFullscreen();
            syncAutoHideForDock(entry.dock);
            placeTrayOverDock();
            scheduleRefresh();
          },
        };
        entry.appliedOpts = JSON.stringify(attachOpts);
        entry.dock = DockWindow.attachSecondary(entry.handle, attachOpts);
        entry.stopPresses = watchBarPresses(entry.handle);
        entry.stopAutoHide = d.registerAutoHideHandle(entry.handle);
        entry.stopTrayRelease = entry.handle.onEvent((event) => {
          if (event.type === "pointer" && event.phase === "up" && event.button === 2) releaseTrayIcon();
        });
        entry.stopVolumeWheel = watchBarVolumeWheel(entry.handle);
        entry.stopWindowChange = entry.handle.onWindowChange(({ change }) => {
          if (change === "move") placeTrayOverDock();
        });
        if (entry.pendingSize) entry.dock.setContentSize(...entry.pendingSize);
      })
      .catch((error) => {
        console.error(`[dock ${barId}]`, error);
        if (secondaryDocks.get(key) !== entry) return;
        secondaryDocks.delete(key);
        disposeSecondaryDock(entry);
        d.getPrimaryDock()?.syncSecondaryTrays();
        disposeOrphanSecondaryWidgets(false);
        scheduleRetry(key);
      });
  }
}
