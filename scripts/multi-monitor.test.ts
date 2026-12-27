import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function runWithConfig(saved: Record<string, unknown> | null, code: string) {
  const appData = mkdtempSync(join(tmpdir(), "windowsbar-mm-"));
  try {
    mkdirSync(join(appData, "windows-bar"));
    if (saved) writeFileSync(join(appData, "windows-bar", "config.json"), JSON.stringify(saved));
    const result = Bun.spawnSync([process.execPath, "-e", code], {
      cwd: repoRoot,
      env: { ...process.env, APPDATA: appData },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    if (result.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(result.stderr) || `exit ${result.exitCode}`);
    }
    return JSON.parse(new TextDecoder().decode(result.stdout));
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
}

test("defaultConfig uses multiMonitor 'system' and links shared default widgets", () => {
  const data = runWithConfig(
    null,
    `import { toRaw } from "@tarve/core";
     import { defaultConfig } from "./src/config.ts";
     const d = defaultConfig();
     const mApps = d.widgets.find(w => w.type === "apps");
     const sApps = d.secondaryWidgets.find(w => w.type === "apps");
     const mStart = d.widgets.find(w => w.type === "start");
     const sStart = d.secondaryWidgets.find(w => w.type === "start");
     console.log(JSON.stringify({
       multiMonitor: d.multiMonitor,
       secondaryTypes: d.secondaryWidgets.map(w => w.type),
       appsLinked: mApps.id === sApps.id && toRaw(mApps.config) === toRaw(sApps.config),
       startLinked: mStart.id === sStart.id && toRaw(mStart.config) === toRaw(sStart.config),
     }));
     process.exit(0);`,
  );
  expect(data.multiMonitor).toBe("system");
  expect(data.secondaryTypes).toEqual(["start", "apps", "clocks-clock"]);
  expect(data.appsLinked).toBe(true);
  expect(data.startLinked).toBe(true);
}, 30_000);

test("normalizeMultiMonitor migrates legacy booleans and multiMonitorActive matches truth table", () => {
  const data = runWithConfig(
    { version: 2, multiMonitor: true, widgets: [{ id: "custom-1", type: "start", config: {} }] },
    `import { config, normalizeMultiMonitor } from "./src/config.ts";
     import { multiMonitorActive, taskbarPrefs } from "./src/services/taskbar-prefs.ts";
     const table = {};
     for (const mode of ["system", "all", "primary"]) {
       for (const mm of [false, true]) {
         config.multiMonitor = mode;
         taskbarPrefs.mmEnabled = mm;
         table[mode + ":" + mm] = multiMonitorActive();
       }
     }
     console.log(JSON.stringify({
       normTrue: normalizeMultiMonitor(true),
       normFalse: normalizeMultiMonitor(false),
       normInvalid: normalizeMultiMonitor("bogus"),
       normSystem: normalizeMultiMonitor("system"),
       table,
     }));
     process.exit(0);`,
  );
  expect(data.normTrue).toBe("all");
  expect(data.normFalse).toBe("primary");
  expect(data.normInvalid).toBe("system");
  expect(data.normSystem).toBe("system");
  expect(data.table).toEqual({
    "system:false": false,
    "system:true": true,
    "all:false": true,
    "all:true": true,
    "primary:false": false,
    "primary:true": false,
  });
}, 30_000);

test("sanitizeWidgets and linkSharedWidgets validate entries, migrate legacy sub-* IDs, and keep multi-instance widgets distinct", () => {
  const data = runWithConfig(
    {
      version: 2,
      widgets: [
        null,
        { id: "", type: "apps", config: {} },
        { id: "preview:clock", type: "clocks-clock", config: {} },
        { id: "apps-main", type: "apps", config: { order: ["a", "b"], dockPins: [{ key: "k", path: "p", program: "p", name: "N" }] } },
        { id: "apps-main", type: "apps", config: { order: ["dup"] } },
        { id: "clock-a", type: "clocks-clock", config: { showSeconds: true } },
        { id: "clock-b", type: "clocks-clock", config: { showSeconds: false } },
        { id: "clash-1", type: "start", config: { look: "tile" } },
      ],
      secondaryWidgets: [
        { id: "sub-apps-1", type: "apps", config: { order: ["old"], extraKey: 42 } },
        { id: "sub-clock-1", type: "clocks-clock", config: { showSeconds: false } },
        { id: "clash-1", type: "system", config: {} },
        { id: "bad-cfg", type: "weather-media-weather", config: ["not-object"] },
      ],
    },
    `import { toRaw } from "@tarve/core";
     import { config } from "./src/config.ts";
     const mApps = config.widgets.find(w => w.type === "apps");
     const sApps = config.secondaryWidgets.find(w => w.type === "apps");
     const mClockA = config.widgets.find(w => w.id === "clock-a");
     const mClockB = config.widgets.find(w => w.id === "clock-b");
     const sClock = config.secondaryWidgets.find(w => w.type === "clocks-clock");
     const mClash = config.widgets.find(w => w.type === "start");
     const sClash = config.secondaryWidgets.find(w => w.type === "system");
     const sBadCfg = config.secondaryWidgets.find(w => w.id === "bad-cfg");
     // Live mutation via secondary reflects on main immediately
     sApps.config.order = ["b", "a"];
     console.log(JSON.stringify({
       mainIds: config.widgets.map(w => w.id),
       sAppsId: sApps.id,
       appsSharedRef: toRaw(mApps.config) === toRaw(sApps.config),
       mainOrderAfterSubEdit: mApps.config.order,
       mainPinsPreserved: mApps.config.dockPins.length,
       mergedExtraKey: mApps.config.extraKey,
       sClockId: sClock.id,
       clockBStillDistinct: mClockA.id !== mClockB.id && mClockB.config.showSeconds === false && sClock.config.showSeconds === true,
       clashReIdd: mClash.id !== sClash.id,
       badCfgNormalized: sBadCfg.config,
     }));
     process.exit(0);`,
  );
  expect(data.mainIds).toEqual(["apps-main", "clock-a", "clock-b", "clash-1"]);
  expect(data.sAppsId).toBe("apps-main");
  expect(data.appsSharedRef).toBe(true);
  expect(data.mainOrderAfterSubEdit).toEqual(["b", "a"]);
  expect(data.mainPinsPreserved).toBe(1);
  expect(data.mergedExtraKey).toBe(42);
  expect(data.sClockId).toBe("clock-a");
  expect(data.clockBStillDistinct).toBe(true);
  expect(data.clashReIdd).toBe(true);
  expect(data.badCfgNormalized).toEqual({});
}, 30_000);

test("addWidget links matching widget across bars and removeWidget preserves the other bar", () => {
  const data = runWithConfig(
    {
      version: 2,
      widgets: [{ id: "m1", type: "start", config: {} }, { id: "m2", type: "apps", config: { order: ["x", "y"] } }],
      secondaryWidgets: [{ id: "s1", type: "clocks-clock", config: {} }],
    },
    `import "./src/widgets/builtin/index.ts";
     import { toRaw } from "@tarve/core";
     import { config } from "./src/config.ts";
     import { addWidget, moveWidget, moveWidgetTo, removeWidget } from "./src/dock/state.ts";
     addWidget("apps", "secondary");
     const sApps = config.secondaryWidgets.find(w => w.type === "apps");
     const mApps = config.widgets.find(w => w.type === "apps");
     addWidget("system", "secondary");
     const addedId = config.secondaryWidgets.at(-1).id;
     moveWidget(addedId, -1, "secondary");
     const afterMove = config.secondaryWidgets.map(w => w.id);
     moveWidgetTo("s1", "m2", "secondary");
     const afterMoveTo = config.secondaryWidgets.map(w => w.id);
     removeWidget("m2", "secondary");
     console.log(JSON.stringify({
       linkedId: sApps.id,
       linkedRef: toRaw(sApps.config) === toRaw(mApps.config),
       afterMove,
       afterMoveTo,
       mainStillHasApps: config.widgets.some(w => w.id === "m2"),
       secondaryAfterRemove: config.secondaryWidgets.map(w => w.id),
     }));
     process.exit(0);`,
  );
  expect(data.linkedId).toBe("m2");
  expect(data.linkedRef).toBe(true);
  expect(data.afterMove[0]).toBe("s1");
  expect(data.mainStillHasApps).toBe(true);
  expect(data.secondaryAfterRemove).not.toContain("m2");
}, 30_000);

test("appsForBar isolates windows by monitor across MMTaskbarMode 0/1/2 and rescues orphans in Mode 2", () => {
  const data = runWithConfig(
    { version: 2, multiMonitor: "all", widgets: [], secondaryWidgets: [] },
    `import { config } from "./src/config.ts";
     import { taskbarPrefs } from "./src/services/taskbar-prefs.ts";
     import { appForBar, appsForBar, desktop, filterTargetWindows } from "./src/services/windows.ts";
     desktop.apps = [{
       key: "app-a",
       exe: "C:\\\\app.exe",
       program: "c:\\\\app.exe",
       explicitId: false,
       name: "App A",
       windows: [
         { hwnd: 101, title: "Main", minimized: false, monitor: "0,0" },
         { hwnd: 102, title: "Sec1", minimized: false, monitor: "1,1080" },
         { hwnd: 103, title: "Sec2", minimized: false, monitor: "1920,0" },
       ],
       recent: [103, 102, 101],
     }];
     const hwnds = (list) => list[0]?.windows.map((w) => Number(w.hwnd)) ?? [];
     const bothLive = new Set(["1,1080", "1920,0"]);
     const onlySec1 = new Set(["1,1080"]);
     taskbarPrefs.mmMode = 0;
     const mode0Main = hwnds(appsForBar("main", "0,0", bothLive));
     const mode0Sec = hwnds(appsForBar("secondary", "1,1080", bothLive));
     taskbarPrefs.mmMode = 1;
     const mode1Main = hwnds(appsForBar("main", "0,0", bothLive));
     const mode1Sec = hwnds(appsForBar("secondary", "1,1080", bothLive));
     taskbarPrefs.mmMode = 2;
     const mode2MainAllLive = hwnds(appsForBar("main", "0,0", bothLive));
     const mode2MainRescuesOrphan = hwnds(appsForBar("main", "0,0", onlySec1));
     const mode2Sec1 = hwnds(appsForBar("secondary", "1,1080", bothLive));
     const mode2Sec2 = hwnds(appsForBar("secondary", "1920,0", bothLive));
     const scopedApp = appForBar("app-a", { role: "secondary", monitorKey: "1,1080", barId: "secondary:1,1080" });
     const filtered = filterTargetWindows(desktop.apps[0], [102]).map((w) => Number(w.hwnd));
     const filteredMiss = filterTargetWindows(desktop.apps[0], [999]).map((w) => Number(w.hwnd));
     config.multiMonitor = "primary";
     const disabledMm = hwnds(appsForBar("secondary", "1,1080", bothLive));
     console.log(JSON.stringify({
       mode0Main, mode0Sec, mode1Main, mode1Sec,
       mode2MainAllLive, mode2MainRescuesOrphan, mode2Sec1, mode2Sec2,
       scopedWins: scopedApp?.windows.map((w) => Number(w.hwnd)),
       scopedRecent: scopedApp?.recent.map(Number),
       filtered, filteredMiss, disabledMm,
     }));
     process.exit(0);`,
  );
  expect(data.mode0Main).toEqual([101, 102, 103]);
  expect(data.mode0Sec).toEqual([101, 102, 103]);
  expect(data.mode1Main).toEqual([101, 102, 103]);
  expect(data.mode1Sec).toEqual([102]);
  expect(data.mode2MainAllLive).toEqual([101]);
  expect(data.mode2MainRescuesOrphan).toEqual([101, 103]);
  expect(data.mode2Sec1).toEqual([102]);
  expect(data.mode2Sec2).toEqual([103]);
  expect(data.scopedWins).toEqual([102]);
  expect(data.scopedRecent).toEqual([102]);
  expect(data.filtered).toEqual([102]);
  expect(data.filteredMiss).toEqual([]);
  expect(data.disabledMm).toEqual([101, 102, 103]);
}, 30_000);

test("reorderKeys preserves other-monitor apps order, inserts new keys in place, and preserves visible keys at 200 cap", () => {
  const data = runWithConfig(
    { version: 2, widgets: [], secondaryWidgets: [] },
    `import { reorderKeys } from "./src/widgets/builtin/apps.tsx";
     const fullOld = Array.from({ length: 200 }, (_, i) => "old-" + i);
     const capped = reorderKeys(["old-0", "new-app", "old-1"], fullOld, "new-app", "old-1");
     console.log(JSON.stringify({
       forward: reorderKeys(["A", "C"], ["A", "B", "C", "D"], "A", "C"),
       backward: reorderKeys(["A", "C"], ["A", "B", "C", "D"], "C", "A"),
       insertNew: reorderKeys(["A", "X", "B", "Y"], ["A", "B"], "X", "B"),
       noop: reorderKeys(["A", "B"], ["A", "B", "C"], "A", "A"),
       cappedLen: capped.length,
       cappedHasNew: capped.includes("new-app"),
       cappedHasVisible: capped.includes("old-0") && capped.includes("old-1"),
       cappedDroppedTail: !capped.includes("old-199"),
     }));
     process.exit(0);`,
  );
  expect(data.forward).toEqual(["B", "C", "A", "D"]);
  expect(data.backward).toEqual(["C", "A", "B", "D"]);
  expect(data.insertNew).toEqual(["A", "B", "X", "Y"]);
  expect(data.noop).toEqual(["A", "B", "C"]);
  expect(data.cappedLen).toBe(200);
  expect(data.cappedHasNew).toBe(true);
  expect(data.cappedHasVisible).toBe(true);
  expect(data.cappedDroppedTail).toBe(true);
}, 30_000);

test("migrated widgetsLinked config keeps distinct same-type instances separate after cross-deletion reload", () => {
  const data = runWithConfig(
    {
      version: 2,
      widgetsLinked: true,
      widgets: [{ id: "notes-b", type: "productivity-notes", config: { notes: "Main B" } }],
      secondaryWidgets: [{ id: "notes-a", type: "productivity-notes", config: { notes: "Sub A" } }],
    },
    `import { config } from "./src/config.ts";
     console.log(JSON.stringify({
       main: config.widgets,
       secondary: config.secondaryWidgets,
       widgetsLinked: config.widgetsLinked,
     }));
     process.exit(0);`,
  );
  expect(data.widgetsLinked).toBe(true);
  expect(data.main).toEqual([{ id: "notes-b", type: "productivity-notes", config: { notes: "Main B" } }]);
  expect(data.secondary).toEqual([{ id: "notes-a", type: "productivity-notes", config: { notes: "Sub A" } }]);
}, 30_000);

test("endTask skips unknown exe paths and aborts when shared-PID scope expanded since menu open", () => {
  const data = runWithConfig(
    { version: 2, multiMonitor: "all", widgets: [], secondaryWidgets: [] },
    `import { mock } from "bun:test";
     const actual = await import("./src/native/win32.ts");
     const killed = [];
     let secondWindowOpen = false;
     mock.module("./src/native/win32.ts", () => ({
       ...actual,
       listTaskbarWindows: () => [
         { hwnd: 10, title: "App A", pid: 500, exe: "C:\\\\app.exe", minimized: false },
         ...(secondWindowOpen ? [{ hwnd: 20, title: "App B", pid: 500, exe: "C:\\\\app.exe", minimized: false }] : []),
         { hwnd: 30, title: "Unknown", pid: 600, exe: "C:\\\\unknown.exe", minimized: false },
       ],
       isWindowVisible: () => true,
       cloakedOff: () => false,
       isMinimized: () => false,
       appProcessOf: (h) => (h === 30 ? 600 : 500),
       exePathOf: (pid) => (pid === 500 ? "C:\\\\app.exe" : ""),
       terminateProcess: (pid) => { killed.push(pid); return true; },
     }));
     const { endTask, refreshWindows } = await import("./src/services/windows.ts");
     refreshWindows();
     // Unknown exe path (pid 600) must never be terminated.
     const unknownOk = endTask("c:\\\\unknown.exe", [30], false);
     // Window 20 shares pid 500 and opened after the menu reported expectedAffectsOthers=false.
     secondWindowOpen = true;
     const abortedExpanded = endTask("c:\\\\app.exe", [10], false);
     const allowedExpanded = endTask("c:\\\\app.exe", [10], true);
     console.log(JSON.stringify({ unknownOk, abortedExpanded, allowedExpanded, killed }));
     process.exit(0);`,
  );
  expect(data.unknownOk).toBe(true);
  expect(data.abortedExpanded).toBe(false);
  expect(data.allowedExpanded).toBe(true);
  expect(data.killed).toEqual([500]);
}, 30_000);

test("endTaskAffectsOtherMonitors checks unfiltered lastListed windows when multiMonitor='primary' and mmMode=2", () => {
  const data = runWithConfig(
    { version: 2, multiMonitor: "primary", widgets: [], secondaryWidgets: [] },
    `import { mock } from "bun:test";
     const actual = await import("./src/native/win32.ts");
     mock.module("./src/native/win32.ts", () => ({
       ...actual,
       listTaskbarWindows: () => [
         { hwnd: 101, title: "Primary Win", pid: 700, exe: "C:\\\\shared.exe", minimized: false },
         { hwnd: 102, title: "Other Mon Win", pid: 700, exe: "C:\\\\shared.exe", minimized: false },
       ],
       monitorOf: (h) => ({
         monitor: h === 101 ? { left: 0, top: 0, right: 1920, bottom: 1080 } : { left: 1920, top: 0, right: 3840, bottom: 1080 },
         work: { left: 0, top: 0, right: 1920, bottom: 1080 },
       }),
       isWindowVisible: () => true,
       cloakedOff: () => false,
       isMinimized: () => false,
       appProcessOf: () => 700,
       exePathOf: () => "C:\\\\shared.exe",
     }));
     const { taskbarPrefs } = await import("./src/services/taskbar-prefs.ts");
     const { desktop, endTaskAffectsOtherMonitors, refreshWindows } = await import("./src/services/windows.ts");
     const { windowPid } = await import("./src/native/win32.ts");
     taskbarPrefs.mmEnabled = true;
     taskbarPrefs.mmMode = 2;
     refreshWindows();
     console.log(JSON.stringify({
       listedCount: desktop.apps[0]?.windows.length ?? 0,
       affectsOther: endTaskAffectsOtherMonitors("c:\\\\shared.exe", [101]),
       nullPid: windowPid(0),
     }));
     process.exit(0);`,
  );
  expect(data.listedCount).toBe(1);
  expect(data.affectsOther).toBe(true);
  expect(data.nullPid).toBe(0);
}, 30_000);

test("resolveBarRoleForDock prefers actual dock identity and widgetDragProps uses raw instanceId", () => {
  const data = runWithConfig(
    {
      version: 2,
      widgets: [{ id: "w1", type: "start", config: {} }, { id: "w2", type: "apps", config: {} }],
      secondaryWidgets: [{ id: "s1", type: "clocks-clock", config: {} }, { id: "s2", type: "system", config: {} }],
    },
    `import { config } from "./src/config.ts";
     import { resolveBarRoleForDock, widgetDragProps } from "./src/dock/state.ts";
     const scopedTarget = widgetDragProps("primary:w2", undefined, "main");
     const mainSrc = widgetDragProps("w1", undefined, "main");
     mainSrc.onDragStart();
     scopedTarget.onDrop({ source: "widget:w1" });
     const afterScopedDrop = config.widgets.map((w) => w.id);
     mainSrc.onDragEnd();
     const rawTarget = widgetDragProps("w2", undefined, "main");
     mainSrc.onDragStart();
     rawTarget.onDrop({ source: "widget:w1" });
     const afterRawDrop = config.widgets.map((w) => w.id);
     mainSrc.onDragEnd();
     const subSrc = widgetDragProps("s1", undefined, "secondary");
     const subTarget = widgetDragProps("s2", undefined, "secondary");
     subSrc.onDragStart();
     subTarget.onDrop({ source: "widget:s1" });
     const afterSubDrop = config.secondaryWidgets.map((w) => w.id);
     console.log(JSON.stringify({
       primaryOverStaleSecondary: resolveBarRoleForDock({ isPrimary: true }, "secondary"),
       secondaryOverStaleMain: resolveBarRoleForDock({ isPrimary: false }, "main"),
       missingFallsBackMain: resolveBarRoleForDock(null, "main"),
       afterScopedDrop,
       afterRawDrop,
       afterSubDrop,
     }));
     process.exit(0);`,
  );
  expect(data.primaryOverStaleSecondary).toBe("main");
  expect(data.secondaryOverStaleMain).toBe("secondary");
  expect(data.missingFallsBackMain).toBe("main");
  expect(data.afterScopedDrop).toEqual(["w1", "w2"]);
  expect(data.afterRawDrop).toEqual(["w2", "w1"]);
  expect(data.afterSubDrop).toEqual(["s2", "s1"]);
}, 30_000);

test("windowsPoller shares config listener and skips unrelated config saves", () => {
  const data = runWithConfig(
    { version: 2, multiMonitor: "all", widgets: [], secondaryWidgets: [] },
    `import { mock } from "bun:test";
     const actual = await import("./src/native/win32.ts");
     let listCalls = 0;
     mock.module("./src/native/win32.ts", () => ({
       ...actual,
       listTaskbarWindows: () => {
         listCalls++;
         return [];
       },
     }));
     const { config, saveConfig } = await import("./src/config.ts");
     const { windowsPoller } = await import("./src/services/windows.ts");
     const release1 = windowsPoller.acquire();
     const release2 = windowsPoller.acquire();
     const afterAcquire = listCalls;
     config.opacity = 0.5;
     saveConfig();
     await new Promise((r) => setTimeout(r, 60));
     const afterUnrelated = listCalls;
     config.multiMonitor = "primary";
     saveConfig();
     await new Promise((r) => setTimeout(r, 60));
     const afterMultiMonitorToggle = listCalls;
     release1();
     release2();
     console.log(JSON.stringify({ afterAcquire, afterUnrelated, afterMultiMonitorToggle }));
     process.exit(0);`,
  );
  expect(data.afterAcquire).toBe(1);
  expect(data.afterUnrelated).toBe(1);
  expect(data.afterMultiMonitorToggle).toBe(2);
}, 30_000);

test("restore-taskbar.ps1 parses cleanly in PowerShell 5.1 and parses JSON/legacy metadata", () => {
  const psPath = join(repoRoot, "scripts", "restore-taskbar.ps1");
  const tmpDir = mkdtempSync(join(tmpdir(), "windowsbar-ps-"));
  try {
    const jsonFile = join(tmpDir, "hwnds.json");
    writeFileSync(jsonFile, JSON.stringify({ hwnds: [1001, "999999999999999999999999", 2002], secondaryMonitors: ["1,1080"] }));
    const result = Bun.spawnSync(
      [
        "powershell.exe",
        "-NoProfile",
        "-Command",
        `$errs = $null; [System.Management.Automation.Language.Parser]::ParseFile('${psPath.replace(/'/g, "''")}', [ref]$null, [ref]$errs) | Out-Null; if ($errs) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 }; ` +
        `$raw = [IO.File]::ReadAllText('${jsonFile.replace(/'/g, "''")}').Trim(); $json = $raw | ConvertFrom-Json; ` +
        `$hs = New-Object 'System.Collections.Generic.HashSet[long]'; foreach ($e in $json.hwnds) { $v = [long]0; if ([Int64]::TryParse([string]$e, [ref]$v) -and $v -gt 0) { [void]$hs.Add($v) } }; ` +
        `@{ count = $hs.Count; sec = @($json.secondaryMonitors) } | ConvertTo-Json -Compress`,
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 15_000 },
    );
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(new TextDecoder().decode(result.stdout));
    expect(parsed.count).toBe(2);
    expect(parsed.sec).toEqual(["1,1080"]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}, 20_000);
