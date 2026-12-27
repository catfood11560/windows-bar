import { store } from "@tarve/core";
import { config, newInstanceId, saveConfig, type WidgetInstance } from "../config";
import { currentBar, type BarRole } from "./bar-context";
import { pruneWidgets } from "../widgets/host";
import { getWidget } from "../widgets/registry";
import { inDockGroup } from "../widgets/magnify";
import { DockWindow } from "../native/dock-window";
import { placeTrayHost } from "../native/tray-host";
import { windowRect } from "../native/win32";
import { dockVertical } from "../services/taskbar-prefs";

export type BarTarget = BarRole;

/** Which bar the gallery's widget pages edit ("main" or "secondary"). */
export const barTarget = store({ value: "main" as BarTarget });

/** Returns the widget array for the given bar role. */
export function widgetsOf(role: BarTarget = "main"): WidgetInstance[] {
  return role === "secondary" ? config.secondaryWidgets : config.widgets;
}

/** Every widget id placed on either the main or secondary bars. */
export function allPlacedWidgetIds(): string[] {
  return [...config.widgets.map((w) => w.id), ...config.secondaryWidgets.map((w) => w.id)];
}

/** UI-only state shared by the dock and the gallery window. */
export const dockUi = store({
  editing: false,
  /** The dock has settled after starting (main.tsx): its first appearance fades and rises in. */
  shown: false,
  /** Auto-hide has put the dock away (dock/auto-hide.ts): it animates out, then its window is cloaked. */
  autoHidden: false,
});

/** The Start button and the apps, in the dock's view. */
export const DOCK_GROUP = "dock-group";
/** How far the dock is from its place, in logical px, and how long it takes there (glass/cover.tsx). */
export const barShift = store({ x: 0, y: 0, ms: 0 });
const shifted = (transform: string) => ({ transform, transition: { transform: { duration: barShift.ms, easing: "easeInOut" as const } } });
/** The bar moves off and on the screen's edge; its icons move along it. */
export const acrossShift = () => shifted(dockVertical() ? `translateX(${barShift.x}px)` : `translateY(${barShift.y}px)`);
export const alongShift = () => shifted(dockVertical() ? `translateY(${barShift.y}px)` : `translateX(${barShift.x}px)`);

/**
 * A widget being dragged to a new place (dock or gallery list), and the widget under it. `tile`:
 * the drag started on a clickable tile inside the widget (tileDragProps), whose node id is not the
 * widget's: drops then take the widget from `source`.
 */
export const widgetDrag = store({ source: "", over: "", tile: false, role: "main" as BarTarget });
export const WIDGET_DRAG = "widget:";

/**
 * Gives the dock's tray host the dock's bounds and, as its notification area, the box around the
 * dock's tray widgets (icons, status, language): with none, the dock's far end along its edge.
 */
export function placeTrayOverDock() {
  const hwnd = DockWindow.handle();
  if (!hwnd) return;
  const r = windowRect(hwnd);
  const primaryBar = { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top };
  const boxesOf = (list: readonly WidgetInstance[], barId: string) =>
    list
      .filter((w) => w.type.startsWith("tray"))
      .map((w) => DockWindow.nodeScreenRect(WIDGET_DRAG + w.id, barId))
      .filter((box) => !!box);
  const unionOf = (boxes: { x: number; y: number; width: number; height: number }[]) => {
    const left = Math.min(...boxes.map((b) => b.x));
    const top = Math.min(...boxes.map((b) => b.y));
    const right = Math.max(...boxes.map((b) => b.x + b.width));
    const bottom = Math.max(...boxes.map((b) => b.y + b.height));
    return { x: left, y: top, width: right - left, height: bottom - top };
  };
  const primaryBoxes = boxesOf(config.widgets, "primary");
  if (primaryBoxes.length) return placeTrayHost(primaryBar, unionOf(primaryBoxes));
  for (const dock of DockWindow.all()) {
    if (dock.isPrimary) continue;
    const secondaryBoxes = boxesOf(config.secondaryWidgets, dock.barId);
    if (!secondaryBoxes.length) continue;
    const sr = windowRect(dock.hwnd);
    return placeTrayHost({ x: sr.left, y: sr.top, width: sr.right - sr.left, height: sr.bottom - sr.top }, unionOf(secondaryBoxes));
  }
  const end = dockVertical()
    ? { x: primaryBar.x, y: primaryBar.y + primaryBar.height, width: primaryBar.width, height: 0 }
    : { x: primaryBar.x + primaryBar.width, y: primaryBar.y, width: 0, height: primaryBar.height };
  return placeTrayHost(primaryBar, end);
}

/** The widget a drag carries: from its own node's id, or the tile drag in progress. */
function draggedWidget(source: string, prefix: string, role: BarTarget): string | null {
  const list = widgetsOf(role);
  // First: a tile's node may be unnamed, and then its id derives from the slot's ("widget:<id>/0" or "widget:<id>/c").
  if (prefix === WIDGET_DRAG && widgetDrag.tile && widgetDrag.source && widgetDrag.role === role) return widgetDrag.source;
  if (!source.startsWith(prefix)) return null;
  const id = source.slice(prefix.length);
  return widgetDrag.role === role && list.some((w) => w.id === id) ? id : null;
}

/** Resolves the bar role for a dock hit, falling back only when no dock is known. */
export function resolveBarRoleForDock(dock: { isPrimary: boolean } | null | undefined, fallback: BarTarget): BarTarget {
  return dock ? (dock.isPrimary ? "main" : "secondary") : fallback;
}

/**
 * Drag props for a clickable tile in the dock (widgets/ui.tsx Tile): a drag only starts from the
 * pressed node, and a widget's tile takes the press, so without these the widget moved only while
 * the widgets window covered it (edit mode). The widget is the one whose slot is under the pointer.
 * A plain click stays a click: a press becomes a drag only past 4 px.
 */
export function tileDragProps() {
  const renderedRole = currentBar().role;
  return {
    draggable: true,
    onDragStart: (at: { x: number; y: number }) => {
      const dock = DockWindow.forPoint();
      const role = resolveBarRoleForDock(dock, renderedRole);
      const list = widgetsOf(role);
      const node = DockWindow.nodeAt(list.map((w) => WIDGET_DRAG + w.id), at.x, at.y, dock?.barId);
      const hit = node ? node.slice(WIDGET_DRAG.length) : null;
      if (!hit || inDockGroup(hit, list)) return;
      widgetDrag.source = hit;
      widgetDrag.role = role;
      widgetDrag.tile = true;
    },
    onDragEnd: () => {
      widgetDrag.source = "";
      widgetDrag.over = "";
      widgetDrag.tile = false;
    },
  };
}

/** Puts widget `id` where `targetId` is: after it when moving right, before it when moving left. */
export function moveWidgetTo(id: string, targetId: string, role: BarTarget = "main") {
  if (id === targetId) return;
  const list = widgetsOf(role);
  const from = list.findIndex((w) => w.id === id);
  const to = list.findIndex((w) => w.id === targetId);
  if (from < 0 || to < 0) return;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item!);
  saveConfig();
}

/** Drag-and-drop props for one widget in a reorderable list (the dock, or the gallery's with its own prefix). */
export function widgetDragProps(id: string, prefix = WIDGET_DRAG, role: BarTarget = "main") {
  return {
    id: prefix + id,
    draggable: true,
    dropTarget: true,
    onDragStart: () => {
      widgetDrag.source = id;
      widgetDrag.role = role;
    },
    onDragEnter: (source: string) => {
      if (draggedWidget(source, prefix, role)) widgetDrag.over = id;
    },
    onDragLeave: () => {
      if (widgetDrag.over === id) widgetDrag.over = "";
    },
    onDrop: (event: { source: string }) => {
      const dragged = draggedWidget(event.source, prefix, role);
      if (dragged) moveWidgetTo(dragged, id, role);
    },
    onDragEnd: () => {
      widgetDrag.source = "";
      widgetDrag.over = "";
    },
  };
}

/** Which side of widget `id` the dragged one will land on, or null when it is not the drop target. */
export function dropSide(id: string, role: BarTarget = "main"): "left" | "right" | null {
  if (!widgetDrag.source || widgetDrag.role !== role || widgetDrag.over !== id || widgetDrag.source === id) return null;
  const list = widgetsOf(role);
  const from = list.findIndex((w) => w.id === widgetDrag.source);
  const to = list.findIndex((w) => w.id === id);
  return from < to ? "right" : "left";
}

export function addWidget(type: string, role: BarTarget = "main") {
  const definition = getWidget(type);
  if (!definition) return;
  const mine = widgetsOf(role);
  const other = widgetsOf(role === "main" ? "secondary" : "main");
  const shared = other.find((w) => w.type === type && !mine.some((m) => m.id === w.id));
  if (shared) {
    mine.push({ id: shared.id, type: shared.type, config: shared.config });
  } else {
    mine.push({ id: newInstanceId(type), type, config: structuredClone(definition.defaultConfig) as Record<string, unknown> });
  }
  saveConfig();
}

export function removeWidget(id: string, role: BarTarget = "main") {
  const list = widgetsOf(role);
  const index = list.findIndex((w) => w.id === id);
  if (index < 0) return;
  list.splice(index, 1);
  pruneWidgets(allPlacedWidgetIds());
  saveConfig();
}

export function moveWidget(id: string, delta: number, role: BarTarget = "main") {
  const list = widgetsOf(role);
  const index = list.findIndex((w) => w.id === id);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= list.length) return;
  const [item] = list.splice(index, 1);
  list.splice(target, 0, item!);
  saveConfig();
}
/**
 * Puts widget `id` on one side of the Start + Apps group, right beside it: dropped on the empty
 * part of a side of the full bar, where no widget is there to drop it on. With no group, at the end.
 */
export function moveWidgetToSide(id: string, side: "before" | "after", role: BarTarget = "main") {
  const list = widgetsOf(role);
  const from = list.findIndex((w) => w.id === id);
  if (from < 0) return;
  const [item] = list.splice(from, 1);
  const group = list.flatMap((w, i) => (inDockGroup(w.id, list) ? [i] : []));
  const at = !group.length ? list.length : side === "before" ? group[0]! : group[group.length - 1]! + 1;
  list.splice(at, 0, item!);
  if (at !== from) saveConfig();
}
/** Drop-target props for an empty side of the full bar (`side:before` / `side:after` in widgetDrag.over). */
export function sideDropProps(side: "before" | "after", role: BarTarget = "main") {
  const key = `side:${side}`;
  return {
    dropTarget: true,
    onDragEnter: (source: string) => {
      if (draggedWidget(source, WIDGET_DRAG, role)) widgetDrag.over = key;
    },
    onDragLeave: () => {
      if (widgetDrag.over === key) widgetDrag.over = "";
    },
    onDrop: (event: { source: string }) => {
      if (widgetDrag.over === key) widgetDrag.over = "";
      const dragged = draggedWidget(event.source, WIDGET_DRAG, role);
      if (dragged) moveWidgetToSide(dragged, side, role);
    },
  };
}
