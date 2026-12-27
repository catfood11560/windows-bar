import { config, type WidgetInstance } from "../config";
import { systemScale } from "../native/shell-icon";

export type BarRole = "main" | "secondary";

export interface BarContext {
  barId: string;
  role: BarRole;
  widgets: WidgetInstance[];
  /** Physical origin key of the monitor ("x,y"), or null if unknown. */
  monitorKey: string | null;
  /** Physical pixels per logical pixel on this bar's monitor. */
  scale: number;
}

let current: BarContext = {
  barId: "primary",
  role: "main",
  widgets: config.widgets,
  monitorKey: "0,0",
  scale: 1,
};

/** Sets the bar being rendered synchronously (mirrors widgets/form.ts). */
export function setCurrentBar(ctx: BarContext) {
  current = ctx;
}

/** Resets bar context to the primary bar (used by gallery and popup views before rendering). */
export function resetCurrentBar() {
  current = {
    barId: "primary",
    role: "main",
    widgets: config.widgets,
    monitorKey: "0,0",
    scale: systemScale(),
  };
}

/** The bar currently being rendered. */
export function currentBar(): BarContext {
  return current;
}
