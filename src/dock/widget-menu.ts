import { DockWindow } from "../native/dock-window";
import { glyph, showDockMenu, updateDockMenu, type DockMenuItem, type DockMenuSpec } from "../menu/dock-menu";
import { withIcons } from "../services/icons";
import type { MountedWidget } from "../widgets/host";
import { editWidgetSettings } from "../widgets/settings";

import { barTarget, widgetsOf, type BarTarget } from "./state";
import { t } from "../i18n";
let openGallery: () => void = () => {};
let menuSeq = 0;

/** main.tsx hands over how to open the widget gallery. */
export function setGalleryOpener(open: () => void) {
  openGallery = open;
}

function resolveWidgetRole(id: string, role?: BarTarget): BarTarget | undefined {
  if (role) return role;
  const cursorRole: BarTarget | undefined = DockWindow.forPoint() ? (DockWindow.forPoint()!.isPrimary ? "main" : "secondary") : undefined;
  if (cursorRole && widgetsOf(cursorRole).some((w) => w.id === id)) return cursorRole;
  if (widgetsOf("main").some((w) => w.id === id)) return "main";
  if (widgetsOf("secondary").some((w) => w.id === id)) return "secondary";
  return undefined;
}

/** Opens the gallery with this widget's settings popup. */
export function openWidgetSettings(id: string, role?: BarTarget) {
  const resolved = resolveWidgetRole(id, role);
  if (resolved) barTarget.value = resolved;
  editWidgetSettings(id);
  openGallery();
}

/**
 * Right-click on a widget: its own actions and a link to its options when it has any. Options,
 * ordering and removing stay in the settings app and in dragging, as Windows keeps a context menu
 * to actions; a widget with neither opens no menu.
 */
export function openWidgetMenu(widget: MountedWidget, role?: BarTarget, barId = "primary") {
  const { definition, instance } = widget;
  const id = `widget:${barId}:${instance.id}:${++menuSeq}`;
  // A widget's own items may show shell icons (recent files, its apps): built again as they arrive.
  const spec = (): DockMenuSpec =>
    withIcons(() => {
      const own = definition.menu?.({ state: widget.state, ctx: widget.ctx }) ?? [];
      const configure: DockMenuItem[][] = definition.settings?.length
        ? [[{ label: t("dock.widgetMenu.widgetSettings"), icon: glyph.settings, onSelect: () => openWidgetSettings(instance.id, role) }]]
        : [];
      return { id, title: definition.name, sections: [...own, ...configure] };
    }, () => updateDockMenu(id, spec));
  const first = spec();
  if (!first.sections.some((section) => section.length)) return;
  showDockMenu(first);
}
