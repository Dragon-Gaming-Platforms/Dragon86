/**
 * App Store — browse a catalog file and install apps into your filesystem.
 *
 * The catalog is a plain `store.json` next to the OS (or anywhere, via
 * Settings → App Store). Every entry lists its own files, and installing is
 * just: fetch each file, write it to `~/system/apps/<id>/`, then add the
 * entry to `user-apps.json`. That is the same shape the OS already uses for
 * bundled apps, so an installed app is an ordinary folder you can open,
 * edit, back up in Files, or delete from the Files app.
 *
 * Where an app lands is declared by the app itself: each entry in the repo
 * carries an `app-manifest.json` saying where the store dumps its source
 * (`"dump"`). Ordinary apps dump into `~/system/apps/<id>/`; the Arch Linux
 * distro is a store entry too, and its manifest dumps the whole userland at
 * `/` — the root the Terminal's machines then boot. Everything the store
 * does is visible in the filesystem afterwards.
 */

import { el, icon } from "../core/dom";
import * as vfs from "../core/vfs";
import { logInfo, logWarn } from "../core/log";
import { getSettings } from "../core/settings";
import { notify } from "../core/toast";
import { showConfirm } from "../core/dialog";
import { clearDefaultsForApp, requestDefaults } from "../core/filetypes";
import { refreshDesktops } from "../core/desktop";
import { forgetDesktopChoice } from "../core/desktop-apps";
import {
  APPS_DIRS,
  getFsApps,
  reloadFsApps,
  removeAppEntry,
  upsertAppEntry,
  normExt,
} from "../core/fs-apps";
import { ensureGuestRoot, installedDistro, type DistroId } from "../bridge/guest-root";
import { installNetbsd, netbsdInstalled, netbsdMachineLabel, uninstallNetbsd, type NetbsdArch } from "../bridge/netbsd64";
import { fetchBytes, humanMB, mapLimit, remoteSize } from "../core/download";
import type { Win } from "../core/wm";

const BASE = import.meta.env.BASE_URL;

/**
 * One catalog entry. Nothing here is a statistic: the store used to show a
 * star rating, a review count and a download count, and every one of those
 * numbers was made up. A local catalog has no users to average, so it shows
 * only what can be checked — the publisher, the category, the files that get
 * written, and the real byte count of those files, measured when you open the
 * listing.
 */
interface StoreApp {
  id: string;
  name: string;
  sub?: string;
  category?: string;
  publisher?: string;
  icon?: string;
  /** Image inside the app folder, used as its icon once installed. */
  "icon-path"?: string;
  /** Set false to install an app that does not put an icon on the desktop. */
  desktop?: boolean;
  base?: string;
  entry?: string;
  files?: string[];
  opens?: string[];
  width?: number;
  height?: number;
  description?: string;
  /** Catalog-only listing: open a hosted browser app through the local Scramjet proxy. */
  scramjetUrl?: string;
  /** Catalog-only listing: open a trusted project or hosted web app in a new tab. */
  externalUrl?: string;
  externalLabel?: string;
  sourceUrl?: string;
  sourceLabel?: string;
  /** True for an app found on disk that the catalog does not list. */
  local?: boolean;
}

interface Catalog {
  name?: string;
  apps: StoreApp[];
}

/**
 * `app-manifest.json`, shipped in the repo beside each app's files: where
 * the store dumps the app's source when installing it. Ordinary apps dump
 * into `~/system/apps/<id>/` (also the default when the file is missing);
 * a `"kind": "distro"` entry dumps an operating system — the Arch userland
 * unpacked at `/` for the Terminal's machines to boot; a `"kind":
 * "guest-pack"` entry dumps files for the *guest* into the OS filesystem's
 * `/` (an install script plus its payload) and makes no desktop app at all —
 * the install finishes inside the machine, by running the script.
 */
interface AppManifest {
  id?: string;
  kind?: string;
  dump?: string;
  image?: string;
  kernel?: string;
  /** For kind "distro": which OS this entry installs (see DISTROS in
      bridge/guest-root). Absent on the original entry → arch32. */
  distro?: string;
  /** For kind "guest-pack" and "disk-image": the files to download, as
      the build workflow wrote them — it knows how the payload was split,
      the catalog never has to guess. */
  files?: string[];
  /** For kind "disk-image": which machine boots it ("arm64" / "arm32"),
      as the build workflow wrote it. */
  arch?: string[];
  /** For kind "guest-pack": the command to run inside the machine. */
  run?: string;
}

type Tab = "home" | "apps" | "games" | "installed";

/** Lightweight, non-destructive catalog integrity checks for the Store UI. */
export function inspectStoreCatalog(catalog: Catalog): string[] {
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const [index, app] of catalog.apps.entries()) {
    const label = typeof app?.name === "string" && app.name.trim() ? app.name.trim() : `entry ${index + 1}`;
    if (!app || typeof app !== "object") {
      warnings.push(`${label}: entry is not an object`);
      continue;
    }
    if (typeof app.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(app.id)) warnings.push(`${label}: invalid app id`);
    else if (seen.has(app.id)) warnings.push(`${label}: duplicate id "${app.id}"`);
    else seen.add(app.id);
    if (typeof app.name !== "string" || !app.name.trim()) warnings.push(`${label}: missing display name`);
    for (const file of app.files ?? []) {
      if (typeof file !== "string" || !file || file.startsWith("/") || file.split(/[\\/]/).includes("..")) {
        warnings.push(`${label}: unsafe or empty file path in catalog`);
        break;
      }
    }
    for (const [field, value] of [["hosted URL", app.scramjetUrl], ["external URL", app.externalUrl]] as const) {
      if (!value) continue;
      try { if (new URL(value).protocol !== "https:") warnings.push(`${label}: ${field} must use HTTPS`); }
      catch { warnings.push(`${label}: invalid ${field}`); }
    }
  }
  return warnings;
}

export function openStore(win: Win): void {
  const root = el("div", "app-root");
  const status = el("div", "app-statusbar", "App Store");

  /* ---- top bar: brand + search ---- */
  const top = el("div", "store-top");
  const brand = el("div", "store-brand");
  brand.innerHTML = `${icon("store").outerHTML}<div><strong>App Store</strong><span>Dragon86</span></div>`;
  const search = el("div", "store-search");
  search.innerHTML = icon("search").innerHTML;
  const searchInput = el("input", "input");
  searchInput.type = "search";
  searchInput.placeholder = "Search apps";
  searchInput.spellcheck = false;
  search.append(searchInput);
  top.append(brand, search);

  /* ---- body: sidebar + content ---- */
  const body = el("div", "store-body");
  const side = el("div", "store-side");
  const content = el("div", "store-content");
  body.append(side, content);
  root.append(top, body, status);
  win.el.append(root);

  const tabs: { id: Tab; label: string; icon: string }[] = [
    { id: "home", label: "Home", icon: "home" },
    { id: "apps", label: "Apps", icon: "grid" },
    { id: "games", label: "Games", icon: "games" },
    { id: "installed", label: "Installed", icon: "check" },
  ];

  let tab: Tab = "home";
  let query = "";
  let catalog: Catalog | null = null;
  let loadError = "";
  let catalogWarnings: string[] = [];
  /** Apps found on disk that the catalog does not mention (installed by hand). */
  let localApps: StoreApp[] = [];
  /** id → done/total while an install is running. `label` carries byte
      progress ("12.4 MB of 59.1 MB") when the download knows it. */
  const progress = new Map<string, { done: number; total: number; label?: string }>();
  /** Progress arrives per network chunk — update at most ~8×/s. */
  let lastProgressRender = 0;
  function renderProgress(force = false): void {
    const now = Date.now();
    if (!force && now - lastProgressRender < 120) return;
    lastProgressRender = now;
    /* Update the "Installing…" buttons in place instead of rebuilding the
       page: a full render() would throw away the scroll position (and the
       open detail page) on every network chunk, snapping the user back to
       the top while they are browsing during a download. */
    for (const btn of content.querySelectorAll<HTMLButtonElement>("[data-progress-for]")) {
      const state = progress.get(btn.dataset.progressFor ?? "");
      if (state) btn.textContent = installingLabel(state);
    }
  }

  function installingLabel(state: { done: number; total: number; label?: string }): string {
    return `Installing… ${state.label ?? `${state.done}/${state.total}`}`;
  }

  /** Re-render whatever is on screen (list or detail) without losing the
      user's place — for installs finishing, disk rescans and the like.
      Navigation (tabs, search, Back) still uses render(), which goes to
      the top like opening a fresh page. */
  function repaint(): void {
    if (detailShown) openDetail(detailShown, true);
    else render(true);
  }

  /**
   * Byte-accurate install progress across parallel downloads: each file
   * reports (done, total), the tracker sums them into one honest label —
   * "12.4 MB of 59.1 MB" when every size is known, plain "12.4 MB" when not.
   */
  function byteTracker(appId: string, fileCount: number, writtenCount: () => number) {
    const doneBytes = new Array<number>(fileCount).fill(0);
    const totalBytes = new Array<number | null>(fileCount).fill(null);
    const update = (force: boolean) => {
      const done = doneBytes.reduce((a, b) => a + b, 0);
      const total = totalBytes.every((t) => t !== null) ? (totalBytes as number[]).reduce((a, b) => a + b, 0) : null;
      progress.set(appId, {
        done: writtenCount(),
        total: fileCount,
        label: total ? `${humanMB(done)} of ${humanMB(total)}` : humanMB(done),
      });
      renderProgress(force);
    };
    return {
      onFile: (i: number) => (done: number, total: number | null) => {
        doneBytes[i] = done;
        totalBytes[i] = total ?? totalBytes[i];
        update(false);
      },
      bump: () => update(true),
    };
  }
  const installedIds = new Set<string>();
  /** id → its repo app-manifest.json (null = fetched, none there). */
  const manifests = new Map<string, AppManifest | null>();
  /** Guards the registry clean-up against re-entering itself. */
  let healing = false;
  let scanQueued = false;
  /** The listing currently on screen, if the user drilled into one. */
  let detailShown: StoreApp | null = null;

  async function catalogUrl(): Promise<string> {
    const custom = getSettings().storeUrl.trim();
    return new URL(custom || `${BASE}store.json`, window.location.href).href;
  }

  async function loadCatalog(): Promise<void> {
    content.textContent = "";
    content.append(spinner("Loading the catalog…"));
    try {
      const url = await catalogUrl();
      const res = await fetch(url, { cache: "no-cache" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = (await res.json()) as Catalog;
      if (!Array.isArray(parsed.apps)) throw new Error("store.json has no apps array");
      catalog = parsed;
      loadError = "";
      catalogWarnings = inspectStoreCatalog(parsed);
      logInfo("store", `catalog loaded: ${parsed.apps.length} apps from ${url}; ${catalogWarnings.length} health warning(s)`);
      /* Each app's own manifest says where its source gets dumped. */
      await Promise.all(
        parsed.apps.map(async (app) => {
          try {
            const res2 = await fetch(new URL("app-manifest.json", new URL(app.base ?? `${app.id}/`, url)).href, {
              cache: "no-cache",
            });
            manifests.set(app.id, res2.ok ? ((await res2.json()) as AppManifest) : null);
          } catch {
            manifests.set(app.id, null);
          }
        }),
      );
    } catch (err) {
      catalog = null;
      loadError =
        `Could not read the store catalog (${(err as Error).message}). ` +
        `Expected store.json next to Dragon86, or a URL set in Settings → App Store.`;
      logWarn("store", "catalog failed:", err);
    }
    await refreshInstalled();
    render();
  }

  /**
   * Work out what is actually installed, from the two places that can know:
   * the registry (user-apps.json) and the disk itself. An app can be in
   * either without the other — a folder dropped in with Files has no entry,
   * and an entry can outlive its folder — and the Installed tab has to be
   * honest about both, because that list is what you can uninstall from.
   */
  async function refreshInstalled(): Promise<void> {
    installedIds.clear();
    localApps = [];
    const byId = new Map(getFsApps().map((a) => [a.id, a]));

    /* The registry is a claim; the disk is the fact. An entry whose folder is
       gone used to keep counting as "installed" — which is how the store kept
       offering Open/Uninstall for something you had just uninstalled instead
       of the Install button again. */
    const orphaned: string[] = [];
    for (const app of byId.values()) {
      if (await vfs.exists(`${app.dir}/${app.entry}`)) installedIds.add(app.id);
      else if (!(await vfs.exists(app.dir))) orphaned.push(app.id);
    }
    if (orphaned.length && !healing) {
      /* Clear the dead entries so they stop haunting the desktop and the start
         menu too, then re-read the registry once. */
      healing = true;
      try {
        for (const id of orphaned) {
          await removeAppEntry(id);
          installedIds.delete(id);
          logWarn("store", `dropped a registry entry with no folder: ${id}`);
        }
        await reloadFsApps();
      } finally {
        healing = false;
      }
    }
    for (const app of catalog?.apps ?? []) {
      if (isDistro(app)) {
        /* A distro is "installed" when / holds a bootable root unpacked
           from *this* entry's initramfs — the same test the Terminal uses,
           so the two never disagree. The two Arch entries share /, so at
           most one of them is installed at a time. */
        if ((await installedDistro(vfs.GUEST_ROOT)) === distroIdFor(app)) installedIds.add(app.id);
        continue;
      }
      if (isDiskImage(app)) {
        /* Installed = the full-size image sits in browser storage (OPFS).
           A half-downloaded image fails the size test and the Install
           button honestly comes back. */
        if (await netbsdInstalled(diskArchFor(app))) installedIds.add(app.id);
        continue;
      }
      if (isGuestPack(app)) {
        /* A guest pack is "installed" when everything it dumps is in /. */
        const files = filesFor(app);
        let all = files.length > 0;
        for (const file of files) if (!(await vfs.exists(`/${file}`))) all = false;
        if (all) installedIds.add(app.id);
        continue;
      }
      if (await vfs.exists(`${dumpDirFor(app)}/${app.entry ?? "index.html"}`)) {
        installedIds.add(app.id);
      }
    }

    /* Folders with no catalog listing and no registry entry. */
    const known = new Set((catalog?.apps ?? []).map((a) => a.id));
    let names: vfs.Entry[] = [];
    try {
      names = await vfs.listDir(APPS_DIRS[0]);
    } catch {
      names = [];
    }
    for (const entry of names) {
      if (!entry.isDirectory || known.has(entry.name)) continue;
      const registered = byId.get(entry.name);
      const hasEntry = await vfs.exists(`${entry.path}/index.html`);
      if (!registered && !hasEntry) continue;
      installedIds.add(entry.name);
      /* A registered app the catalog does not list still deserves a card —
         it is installed, it can be opened and uninstalled, and its own icon
         is better than a generic square. */
      localApps.push({
        id: entry.name,
        name: registered?.name ?? prettyName(entry.name),
        sub: registered?.sub || "Installed on this device",
        category: "Installed",
        publisher: "Local",
        icon: registered?.icon ?? "grid",
        entry: registered?.entry ?? "index.html",
        description: registered
          ? "This app is installed from a folder in system/apps rather than this catalog. Uninstalling removes the folder and its user-apps.json entry."
          : "This folder was added to system/apps directly rather than installed from the catalog, so the store knows nothing else about it. Uninstalling removes the folder and any registry entry that points at it.",
        local: true,
      });
    }
  }

  function prettyName(id: string): string {
    return id
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  /** Catalog apps plus anything found only on disk. */
  function allApps(): StoreApp[] {
    return [...(catalog?.apps ?? []), ...localApps];
  }

  /* ---------- rendering ---------- */

  function renderSide(): void {
    side.textContent = "";
    for (const t of tabs) {
      const b = el("button", `store-tab ${tab === t.id ? "active" : ""}`.trim());
      b.innerHTML = icon(t.icon).outerHTML;
      b.append(el("span", undefined, t.label));
      if (t.id === "installed") {
        const count = installedIds.size;
        if (count) b.append(el("span", "store-count", String(count)));
      }
      b.addEventListener("click", () => {
        tab = t.id;
        query = "";
        searchInput.value = "";
        /* The Installed list is a *disk* question, and the disk can change
           while this window is open (an install, a folder dropped in with
           Files). Re-scan before showing it. */
        if (t.id === "installed") void refreshInstalled().then(() => render());
        else render();
      });
      side.append(b);
    }
    const foot = el("div", "store-side-foot");
    foot.append(
      el(
        "span",
        undefined,
        catalog
          ? `${catalog.apps.length} app${catalog.apps.length === 1 ? "" : "s"} in ${catalog.name ?? "this catalog"}`
          : "Offline catalog",
      ),
    );
    /* What is installed is a question about the disk, and the disk can change
       in Files, the trash or a terminal. This re-reads it on demand so an
       "Install" button is never a reload away. */
    const rescan = el("button", "store-rescan", "Rescan disk");
    rescan.title = "Re-read ~/system/apps and user-apps.json";
    rescan.addEventListener("click", () => refreshFromDisk());
    foot.append(rescan);
    side.append(foot);
  }

  function visibleApps(): StoreApp[] {
    const apps = allApps();
    const q = query.trim().toLowerCase();
    return apps.filter((app) => {
      if (tab === "installed" && !installedIds.has(app.id)) return false;
      if (tab === "games" && (app.category ?? "").toLowerCase() !== "games") return false;
      if (tab === "apps" && (app.category ?? "").toLowerCase() === "games") return false;
      if (!q) return true;
      return `${app.name} ${app.sub ?? ""} ${app.publisher ?? ""} ${app.category ?? ""}`
        .toLowerCase()
        .includes(q);
    });
  }

  function render(keepScroll = false): void {
    /* The content is cleared and rebuilt below, which resets the scroll to
       the top. When this render is a refresh rather than a navigation,
       put the user back where they were — the microtask runs after the
       rebuild but before the browser paints, so nothing jumps. */
    const scrollY = content.scrollTop;
    if (keepScroll) queueMicrotask(() => (content.scrollTop = scrollY));
    detailShown = null;
    renderSide();
    content.textContent = "";
    content.scrollTop = 0;

    if (loadError) {
      const box = el("div", "store-error");
      box.append(icon("info"), el("p", undefined, loadError));
      const retry = el("button", "btn", "Try again");
      retry.addEventListener("click", () => void loadCatalog());
      box.append(retry);
      content.append(box);
      return;
    }
    if (!catalog) return;

    const list = visibleApps();

    if (catalogWarnings.length && tab === "home" && !query) {
      const health = el("section", "store-health");
      health.setAttribute("aria-label", "Catalog health warnings");
      health.append(el("strong", undefined, `Catalog health: ${catalogWarnings.length} warning${catalogWarnings.length === 1 ? "" : "s"}`));
      const list = el("ul");
      for (const warning of catalogWarnings.slice(0, 12)) list.append(el("li", undefined, warning));
      if (catalogWarnings.length > 12) list.append(el("li", undefined, `${catalogWarnings.length - 12} more warning(s)`));
      health.append(list);
      content.append(health);
    }

    if (tab === "home" && !query) {
      /* No "featured" list and no "top picks this week": the catalog has no
         way to know what is popular, so it just shows what it has, in the
         order it lists it. */
      const first = catalog.apps[0];
      if (first) content.append(featured(first));
      const row = el("div", "store-row");
      row.append(el("h2", "store-h2", `Everything in ${catalog.name ?? "the catalog"}`));
      const grid = el("div", "store-grid");
      for (const app of list) grid.append(card(app));
      row.append(grid);
      content.append(row);
      content.append(
        el(
          "p",
          "store-muted store-note",
          "This catalog ships with Dragon86. It has no star ratings or review counts. Packaged apps show their publisher, installed files and measured size; hosted browser emulators open through the built-in Scramjet proxy, without leaving the desktop or installing an engine into the Terminal.",
        ),
      );
      return;
    }

    const head = el("div", "store-row-head");
    head.append(
      el(
        "h2",
        "store-h2",
        query
          ? `Results for “${query}”`
          : tab === "installed"
            ? "Your apps"
            : tab === "games"
              ? "Games"
              : "All apps",
      ),
    );
    head.append(el("span", "store-muted", `${list.length} app${list.length === 1 ? "" : "s"}`));
    content.append(head);

    if (!list.length) {
      const empty = el("div", "store-empty");
      empty.append(icon(tab === "installed" ? "downloadCloud" : "search"));
      empty.append(
        el(
          "p",
          undefined,
          tab === "installed"
            ? "Nothing installed yet. Anything you install from here becomes a normal folder in system/apps."
            : "No app matches that. Try a shorter search.",
        ),
      );
      content.append(empty);
      return;
    }

    const grid = el("div", "store-grid");
    for (const app of list) grid.append(card(app));
    content.append(grid);
  }

  function featured(app: StoreApp): HTMLElement {
    const box = el("div", "store-feature");
    const left = el("div", "store-feature-text");
    left.append(
      el("div", "store-eyebrow", "Start here"),
      el("h2", undefined, app.name),
      el("p", undefined, app.description ?? app.sub ?? ""),
    );
    const actions = el("div", "store-feature-actions");
    actions.append(appActions(app, true));
    box.append(left, icon(app.icon ?? "store", "store-feature-icon"));
    box.append(actions);
    box.addEventListener("dblclick", () => openDetail(app));
    return box;
  }

  /**
   * The icon to draw for an app. Before an install there is only the catalog's
   * promise (an image under public/icons, or a named OS icon); afterwards the
   * app's own folder is the truth, because that is what the desktop and the
   * start menu use — so the card shows exactly what you will get.
   */
  function appIcon(app: StoreApp): string {
    const installed = getFsApps().find((a) => a.id === app.id);
    return installed?.icon ?? app.icon ?? "grid";
  }

  function card(app: StoreApp): HTMLElement {
    const node = el("div", "store-card");
    const head = el("div", "store-card-head");
    head.append(icon(appIcon(app), "store-app-icon"));
    const title = el("div", "store-card-title");
    title.append(el("strong", undefined, app.name), el("span", undefined, app.sub ?? ""));
    head.append(title);
    node.append(head);

    const meta = el("div", "store-card-meta");
    meta.append(el("span", undefined, app.category ?? "App"));
    if (app.local) meta.append(el("span", "store-dot", "·"), el("span", undefined, "Installed here"));
    else if (safeExternalUrl(app.scramjetUrl)) {
      meta.append(el("span", "store-dot", "·"), el("span", undefined, "Scramjet proxy · no install"));
    } else if (safeExternalUrl(app.externalUrl)) {
      meta.append(el("span", "store-dot", "·"), el("span", undefined, "External link · no install"));
    } else {
      const count = filesFor(app).length;
      if (count) {
        meta.append(
          el("span", "store-dot", "·"),
          el("span", undefined, `${count} file${count === 1 ? "" : "s"}`),
        );
      }
    }
    node.append(meta);

    const foot = el("div", "store-card-foot");
    foot.append(appActions(app, false));
    node.append(foot);

    node.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("button, a")) return;
      openDetail(app);
    });
    return node;
  }

  /**
   * The real size of the download, in bytes, as the server reports it for
   * the exact files the catalog says it will fetch (HEAD / Content-Length —
   * still measured, never invented). It used to download every byte just to
   * count them, which meant opening a 59 MB pack's page downloaded the pack.
   */
  async function measureBytes(app: StoreApp): Promise<number | null> {
    const files = filesFor(app);
    if (!files.length) return null;
    const base = new URL(app.base ?? `${app.id}/`, catalogBase());
    try {
      const sizes = await mapLimit(files, 4, (file) => remoteSize(new URL(file, base).href));
      if (sizes.some((s) => s === null)) return null;
      return (sizes as number[]).reduce((a, b) => a + b, 0);
    } catch {
      return null;
    }
  }

  function humanBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} bytes`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  /**
   * The install / open / uninstall controls for one app.
   *
   * Installed apps always get two buttons — "Open" and "Uninstall" — because
   * a single button that changes meaning ("Installed" that actually deletes
   * things) is a trap. Uninstalling is permanent: the folder is deleted, not
   * trashed, and the entry is taken out of user-apps.json.
   */
  function appActions(app: StoreApp, large: boolean): HTMLElement {
    const wrap = el("div", `store-actions ${large ? "lg" : "sm"}`.trim());
    const state = progress.get(app.id);
    const installed = installedIds.has(app.id);
    const size = large ? "" : "sm";

    const scramjetUrl = safeExternalUrl(app.scramjetUrl);
    if (scramjetUrl) {
      const open = el("button", `btn ${size} primary`.trim(), "Open in Scramjet");
      open.title = `Open ${app.name} inside Dragon86's proxied browser frame`;
      open.addEventListener("click", (event) => {
        event.stopPropagation();
        window.dispatchEvent(new CustomEvent("d86-open-proxied-page", {
          detail: { url: scramjetUrl, title: app.name },
        }));
      });
      wrap.append(open);
      return wrap;
    }

    const externalUrl = safeExternalUrl(app.externalUrl);
    if (externalUrl) {
      wrap.append(externalLink(externalUrl, app.externalLabel ?? "Open", app.name, true));
      const sourceUrl = safeExternalUrl(app.sourceUrl);
      if (sourceUrl && sourceUrl !== externalUrl) {
        wrap.append(externalLink(sourceUrl, app.sourceLabel ?? "Source", `${app.name} source`, false));
      }
      return wrap;
    }

    if (state) {
      const busy = el("button", `btn ${size}`.trim(), installingLabel(state));
      busy.disabled = true;
      /* renderProgress updates this text in place on every network chunk. */
      busy.dataset.progressFor = app.id;
      wrap.append(busy);
      return wrap;
    }

    if (installed) {
      const openBtn = el("button", `btn ${size} ghost`.trim(), "Open");
      if (isDistro(app)) {
        /* An installed OS opens in the Terminal; it has no Uninstall button
           because its files are woven into / — removing them would mean
           deleting /usr, /etc and whatever you have put there since. */
        openBtn.title = "Open the Terminal — the machine boots this system";
        openBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          window.dispatchEvent(new CustomEvent("d86-launch-app", { detail: "terminal" }));
        });
        wrap.append(openBtn);
        return wrap;
      }
      if (isDiskImage(app)) {
        /* Boots in the Terminal once the machine matches; uninstallable,
           because the image is one self-contained file in browser storage
           (unlike a distro woven into /). */
        openBtn.title = `Open the Terminal — the ${netbsdMachineLabel(diskArchFor(app))} machine boots this system`;
        openBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          window.dispatchEvent(new CustomEvent("d86-launch-app", { detail: "terminal" }));
        });
        const removeBtn = el("button", `btn ${size} danger`.trim(), "Uninstall");
        removeBtn.title = "Delete the disk image from browser storage — everything saved inside it included";
        removeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void uninstall(app);
        });
        wrap.append(openBtn, removeBtn);
        return wrap;
      }
      if (isGuestPack(app)) {
        /* The pack's second half runs inside the machine: "Open" goes to
           the Terminal, where its install script is waiting in /. */
        const run = manifestFor(app)?.run;
        openBtn.title = run ? `Open the Terminal and run: ${run}` : "Open the Terminal";
        openBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          window.dispatchEvent(new CustomEvent("d86-launch-app", { detail: "terminal" }));
        });
        const removeBtn = el("button", `btn ${size} danger`.trim(), "Uninstall");
        removeBtn.title = "Delete the files the store dumped into /";
        removeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void uninstall(app);
        });
        wrap.append(openBtn, removeBtn);
        return wrap;
      }
      openBtn.title = `Open ${app.name}`;
      openBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        window.dispatchEvent(new CustomEvent("d86-launch-app", { detail: app.id }));
      });
      const removeBtn = el("button", `btn ${size} danger`.trim(), "Uninstall");
      removeBtn.title = `Delete ~/system/apps/${app.id}/ and its registry entry`;
      removeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void uninstall(app);
      });
      wrap.append(openBtn, removeBtn);
      return wrap;
    }

    const btn = el("button", `btn ${size} primary`.trim(), "Install");
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void install(app);
    });
    wrap.append(btn);
    return wrap;
  }

  function externalLink(url: string, label: string, title: string, primary: boolean): HTMLAnchorElement {
    const link = el("a", `btn ${primary ? "primary" : "ghost"}`, label) as HTMLAnchorElement;
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = `${title} opens in a separate tab; nothing is installed into Dragon86.`;
    return link;
  }

  function safeExternalUrl(value?: string): string | null {
    if (!value) return null;
    try {
      const url = new URL(value);
      return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
    } catch {
      return null;
    }
  }

  /* ---------- the detail page ---------- */

  function openDetail(app: StoreApp, keepScroll = false): void {
    const scrollY = content.scrollTop;
    if (keepScroll) queueMicrotask(() => (content.scrollTop = scrollY));
    detailShown = app;
    content.textContent = "";
    content.scrollTop = 0;

    const back = el("button", "store-back");
    back.innerHTML = `${icon("back").outerHTML}<span>Back</span>`;
    back.addEventListener("click", () => render());
    content.append(back);

    const head = el("div", "store-detail-head");
    head.append(icon(appIcon(app), "store-detail-icon"));
    const info = el("div", "store-detail-info");
    info.append(el("h1", undefined, app.name), el("div", "store-publisher", app.publisher ?? "Unknown publisher"));
    const meta = el("div", "store-card-meta");
    meta.append(el("span", undefined, app.category ?? "App"));
    const fileCount = filesFor(app).length;
    if (fileCount) {
      meta.append(
        el("span", "store-dot", "·"),
        el("span", undefined, `${fileCount} file${fileCount === 1 ? "" : "s"}`),
      );
    }
    info.append(meta);
    head.append(info, appActions(app, true));
    content.append(head);

    const facts = el("div", "store-facts");
    const externalUrl = safeExternalUrl(app.externalUrl);
    const scramjetUrl = safeExternalUrl(app.scramjetUrl);
    facts.append(fact("Category", app.category ?? "App"));
    facts.append(fact("Publisher", app.publisher ?? "Unknown"));
    if (scramjetUrl) {
      facts.append(fact("Availability", "Hosted web emulator, opened through Dragon86's Scramjet proxy"));
      facts.append(fact("Dragon86 integration", "The proxied page is framed inside Dragon86, but it does not mount the guest 9P filesystem"));
    } else if (externalUrl) {
      facts.append(fact("Availability", "External project or hosted page — opens in a new tab"));
      facts.append(fact("Dragon86 integration", "No guest 9P mount; nothing is installed"));
    } else {
      facts.append(
        fact(
          "Installs to",
          isDistro(app)
            ? "/"
            : isDiskImage(app)
              ? `browser storage (OPFS) — the ${netbsdMachineLabel(diskArchFor(app))} machine's disk, not a folder in Files`
              : isGuestPack(app)
                ? "/ — then run its script in the Terminal"
                : `~/system/apps/${app.id}/`,
        ),
      );
    }
    if (app.opens?.length) {
      facts.append(fact("Opens", app.opens.map((o) => `.${normExt(o)}`).join(", ")));
    }
    if (!app.local && !externalUrl && !scramjetUrl) {
      /* Measured, not invented: the sum of the bytes actually downloaded. */
      const sizeFact = fact("Download", "measuring…");
      facts.append(sizeFact);
      void measureBytes(app).then((bytes) => {
        const value = sizeFact.querySelector("strong");
        if (!value) return;
        if (bytes === null) sizeFact.remove();
        else value.textContent = humanBytes(bytes);
      });
    }
    content.append(facts);

    if (app.description) content.append(el("p", "store-desc", app.description));

    if (scramjetUrl) {
      content.append(el("p", "store-muted store-note", "The hosted emulator opens inside Dragon86's Scramjet browser frame. Scramjet proxies its network requests; the emulator is not connected to ZenFS or the Terminal's 9P share."));
    } else if (externalUrl) {
      content.append(el("p", "store-muted store-note", "This link opens the upstream page in another tab. Dragon86 does not bundle ROMs or BIOS files, or mount its files over 9P."));
    } else {
      const files = el("div", "store-files");
      files.append(el("h3", undefined, "What gets installed"));
      if (isDistro(app)) {
        /* The manifest dumps this one at /: the whole userland becomes your
           filesystem's root, not a folder under system/apps. */
        files.append(el("code", undefined, `/ — the distro's userland, unpacked from ${manifestFor(app)?.image ?? "initrd.gz"}`));
        files.append(el("code", undefined, `/boot/vmlinuz + /boot/initrd.gz — what the machine boots`));
      } else if (isDiskImage(app)) {
        files.append(el("code", undefined, `a bootable disk image in browser storage (OPFS) — the ${netbsdMachineLabel(diskArchFor(app))} machine's virtio disk`));
        files.append(el("code", undefined, `${manifestFor(app)?.kernel ?? "kernel.img.gz"} — the kernel the machine boots directly`));
      } else if (isGuestPack(app)) {
        for (const file of filesFor(app)) files.append(el("code", undefined, `/${file}`));
        const run = manifestFor(app)?.run;
        if (run) files.append(el("code", undefined, `then, in the Terminal: ${run}`));
      } else {
        const dumpRel = dumpDirFor(app).replace(`${vfs.HOME}/`, "");
        for (const file of app.files ?? []) files.append(el("code", undefined, `${dumpRel}/${file}`));
      }
      content.append(files);
    }

    status.textContent = `${app.name} · from ${catalog?.name ?? "store.json"}`;
  }

  function fact(label: string, value: string): HTMLElement {
    const box = el("div", "store-fact");
    box.append(el("span", undefined, label), el("strong", undefined, value));
    return box;
  }

  /* ---------- install / remove ---------- */

  function manifestFor(app: StoreApp): AppManifest | null {
    return manifests.get(app.id) ?? null;
  }

  function isDistro(app: StoreApp): boolean {
    return manifestFor(app)?.kind === "distro";
  }

  function isGuestPack(app: StoreApp): boolean {
    return manifestFor(app)?.kind === "guest-pack";
  }

  /** An OS that boots from its own disk image in browser storage (OPFS),
      not from ZenFS / — NetBSD (ARM64) is the one of these today. */
  function isDiskImage(app: StoreApp): boolean {
    return manifestFor(app)?.kind === "disk-image";
  }

  /** Which ARM machine a disk-image entry boots on — from its manifest's
      arch list (the build workflow wrote it). */
  function diskArchFor(app: StoreApp): NetbsdArch {
    return manifestFor(app)?.arch?.[0] === "arm32" ? "arm32" : "arm64";
  }

  /** The files an entry downloads: the manifest's word for a guest pack
      or a disk image (the workflow knows how the payload was split)
      (its build workflow writes the real list), the catalog's otherwise. */
  function filesFor(app: StoreApp): string[] {
    return (isGuestPack(app) || isDiskImage(app) ? manifestFor(app)?.files : undefined) ?? app.files ?? [];
  }

  /** Which OS a distro entry installs (its manifest's word; arch32 when
      the manifest predates the 64-bit build). */
  function distroIdFor(app: StoreApp): DistroId {
    return (manifestFor(app)?.distro as DistroId) ?? "arch32";
  }

  /** The folder an ordinary app's files are dumped into, per its manifest. */
  function dumpDirFor(app: StoreApp): string {
    const dump = manifestFor(app)?.dump;
    if (!dump || dump === "/") return `${APPS_DIRS[0]}/${app.id}`;
    const expanded = dump.replace(/^~(?=\/|$)/, vfs.HOME);
    return expanded.replace(/\/+$/, "");
  }

  function catalogBase(): string {
    const custom = getSettings().storeUrl.trim();
    return new URL(custom || `${BASE}store.json`, window.location.href).href;
  }

  async function install(app: StoreApp): Promise<void> {
    if (isDistro(app)) {
      await installDistro(app);
      return;
    }
    if (isDiskImage(app)) {
      await installDiskImage(app);
      return;
    }
    if (isGuestPack(app)) {
      await installGuestPack(app);
      return;
    }
    const files = app.files ?? [];
    if (!files.length) {
      notify({ title: `${app.name} has nothing to install`, body: "Its store listing lists no files.", icon: "info" });
      return;
    }
    const baseUrl = new URL(app.base ?? `${app.id}/`, catalogBase());
    const dir = dumpDirFor(app);
    progress.set(app.id, { done: 0, total: files.length });
    repaint();

    let written = 0;
    const tracker = byteTracker(app.id, files.length, () => written);
    try {
      await vfs.ensureDir(dir);
      /* Listings may nest files ("assets/app.js"). Create every parent up
         front, one at a time — concurrent mkdirs of the same new folder
         race in ZenFS, and the parallel writers below must never mkdir. */
      const parents = [...new Set(files.filter((f) => f.includes("/")).map((f) => f.slice(0, f.lastIndexOf("/"))))];
      for (const parent of parents) await vfs.ensureDir(`${dir}/${parent}`);
      /* Files download in parallel (and big ones in parallel ranges inside
         fetchBytes) — the progress label counts real bytes as they land. */
      await mapLimit(files, 3, async (file, i) => {
        const url = new URL(file, baseUrl).href;
        const data = await fetchBytes(url, { onProgress: tracker.onFile(i) });
        await vfs.writeBytes(`${dir}/${file}`, data);
        written++;
        tracker.bump();
      });
      await upsertAppEntry({
        id: app.id,
        name: app.name,
        sub: app.sub,
        icon: app.icon ?? "grid",
        "icon-path": app["icon-path"],
        desktop: app.desktop,
        entry: app.entry ?? "index.html",
        "folder-isolated": true,
        width: app.width,
        height: app.height,
        opens: app.opens,
      });
      await reloadFsApps();
      await refreshInstalled();
      refreshDesktops();
      notify({
        title: `${app.name} installed`,
        body: `${written} file${written === 1 ? "" : "s"} in system/apps/${app.id}/. It is on your desktop and in the start menu.`,
        icon: app.icon ?? "grid",
        timeout: 7000,
      });
      logInfo("store", `installed ${app.id}: ${written} files`);
      /* A freshly installed app may claim file types — let it ask now, not
         at the next boot, so the answer arrives while the user is looking. */
      if (app.opens?.length) void requestDefaults();
    } catch (err) {
      logWarn("store", `install of ${app.id} failed`, err);
      notify({
        title: `${app.name} did not install`,
        body: (err as Error).message,
        icon: "info",
        timeout: 0,
      });
    } finally {
      progress.delete(app.id);
      repaint();
    }
  }

  /**
   * Install a guest pack: dump its files into the OS filesystem's `/`, where
   * the machine sees them over 9p. Nothing is unpacked here and no desktop
   * app is made — the second half of the install happens *inside* the guest,
   * by running the pack's install script in the Terminal. That is the honest
   * split: this side can only deliver files; only the machine itself can
   * depmod its modules and lay the payload into its own /usr.
   */
  async function installGuestPack(app: StoreApp): Promise<void> {
    const files = filesFor(app);
    if (!files.length) {
      notify({
        title: `${app.name} has nothing to install`,
        body: "Its manifest lists no files — the build workflow has not produced this pack yet.",
        icon: "info",
      });
      return;
    }
    const baseUrl = new URL(app.base ?? `${app.id}/`, catalogBase());
    progress.set(app.id, { done: 0, total: files.length });
    repaint();
    let written = 0;
    const tracker = byteTracker(app.id, files.length, () => written);
    try {
      await mapLimit(files, 3, async (file, i) => {
        const url = new URL(file, baseUrl).href;
        const data = await fetchBytes(url, { onProgress: tracker.onFile(i) });
        const target = `/${file}`;
        const dir = target.slice(0, target.lastIndexOf("/"));
        if (dir) await vfs.ensureDir(dir);
        await vfs.writeBytes(target, data);
        written++;
        tracker.bump();
      });
      await refreshInstalled();
      const run = manifestFor(app)?.run;
      notify({
        title: `${app.name} is in /`,
        body: run
          ? `${written} file${written === 1 ? "" : "s"} dumped. Open the Terminal and run: ${run}`
          : `${written} file${written === 1 ? "" : "s"} dumped. Finish the install inside the machine.`,
        icon: app.icon ?? "grid",
        timeout: 10000,
      });
      logInfo("store", `dumped guest pack ${app.id}: ${written} files into /`);
    } catch (err) {
      logWarn("store", `install of ${app.id} failed`, err);
      notify({
        title: `${app.name} did not install`,
        body: (err as Error).message,
        icon: "info",
        timeout: 0,
      });
    } finally {
      progress.delete(app.id);
      repaint();
    }
  }

  /**
   * Uninstall a guest pack: delete exactly what the store dumped. What the
   * pack's script unpacked *inside* the machine stays — the script owns
   * that, and says so (`--remove` undoes it from the guest's side).
   */
  async function uninstallGuestPack(app: StoreApp): Promise<void> {
    const files = filesFor(app);
    const ok = await showConfirm(
      "Uninstall app",
      `Remove ${app.name}'s files from /? This deletes what the App Store dumped (${files.join(", ")}). ` +
        `Anything its install script already unpacked inside the machine stays until you run its --remove inside the guest.`,
      true,
      "Uninstall",
    );
    if (!ok) return;
    for (const file of files) {
      try {
        await vfs.removePath(`/${file}`);
      } catch {
        /* already gone — that is the goal */
      }
      /* Sweep now-empty parents, but never below /. */
      let dir = `/${file}`.slice(0, `/${file}`.lastIndexOf("/"));
      while (dir && dir !== "/") {
        try {
          if ((await vfs.listDir(dir)).length) break;
          await vfs.removePath(dir);
        } catch {
          break;
        }
        dir = dir.slice(0, dir.lastIndexOf("/"));
      }
    }
    await refreshInstalled();
    logInfo("store", `uninstalled guest pack ${app.id}`);
    notify({
      title: `${app.name} uninstalled`,
      body: "The dumped files are gone from /.",
      icon: "trash",
      timeout: 6000,
    });
    repaint();
  }

  /**
   * Install an operating system: the dump location in its manifest is `/`.
   *
   * This is ensureGuestRoot's unpack — fetch the kernel and initramfs into
   * /boot, then unpack the whole userland into the OS filesystem's root.
   * The same code path updates an installed distro on later boots; this is
   * the only place that performs the FIRST install, which is exactly what
   * "the distro lives in the App Store" means.
   */
  async function installDistro(app: StoreApp): Promise<void> {
    progress.set(app.id, { done: 0, total: 1 });
    repaint();
    try {
      const res = await ensureGuestRoot(vfs.GUEST_ROOT, {
        install: true,
        /* Which OS to unpack — the two Arch entries share / and replace
           each other; installing (x86-64) over (x86) is the switch. */
        distro: distroIdFor(app),
        status: (text) => {
          status.textContent = `${app.name}: ${text}`;
        },
      });
      await refreshInstalled();
      notify({
        title: `${app.name} installed`,
        body: res.reused
          ? "A bootable system was already in / — nothing needed unpacking. Open the Terminal to boot it."
          : "The userland is unpacked into /. Open the Terminal and the machine boots it.",
        icon: "linux",
        timeout: 8000,
      });
      logInfo("store", `installed ${app.id} at /${res.reused ? " (already present)" : ""}`);
    } catch (err) {
      logWarn("store", `install of ${app.id} failed`, err);
      notify({
        title: `${app.name} did not install`,
        body: (err as Error).message,
        icon: "info",
        timeout: 0,
      });
    } finally {
      progress.delete(app.id);
      repaint();
    }
  }

  /**
   * Install a disk-image OS (NetBSD ARM64 / Alpine ARM32): stream the split, gzipped
   * image into the browser's private storage (OPFS), where the matching
   * ARM machine opens it read-write as its disk. Nothing touches ZenFS /:
   * NetBSD's files live inside the image, in its own filesystem (FFS),
   * and Files cannot see them — the description says so.
   */
  async function installDiskImage(app: StoreApp): Promise<void> {
    const arch = diskArchFor(app);
    progress.set(app.id, { done: 0, total: 1 });
    repaint();
    try {
      await installNetbsd(arch, (text) => {
        const state = progress.get(app.id);
        progress.set(app.id, { ...(state ?? { done: 0, total: 1 }), label: text.replace(/^downloading the .* disk — /, "") });
        status.textContent = `${app.name}: ${text}`;
        renderProgress(false);
      });
      await refreshInstalled();
      notify({
        title: `${app.name} installed`,
        body: `The disk image is in browser storage. Switch Settings → Machine to ${netbsdMachineLabel(arch)} and open the Terminal — it boots to a login (root, no password).`,
        icon: app.icon ?? "terminal",
        timeout: 10000,
      });
      logInfo("store", `installed ${app.id} as an OPFS disk image`);
    } catch (err) {
      logWarn("store", `install of ${app.id} failed`, err);
      notify({
        title: `${app.name} did not install`,
        body: (err as Error).message,
        icon: "info",
        timeout: 0,
      });
    } finally {
      progress.delete(app.id);
      repaint();
    }
  }

  /**
   * Uninstall a disk-image OS: delete the image from browser storage —
   * including everything saved inside NetBSD. Fails honestly while the
   * machine holds the disk open.
   */
  async function uninstallDiskImage(app: StoreApp): Promise<void> {
    const ok = await showConfirm(
      "Uninstall app",
      `Remove ${app.name}? This deletes its disk image from browser storage — including every file saved inside that system. It cannot be undone.`,
      true,
      "Uninstall",
    );
    if (!ok) return;
    try {
      await uninstallNetbsd(diskArchFor(app));
    } catch (err) {
      notify({
        title: `${app.name} could not be removed`,
        body: (err as Error).message,
        icon: "info",
        timeout: 0,
      });
      return;
    }
    await refreshInstalled();
    notify({
      title: `${app.name} uninstalled`,
      body: "The disk image is gone from browser storage.",
      icon: "trash",
      timeout: 6000,
    });
    repaint();
  }

  /**
   * Uninstall: a real delete, not a trip to the trash.
   *
   * Both halves have to go — the folder under ~/system/apps and the entry in
   * user-apps.json — or the app comes back as a broken icon. Any "default
   * app" choice that pointed at it is cleared too, so double-clicking that
   * file type afterwards falls back to something that exists.
   */
  async function uninstall(app: StoreApp): Promise<void> {
    if (isGuestPack(app)) {
      await uninstallGuestPack(app);
      return;
    }
    if (isDiskImage(app)) {
      await uninstallDiskImage(app);
      return;
    }
    const dir = dumpDirFor(app);
    const ok = await showConfirm(
      "Uninstall app",
      `Uninstall ${app.name}? This deletes ${dir.replace(vfs.HOME, "~")}/ and removes its entry from user-apps.json. It is not moved to the trash, so it cannot be undone.`,
      true,
      "Uninstall",
    );
    if (!ok) return;

    const hadFolder = await vfs.exists(dir);
    try {
      await vfs.removePath(dir);
    } catch (err) {
      logWarn("store", `could not delete ${dir}`, err);
      notify({
        title: `${app.name} could not be removed`,
        body: `${dir.replace(vfs.HOME, "~")}/ is still on disk. Close any window running it and try again.`,
        icon: "info",
        timeout: 0,
      });
      return;
    }
    await removeAppEntry(app.id);
    await forgetDesktopChoice(app.id);
    const cleaned = await clearDefaultsForApp(app.id);
    await reloadFsApps();
    await refreshInstalled();
    refreshDesktops();

    logInfo("store", `uninstalled ${app.id}${hadFolder ? "" : " (folder was already gone)"}`);
    notify({
      title: `${app.name} uninstalled`,
      body: [
        "Its folder and its entry are gone.",
        cleaned.length ? `Default app for ${cleaned.map((e) => `.${e}`).join(", ")} reset.` : "",
      ]
        .filter(Boolean)
        .join(" "),
      icon: "trash",
      timeout: 6000,
    });
    repaint();
  }

  function spinner(text: string): HTMLElement {
    const box = el("div", "store-empty");
    box.append(el("div", "spinner"), el("p", undefined, text));
    return box;
  }

  /**
   * Anything else in the OS can install or delete an app folder — Files, the
   * trash, the terminal, another store window. Re-scan the disk when that
   * happens (and when this window is focused), so a card flips back to
   * Install without reopening the store.
   */
  function refreshFromDisk(): void {
    if (scanQueued) return;
    scanQueued = true;
    void refreshInstalled()
      .then(() => {
        scanQueued = false;
        /* Do not throw the user out of a listing they were reading. */
        repaint();
      })
      .catch(() => {
        scanQueued = false;
      });
  }
  window.addEventListener("d86-desktop-changed", refreshFromDisk);
  window.addEventListener("focus", refreshFromDisk);

  searchInput.addEventListener("input", () => {
    query = searchInput.value;
    render();
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      searchInput.value = "";
      query = "";
      render();
    }
  });

  void loadCatalog();
}
