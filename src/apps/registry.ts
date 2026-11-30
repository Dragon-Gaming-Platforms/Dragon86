/**
 * App registry — wires apps to windows and to file types.
 *
 * Opening a file is no longer "is it text?": the file's extension is looked
 * up in core/filetypes.ts, which knows the built-ins, the installed apps that
 * claim the type, and the user's choice of default. An app that claims a type
 * is handed the path as `?file=<path>` so it can open it; the built-ins get
 * it directly.
 */

import type { Win, WindowManager } from "../core/wm";
import * as vfs from "../core/vfs";
import { openFiles } from "./files";

import { openPlainEditor } from "./plain-editor";
import { openTerminal, type TerminalOptions } from "./terminal";
import { openSettings } from "./settings";
import { openStore } from "./store";
import { openViewer } from "./viewer";
import { engineForViewer, openEngineViewer } from "./engine-viewer";
import { appIdFromShortcut } from "../core/app-shortcuts";
import { IFRAME_APPS, openIframeApp, type IframeAppDef } from "./iframe-app";
import { getFsApps, loadFsApps, registerAdHocApp } from "../core/fs-apps";
import {
  BUILTIN,
  defaultFor,
  extOf,
  loadDefaults,
  openersFor,
  openerById,
  isTextExt,
} from "../core/filetypes";
import { logInfo, logWarn } from "../core/log";
import { TRASH, unlockTrash } from "../core/trash";

export function createLauncher(wm: WindowManager) {
  let apiScramjetWindow: Win | null = null;
  function openFilesAt(path?: string): void {
    const win = wm.create({
      title: "Files",
      icon: "folder",
      width: 860,
      height: 540,
      session: { appId: "files" },
    });
    openFiles(win, path ?? vfs.HOME, {
      openFile: (p) => openFile(p),
      openWith: (p, id) => openWith(p, id),
      openTrash: () => void openTrash(),
      openStore: () => openStoreAt(),
    });
  }

  function openEditorAt(path?: string): void {
    const win = wm.create({
      title: "Text Editor",
      icon: "editor",
      width: 720,
      height: 500,
    });
    openPlainEditor(win, path ?? null);
  }

  function openTerminalAt(options: TerminalOptions = {}): void {
    const win = wm.create({
      title: options.run ? "Terminal — PS2 recompiler" : "Terminal",
      icon: "terminal",
      width: 760,
      height: 480,
    });
    openTerminal(win, options);
  }

  /** Print a shell script locally after the guest boots; never send or execute it. */
  async function openScriptInTerminal(path: string): Promise<void> {
    let text = "";
    try {
      text = await vfs.readText(path);
    } catch (err) {
      logWarn("os", `could not read ${path}`, err);
      return;
    }
    const win = wm.create({
      title: `Terminal — ${vfs.baseName(path)}`,
      icon: "terminal",
      width: 760,
      height: 480,
    });
    openTerminal(win, { print: { path, text } });
  }

  function openIframeAppAt(def: IframeAppDef, filePath?: string, fullscreen = false): Win {
    /* "title-template": "Preview - {file}" — the window says what it is
       showing, not just which app is showing it. */
    const title =
      filePath && def.titleTemplate
        ? def.titleTemplate.replace("{file}", vfs.baseName(filePath))
        : def.name;
    const win = wm.create({
      title,
      icon: def.icon,
      width: def.width ?? 880,
      height: def.height ?? 600,
      session: { appId: def.id },
    });
    openIframeApp(win, def, filePath);
    if (fullscreen) win.maximize();
    return win;
  }

  function openSettingsAt(page?: string): void {
    const win = wm.create({
      title: "Settings",
      icon: "settings",
      width: 860,
      height: 600,
      session: { appId: "settings" },
    });
    openSettings(win, page);
  }

  function openStoreAt(): void {
    const win = wm.create({
      title: "App Store",
      icon: "store",
      width: 940,
      height: 640,
      session: { appId: "store" },
    });
    openStore(win);
  }

  function openEngineViewerAt(): void {
    const win = wm.create({
      title: "Engine Viewer",
      icon: "linux",
      width: 760,
      height: 560,
    });
    openEngineViewer(win, engineForViewer());
  }

  /**
   * A `.d86` file (the auto-generated pointers in ~/applications, or one
   * copied anywhere else) is a shortcut to an app: a fixed one, or a
   * filesystem app from ~/system/apps. Opening it launches that app; if the
   * app is gone (uninstalled, or an old build's pointer), the file still
   * opens in the editor, because the file is HTML and that is what it says.
   */
  function openShortcut(path: string): void {
    const id = appIdFromShortcut(path);
    if (id === "engine-viewer") {
      openEngineViewerAt();
      return;
    }
    const def = IFRAME_APPS.find((a) => a.id === id);
    if (def) {
      openIframeAppAt(def);
      return;
    }
    logWarn("os", `${path} points at "${id}", which is not an app any more`);
    openEditorAt(path);
  }

  function openViewerAt(path: string): void {
    const win = wm.create({
      title: `System — ${vfs.baseName(path)}`,
      icon: "browser",
      width: 760,
      height: 560,
    });
    openViewer(win, path);
  }

  /** The trash only opens behind its passphrase. */
  async function openTrash(): Promise<void> {
    if (!(await unlockTrash())) return;
    openFilesAt(TRASH);
  }

  /** Run a stray page as an app, for the life of its window. */
  function launchAsApp(path: string): void {
    const def = registerAdHocApp(path);
    if (!def) {
      logWarn("os", `cannot run ${path} as an app: it must be inside your home folder`);
      return;
    }
    openIframeAppAt(def);
  }

  /** Open a file with one specific opener. */
  function openWith(path: string, openerId: string): void {
    const opener = openerById(openerId, path);
    if (!opener) {
      logWarn("os", `no opener called ${openerId}; falling back`);
      openFile(path);
      return;
    }
    switch (opener.kind) {
      case "editor":
        openEditorAt(path);
        return;
      case "system":
        openViewerAt(path);
        return;
      case "launcher":
        launchAsApp(path);
        return;
      case "shortcut":
        openShortcut(path);
        return;
      case "terminal":
        void openScriptInTerminal(path);
        return;
      case "app": {
        const def = IFRAME_APPS.find((a) => a.id === opener.id);
        if (!def) {
          logWarn("os", `${opener.id} claims files but is not installed any more`);
          openFile(path);
          return;
        }
        openIframeAppAt(def, path);
        return;
      }
    }
  }

  /** Open a file the way the OS says it should be opened. */
  function openFile(path: string): void {
    void (async () => {
      await loadDefaults();
      const ext = extOf(path);
      const chosen = defaultFor(ext);
      const openers = openersFor(path);
      const usable = chosen && openers.some((o) => o.id === chosen) ? chosen : (openers[0]?.id ?? BUILTIN.system);
      if (usable === BUILTIN.system && isTextExt(ext)) {
        openEditorAt(path);
        return;
      }
      openWith(path, usable);
    })();
  }

  const launch: Record<string, () => void> = {
    files: () => openFilesAt(),
    terminal: () => openTerminalAt(),
    editor: () => openEditorAt(),

    settings: () => openSettingsAt(),
    store: () => openStoreAt(),
    "engine-viewer": () => openEngineViewerAt(),
  };
  for (const def of IFRAME_APPS) {
    launch[def.id] = () => openIframeAppAt(def);
  }

  /* The App Store's "Open" button lives in a different module and has no
     handle on this launcher. One event keeps that seam narrow: anything in
     the OS can ask it to launch an app by id. */
  window.addEventListener("d86-open-proxied-page", (event) => {
    const detail = (event as CustomEvent<{ url?: string; title?: string; mode?: "window" | "new-window" | "webview" }>).detail;
    if (!detail || typeof detail.url !== "string") return;
    let target: URL;
    try {
      target = new URL(detail.url);
    } catch {
      logWarn("os", "ignored an invalid Scramjet destination");
      return;
    }
    if (target.protocol !== "https:") {
      logWarn("os", `refused non-HTTPS Scramjet destination ${target.href}`);
      return;
    }
    const scramjet = IFRAME_APPS.find((app) => app.id === "scramjet" && app.url);
    if (!scramjet?.url) {
      logWarn("os", "Scramjet is not configured");
      return;
    }
    const routedUrl = new URL(scramjet.url, new URL(import.meta.env.BASE_URL, window.location.origin));
    routedUrl.searchParams.set("goto", target.href);
    const fullscreen = detail.mode === "webview" || !detail.mode;
    if (fullscreen) routedUrl.searchParams.set("fullscreen", "1");
    if (detail.mode === "window" && apiScramjetWindow?.el.isConnected) {
      const frame = apiScramjetWindow.el.querySelector<HTMLIFrameElement>("iframe.browser-frame");
      if (frame) {
        apiScramjetWindow.setTitle(`${target.hostname} · Scramjet`);
        apiScramjetWindow.focus();
        frame.src = routedUrl.href;
        return;
      }
    }
    const title = typeof detail.title === "string" ? detail.title.slice(0, 80) : target.hostname;
    const newWindow = detail.mode === "new-window";
    const openedWindow = openIframeAppAt({
      ...scramjet,
      name: `${title} · Scramjet${newWindow ? " · New window" : ""}`,
      url: `${routedUrl.pathname}${routedUrl.search}`,
      status: `Proxied page · ${target.hostname} · Scramjet`,
    }, undefined, fullscreen);
    if (detail.mode === "window" || newWindow) apiScramjetWindow = openedWindow;
  });

  window.addEventListener("d86-launch-app", (event) => {
    const detail = (event as CustomEvent<string | { id: string; scriptPath?: string }>).detail;
    if (!detail) return;
    if (typeof detail !== "string") {
      if (detail.id === "terminal" && typeof detail.scriptPath === "string" && /^\/home\/user\/PS2-Web-Recomp\/recompiler\/jobs\/build-[a-z0-9-]+\.sh$/.test(detail.scriptPath)) {
        openTerminalAt({ run: `bash '${detail.scriptPath}'` });
        return;
      }
      logWarn("os", "ignored an unsupported app launch request");
      return;
    }
    const id = detail;
    const open = launch[id];
    if (!open) {
      logWarn("os", `asked to launch "${id}", which is not installed any more`);
      return;
    }
    open();
  });

  /**
   * Re-read the filesystem registry and rebuild the launch table.
   *
   * Uses loadFsApps (no change broadcast): whoever called this is usually
   * already reacting to that broadcast, and re-emitting would loop.
   */
  async function refreshApps(): Promise<void> {
    await loadFsApps();
    for (const def of IFRAME_APPS) {
      launch[def.id] = () => openIframeAppAt(def);
    }
    for (const app of getFsApps()) {
      if (!launch[app.id]) launch[app.id] = () => openIframeAppAt(IFRAME_APPS.find((a) => a.id === app.id)!);
    }
    logInfo("os", `launcher knows ${Object.keys(launch).length} apps`);
  }

  return {
    launch,
    restoreSession: (appId: string) => {
      /* Restrict restoration to ordinary app launchers. Never replay URLs,
         terminal commands, file-open requests, or one-off proxied pages. */
      const safe = new Set(["files", "settings", "store", ...IFRAME_APPS.map((app) => app.id), ...getFsApps().map((app) => app.id)]);
      if (safe.has(appId)) launch[appId]?.();
    },
    openFile,
    openWith,
    openFolder: (path: string) => openFilesAt(path),
    openSettings: (page?: string) => openSettingsAt(page),
    openStore: () => openStoreAt(),
    openTrash,
    launchAsApp,
    refreshApps,
  };
}

export type Launcher = ReturnType<typeof createLauncher>;
