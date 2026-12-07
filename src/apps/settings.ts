/**
 * Settings — a window with pages, not one long scroll.
 *
 * Left: a sidebar of categories. Top: a search box that reaches every
 * setting on every page (results say which page they live on and take you
 * there). Right: one page at a time, with room to breathe.
 */

import { el, icon } from "../core/dom";
import { showConfirm, showInput } from "../core/dialog";
import { displayV86Relay, normalizeV86Relay, probeRelay, relayBackendName } from "../bridge/v86-relay";
import { ensureGuestRoot, guestRootInfo, installedDistro, resetGuestRoot } from "../bridge/guest-root";
import {
  getSettings,
  setSettings,
  SHARED_WISP_WSS,
  THEMES,
  WALLPAPERS,
  type MachineArch,
  type ThemeId,
} from "../core/settings";
import * as vfs from "../core/vfs";
import type { Win } from "../core/wm";
import {
  BUILTIN,
  defaultFor,
  loadDefaults,
  appOpeners,
  setDefault,
  resetAsked,
} from "../core/filetypes";
import { fsAppsWithOpens, getFsApps, onFsAppsChange } from "../core/fs-apps";
import { staticIframeApps } from "./iframe-app";
import { loadDesktopPrefs, onDesktop, setOnDesktop } from "../core/desktop-apps";
import {
  hasPassword,
  setPassword,
  emptyTrash,
  trashCount,
  TRASH,
  checkPassword,
} from "../core/trash";
import { logInfo } from "../core/log";
import { grantedFiles, revokeFileGrant } from "../core/fs-access";
import { isolationReport } from "../core/log";
import { downloadBlob, exportFsSnapshot, importFsSnapshot, inspectFsSnapshot, snapshotFilename, type SnapshotInspection } from "../core/fs-export";

interface Page {
  id: string;
  title: string;
  icon: string;
  group: string;
  /** Words the search box matches besides the title. */
  keywords: string;
  render: (host: HTMLElement) => void;
}

interface SearchHit {
  page: string;
  pageTitle: string;
  label: string;
  keywords: string;
}

const SEARCH_INDEX: SearchHit[] = [
  { page: "appearance", pageTitle: "Appearance", label: "Theme", keywords: "colour color dark red cyberpunk" },
  { page: "appearance", pageTitle: "Appearance", label: "Wallpaper", keywords: "background picture image" },
  { page: "appearance", pageTitle: "Appearance", label: "Icon size", keywords: "desktop grid small large" },
  { page: "apps", pageTitle: "Apps", label: "Default apps", keywords: "open with file types extension default opener" },
  { page: "apps", pageTitle: "Apps", label: "Installed apps", keywords: "uninstall list filesystem apps" },
  { page: "apps", pageTitle: "Apps", label: "App Store catalog", keywords: "store.json url source repo" },
  { page: "trash", pageTitle: "Trash", label: "Trash passphrase", keywords: "password lock bin delete" },
  { page: "trash", pageTitle: "Trash", label: "Empty the trash", keywords: "clear wipe bin" },
  { page: "engine", pageTitle: "Engine", label: "Machine architecture", keywords: "terminal linux cpu arch x86 arm 32-bit 64-bit" },
  { page: "v86", pageTitle: "Machine", label: "Guest filesystem", keywords: "linux root unpack reset distro" },
  { page: "v86", pageTitle: "Machine", label: "v86 network", keywords: "relay wisp network internet" },
  { page: "storage", pageTitle: "Storage", label: "Disk usage", keywords: "space quota bytes indexeddb" },
  { page: "storage", pageTitle: "Storage", label: "Export filesystem", keywords: "backup snapshot download tar zenfs save" },
  { page: "storage", pageTitle: "Storage", label: "Import filesystem", keywords: "restore snapshot upload tar zenfs load backup" },
  { page: "storage", pageTitle: "Storage", label: "Factory reset", keywords: "erase wipe delete everything" },
  { page: "about", pageTitle: "About", label: "System information", keywords: "version build vendor engines" },
  { page: "developer", pageTitle: "Developer", label: "Developer console", keywords: "eruda console debug inspect javascript" },
  { page: "ai", pageTitle: "AI", label: "AI provider access", keywords: "assistant OpenRouter Pollinations Hugging Face model api key oauth login" },
];

export function openSettings(win: Win, startPage?: string): void {
  const root = el("div", "app-root");
  const status = el("div", "app-statusbar", "Dragon86 · stored locally in your browser");

  const shell = el("div", "settings-shell");
  const nav = el("div", "settings-nav");
  const navScroll = el("div", "settings-nav-scroll");
  nav.append(navScroll);
  const pane = el("div", "settings-pane");

  const searchWrap = el("div", "settings-search");
  searchWrap.innerHTML = icon("search").innerHTML;
  const searchInput = el("input", "input");
  searchInput.type = "search";
  searchInput.placeholder = "Search settings";
  searchInput.spellcheck = false;
  searchWrap.append(searchInput);

  const content = el("div", "settings-content");
  const header = el("div", "settings-header");
  header.append(el("h1", undefined, "Settings"), searchWrap);
  pane.append(header, content);

  shell.append(nav, pane);
  root.append(shell, status);
  win.el.append(root);

  let current = startPage ?? "appearance";

  /* ---------- pages ---------- */

  const pages: Page[] = [
    {
      id: "appearance",
      title: "Appearance",
      icon: "wallpaper",
      group: "Personal",
      keywords: "theme colour wallpaper icons",
      render: renderAppearance,
    },
    {
      id: "apps",
      title: "Apps",
      icon: "store",
      group: "Apps",
      keywords: "default apps installed store",
      render: renderApps,
    },
    {
      id: "trash",
      title: "Trash",
      icon: "trash",
      group: "Apps",
      keywords: "trash password lock bin",
      render: renderTrash,
    },
    {
      id: "engine",
      title: "Engine",
      icon: "terminal",
      group: "System",
      keywords: "terminal architecture cpu x86 arm emulator",
      render: renderEngine,
    },
    {
      id: "v86",
      title: "Machine",
      icon: "linux",
      group: "System",
      keywords: "linux guest filesystem network relay",
      render: renderV86,
    },
    {
      id: "storage",
      title: "Storage",
      icon: "save",
      group: "System",
      keywords: "disk space reset wipe",
      render: renderStorage,
    },
    {
      id: "developer",
      title: "Developer",
      icon: "terminal",
      group: "System",
      keywords: "debug console eruda developer",
      render: renderDeveloper,
    },
    {
      id: "ai",
      title: "AI",
      icon: "robot",
      group: "System",
      keywords: "OpenRouter assistant login model",
      render: renderAi,
    },
    {
      id: "about",
      title: "About",
      icon: "info",
      group: "System",
      keywords: "version build facts",
      render: renderAbout,
    },
  ];

  function renderNav(): void {
    navScroll.textContent = "";
    let group = "";
    for (const page of pages) {
      if (page.group !== group) {
        group = page.group;
        navScroll.append(el("div", "settings-nav-group", group));
      }
      const b = el("button", `settings-nav-item ${page.id === current ? "active" : ""}`.trim());
      b.innerHTML = icon(page.icon).outerHTML;
      b.append(el("span", undefined, page.title));
      b.addEventListener("click", () => {
        current = page.id;
        searchInput.value = "";
        renderNav();
        renderPage();
      });
      navScroll.append(b);
    }
  }

  function renderPage(hits?: SearchHit[]): void {
    content.textContent = "";
    content.scrollTop = 0;

    if (hits) {
      content.append(el("h2", "settings-page-title", `${hits.length} result${hits.length === 1 ? "" : "s"}`));
      if (!hits.length) {
        content.append(note("Nothing matches that. Try “theme”, “default apps” or “trash”."));
        return;
      }
      const list = el("div", "settings-results");
      for (const hit of hits) {
        const row = el("button", "settings-result");
        row.append(el("strong", undefined, hit.label), el("span", undefined, hit.pageTitle));
        row.addEventListener("click", () => {
          current = hit.page;
          searchInput.value = "";
          renderNav();
          renderPage();
          /* A result is a promise: land on the page with the control visible. */
          setTimeout(() => {
            const target = content.querySelector<HTMLElement>(`[data-setting="${hit.label}"]`);
            target?.scrollIntoView({ block: "center", behavior: "smooth" });
            target?.classList.add("flash");
          }, 60);
        });
        list.append(row);
      }
      content.append(list);
      return;
    }

    const page = pages.find((p) => p.id === current) ?? pages[0]!;
    const wrap = el("div", "settings-page");
    wrap.append(el("h2", "settings-page-title", page.title));
    page.render(wrap);
    content.append(wrap);
    win.setTitle(`Settings — ${page.title}`);
    status.textContent = "Dragon86 · stored locally in your browser";
  }

  /* ---------- Appearance ---------- */

  function renderAppearance(host: HTMLElement): void {
    host.append(section("Theme", "The colours every window, menu and control uses."));
    const themeGrid = el("div", "theme-grid");
    for (const t of THEMES) {
      const card = el("div", "theme-card");
      const swatch = el("div", "theme-swatch");
      swatch.style.background = t.swatch;
      card.append(swatch, el("div", "name", t.name));
      if (getSettings().theme === t.id) card.classList.add("selected");
      card.addEventListener("click", () => {
        setSettings({ theme: t.id as ThemeId });
        themeGrid.querySelectorAll(".theme-card").forEach((n) => n.classList.remove("selected"));
        card.classList.add("selected");
      });
      themeGrid.append(card);
    }
    host.append(themeGrid);

    host.append(section("Wallpaper", "Applies behind your desktop icons."));
    const wallGrid = el("div", "wall-grid");
    for (const w of WALLPAPERS) {
      const thumb = el("div", "wall-thumb");
      thumb.title = w.name;
      thumb.dataset.setting = "Wallpaper";
      if (w.id === "ember" || w.id === "obsidian") thumb.style.backgroundImage = `var(--wall-${w.id})`;
      else thumb.style.background = w.css;
      if (getSettings().wallpaper === w.id) thumb.classList.add("selected");
      thumb.addEventListener("click", () => {
        setSettings({ wallpaper: w.id });
        wallGrid.querySelectorAll(".wall-thumb").forEach((n) => n.classList.remove("selected"));
        thumb.classList.add("selected");
      });
      wallGrid.append(thumb);
    }
    host.append(wallGrid);

    host.append(section("Desktop", "How much room each icon takes on the grid."));
    const row = el("div", "settings-row");
    row.dataset.setting = "Icon size";
    row.append(el("label", undefined, "Icon size"));
    const choices: { id: "small" | "medium" | "large"; label: string }[] = [
      { id: "small", label: "Small" },
      { id: "medium", label: "Medium" },
      { id: "large", label: "Large" },
    ];
    const seg = el("div", "segmented");
    for (const choice of choices) {
      const b = el("button", `seg ${getSettings().iconSize === choice.id ? "active" : ""}`.trim(), choice.label);
      b.addEventListener("click", () => {
        setSettings({ iconSize: choice.id });
        seg.querySelectorAll(".seg").forEach((n) => n.classList.remove("active"));
        b.classList.add("active");
      });
      seg.append(b);
    }
    row.append(seg);
    host.append(row);
    host.append(note("Icons snap to the grid; drag one anywhere and the drop finds the nearest free cell. “Tidy up icons” on the desktop menu resets the arrangement."));
  }

  /* ---------- Apps ---------- */

  function renderApps(host: HTMLElement): void {
    host.append(
      section(
        "Default apps",
        "What opens each file type when you double-click it. An installed app that declares a type can ask to become its default — this is where you change your mind.",
      ),
    );

    const table = el("div", "defaults-table");
    let redraw = (): void => {};
    const refresh = (): void => {
      redraw();
    };

    redraw = () => {
      table.textContent = "";
      const exts = new Set<string>();
      for (const app of fsAppsWithOpens()) for (const ext of app.opens) exts.add(ext);
      for (const ext of ["txt", "json", "html", "nes", "png", "mp4"]) exts.add(ext);

      if (![...exts].length) {
        table.append(note("No app has claimed a file type yet. Install one from the App Store and it may ask."));
        return;
      }

      for (const ext of [...exts].sort()) {
        const row = el("div", "defaults-row");
        row.append(el("code", "defaults-ext", `.${ext}`));

        const select = el("select", "input defaults-select");
        const candidates = [
          { id: BUILTIN.editor, name: "Text Editor (built-in)" },
          { id: BUILTIN.system, name: "System (built-in viewer)" },
          ...appOpeners(ext).map((o) => ({ id: o.id, name: o.name })),
        ];
        const seen = new Set<string>();
        for (const candidate of candidates) {
          if (seen.has(candidate.id)) continue;
          seen.add(candidate.id);
          const option = el("option", undefined, candidate.name);
          option.value = candidate.id;
          select.append(option);
        }
        const chosen = defaultFor(ext) ?? "";
        select.value = chosen;
        select.addEventListener("change", async () => {
          await setDefault(ext, select.value || null);
        });
        row.append(select);

        const tag = el(
          "span",
          "defaults-tag",
          appOpeners(ext).some((o) => o.id === chosen) ? "app" : "built-in",
        );
        row.append(tag);
        table.append(row);
      }
    };
    refresh();
    host.append(table);

    const askRow = el("div", "settings-row");
    askRow.dataset.setting = "Default apps";
    const askBtn = el("button", "btn", "Let apps ask again");
    askBtn.title = "Clears the record of which apps have already asked to open a file type";
    askBtn.addEventListener("click", async () => {
      await resetAsked();
      askBtn.textContent = "Done ✓";
      setTimeout(() => (askBtn.textContent = "Let apps ask again"), 1400);
    });
    askRow.append(askBtn);
    host.append(askRow);

    host.append(
      section(
        "Installed apps",
        "Everything in ~/system/apps, with the types it opens — plus the fixed apps that ship with the OS.",
      ),
    );
    const listHost = el("div", "app-list");
    const redrawList = (): void => {
      listHost.textContent = "";
      /* Two kinds of app appear here: folders in ~/system/apps, and the fixed
         pages that come with the OS (iframe-apps.json) — Preview is one of
         those now, so it has no folder and no uninstall button, but it still
         deserves a desktop switch. */
      const fixed = staticIframeApps().map((def) => ({
        id: def.id,
        name: def.name,
        sub: def.sub ?? "Fixed app — ships with Dragon86",
        icon: def.icon,
        opens: def.opens ?? [],
        onDesktop: def.onDesktop ?? true,
        dir: null as string | null,
      }));
      const apps = [...fixed, ...getFsApps()];
      if (!apps.length) {
        listHost.append(note("No filesystem apps yet — the App Store has some."));
        return;
      }
      for (const app of apps) {
        const row = el("div", "app-list-row");
        row.append(icon(app.icon, "app-list-icon"));
        const text = el("div", "app-list-text");
        text.append(el("strong", undefined, app.name), el("span", undefined, app.sub || app.id));
        row.append(text);
        const grants = grantedFiles(app.id);
        if (grants.length) {
          const access = el("span", "app-list-opens", `File access: ${grants.join(", ")}`);
          access.title = `This app can read these exact files until this page is reloaded.`;
          row.append(access);
          const revoke = el("button", "btn sm", "Revoke file access");
          revoke.title = `Revoke ${grants.length} temporary file grant${grants.length === 1 ? "" : "s"}`;
          revoke.addEventListener("click", async () => {
            if (!(await showConfirm("Revoke app file access", `Stop ${app.name} from reading ${grants.join(", ")}?`, true))) return;
            revokeFileGrant(app.id);
            redrawList();
          });
          row.append(revoke);
        }
        if (app.opens.length) {
          row.append(el("span", "app-list-opens", app.opens.map((o) => `.${o}`).join(" ")));
        }
        row.append(
          el(
            "code",
            "app-list-dir",
            app.dir ? app.dir.replace(vfs.HOME, "~") : "fixed page",
          ),
        );

        /* An app and a desktop icon are separate things: this is where you
           say which apps earn a shortcut, without uninstalling anything. */
        const shown = onDesktop(app.id, app.onDesktop);
        const toggle = el("button", "btn sm app-list-desktop", shown ? "On desktop" : "Off desktop");
        toggle.title = shown
          ? "Remove this app's icon from the desktop (the app stays installed)"
          : "Put this app's icon on the desktop";
        toggle.setAttribute("aria-pressed", String(shown));
        toggle.addEventListener("click", async () => {
          await setOnDesktop(app.id, !shown);
          redrawList();
        });
        row.append(toggle);
        listHost.append(row);
      }
    };
    void loadDesktopPrefs().then(redrawList);
    redrawList();
    const off = onFsAppsChange(redrawList);
    win.setOnClose(off);
    host.append(listHost);

    host.append(section("App Store", "Where the store reads its catalog from."));
    const storeRow = el("div", "settings-row");
    storeRow.dataset.setting = "App Store catalog";
    storeRow.append(el("label", undefined, "Catalog"));
    const storeInput = el("input", "input");
    storeInput.placeholder = "store.json next to the OS";
    storeInput.value = getSettings().storeUrl;
    const saveStore = el("button", "btn", "Save");
    saveStore.addEventListener("click", () => {
      setSettings({ storeUrl: storeInput.value.trim() });
      storeInput.value = getSettings().storeUrl;
      saveStore.textContent = "Saved ✓";
      setTimeout(() => (saveStore.textContent = "Save"), 1400);
    });
    storeRow.append(storeInput, saveStore);
    host.append(storeRow);
    host.append(
      note(
        "Leave it empty to use store.json beside Dragon86. It can be any URL or relative path that returns { \"apps\": [ … ] } — the store installs each app's listed files into system/apps/.",
      ),
    );
  }

  /* ---------- Trash ---------- */

  function renderTrash(host: HTMLElement): void {
    host.append(
      section(
        "Trash",
        "Deleting a file moves it to ~/trash instead of destroying it. The trash is emptied every time Dragon86 is opened, and it is locked: opening it needs a passphrase you set here.",
      ),
    );

    const count = el("div", "settings-note", "Counting…");
    void trashCount().then((n) => {
      count.textContent = n
        ? `${n} item${n === 1 ? "" : "s"} in the trash right now.`
        : "The trash is empty.";
    });

    const pwRow = el("div", "settings-row");
    pwRow.dataset.setting = "Trash passphrase";
    pwRow.append(el("label", undefined, "Passphrase"));
    const statusText = el("span", "settings-note", hasPassword() ? "Set" : "Not set yet");
    const setBtn = el("button", "btn", hasPassword() ? "Change" : "Set a passphrase");
    setBtn.addEventListener("click", async () => {
      if (hasPassword()) {
        const current = await showInput("Trash passphrase", "Enter your current passphrase:", "");
        if (current === null) return;
        if (!(await checkPassword(current))) {
          statusText.textContent = "That was not it — nothing changed.";
          return;
        }
      }
      const next = await showInput(
        "Trash passphrase",
        "New passphrase. It is stored as a hash on this device only; there is no recovery.",
        "",
      );
      if (!next || next.length < 3) {
        statusText.textContent = "Too short — nothing changed.";
        return;
      }
      await setPassword(next);
      statusText.textContent = "Set";
      logInfo("os", "trash passphrase updated");
    });
    pwRow.append(statusText, setBtn);
    host.append(pwRow);

    const emptyRow = el("div", "settings-row");
    emptyRow.dataset.setting = "Empty the trash";
    const emptyBtn = el("button", "btn danger", "Empty the trash now");
    emptyBtn.addEventListener("click", async () => {
      const ok = await showConfirm("Empty the trash", "Delete everything in the trash for good?", true);
      if (!ok) return;
      const n = await emptyTrash();
      count.textContent = n ? "Emptied." : "It was already empty.";
    });
    emptyRow.append(emptyBtn);
    host.append(emptyRow);
    host.append(count);
    host.append(
      note(
        `Files live in ${TRASH}. Anything in it disappears on the next page load, whether you emptied it or not.`,
      ),
    );
  }

  /* ---------- Engine ---------- */

  function renderEngine(host: HTMLElement): void {
    host.append(
      section(
        "Machine architecture",
        "The CPU the Terminal's machine has. Dragon86 picks the right emulator behind the scenes — " +
          "you choose hardware, not software. Takes effect the next time a Terminal connects (hit Reconnect in an open one).",
      ),
    );
    const modeRow = el("div", "settings-row");
    modeRow.dataset.setting = "Machine architecture";
    modeRow.append(el("label", undefined, "Architecture"));
    const modes: { id: MachineArch; label: string; blurb: string }[] = [
      {
        id: "x86_32",
        label: "x86 (32-bit)",
        blurb: "Default. Boots the installed Arch userland; runs on every browser Dragon86 targets.",
      },
      {
        id: "x86_64",
        label: "x86-64",
        blurb:
          "A 64-bit x86 machine. It boots the same installed 32-bit distro, the way real x86-64 hardware boots a 32-bit OS.",
      },
      {
        id: "riscv64",
        label: "RISC-V 64",
        blurb:
          "A RISC-V 64 machine (the rv64.js emulator). Boots Alpine Linux (RISC-V 64) from the App Store — serial console only; this machine has no display device.",
      },
      {
        id: "arm64",
        label: "ARM64",
        blurb:
          "An ARM64 machine (the QEMU-virt board). Boots NetBSD (ARM64) from the App Store — a real disk image in browser storage, serial console only; log in as root.",
      },
      {
        id: "arm32",
        label: "ARM32",
        blurb:
          "A 32-bit ARM machine (the same QEMU-virt board, ARMv7). Boots Alpine Linux (ARM32) from the App Store — a real disk image in browser storage, serial console only; log in as root.",
      },
    ];
    const seg = el("div", "segmented");
    const noteEl = el("div", "settings-note");
    const applyMode = (mode: MachineArch): void => {
      if (getSettings().arch !== mode) setSettings({ arch: mode });
      seg.querySelectorAll(".seg").forEach((n) => n.classList.remove("active"));
      seg.querySelector(`[data-mode="${mode}"]`)?.classList.add("active");
      noteEl.textContent = modes.find((m) => m.id === mode)?.blurb ?? "";
    };
    for (const mode of modes) {
      const b = el("button", `seg ${getSettings().arch === mode.id ? "active" : ""}`.trim(), mode.label);
      b.dataset.mode = mode.id;
      b.addEventListener("click", () => applyMode(mode.id));
      seg.append(b);
    }
    noteEl.textContent = modes.find((m) => m.id === getSettings().arch)?.blurb ?? "";
    modeRow.append(seg);
    host.append(modeRow, noteEl);
  }

  /* ---------- machine ---------- */

  function renderV86(host: HTMLElement): void {
    host.append(
      section(
        "Guest filesystem",
        "The guest's / is YOUR / — the same root Files shows, with the distro unpacked into it from the vendored kernel and initramfs. Everything the distro runs is a file you can open here.",
      ),
    );
    const info = el("div", "settings-note");
    const refreshRoot = async (): Promise<void> => {
      const data = await guestRootInfo(vfs.GUEST_ROOT);
      info.textContent = data
        ? `${data.files.toLocaleString()} files, unpacked ${new Date(data.at).toLocaleString()}. Your home (/home/user) is inside it — Documents, Downloads and Desktop included.`
        : "No operating system installed — get Arch Linux (x86) from the App Store.";
    };
    void refreshRoot();
    host.append(info);

    const row = el("div", "settings-row");
    row.dataset.setting = "Guest filesystem";
    const reseedBtn = el("button", "btn", "Re-unpack the distro");
    reseedBtn.title = "Extract the installed distro into / again, right now (repairs a broken root)";
    reseedBtn.addEventListener("click", () => {
      /* Done here and now, not "on the next boot": first-time installs live
         in the App Store, so a dropped marker alone would just make the
         Terminal say "no OS installed". Drop it, then re-unpack over the
         existing tree immediately. */
      reseedBtn.disabled = true;
      /* Remember WHICH distro is installed before dropping the marker —
         the marker is where that answer lives, and re-unpacking must put
         back the same OS, not silently swap in the 32-bit default. */
      void installedDistro(vfs.GUEST_ROOT)
        .then((distro) =>
          resetGuestRoot(vfs.GUEST_ROOT).then(() =>
            ensureGuestRoot(vfs.GUEST_ROOT, {
              install: true,
              force: true,
              ...(distro ? { distro } : {}),
              status: (text) => {
                info.textContent = text;
              },
            }),
          ),
        )
        .then(refreshRoot)
        .catch((err: Error) => {
          info.textContent = `Re-unpack failed: ${err.message}`;
        })
        .finally(() => {
          reseedBtn.disabled = false;
        });
    });
    row.append(reseedBtn);
    host.append(row);

    host.append(section("Network", "The shared relay carries traffic for the emulated network card; it is separate from Dragon86 Files and 9P."));
    const relayCard = el("div", "settings-relay-card");
    const relayMark = el("div", "settings-relay-mark", "↗");
    const relayCopy = el("div", "settings-relay-copy");
    relayCopy.append(el("strong", undefined, "Shared secure Wisp relay"));
    relayCopy.append(el("p", undefined, `The same WSS endpoint as Scramjet: ${SHARED_WISP_WSS}. v86 uses the secure Wisp protocol on that socket.`));
    relayCard.append(relayMark, relayCopy, el("span", "settings-relay-badge", "WSS · Wisp"));
    host.append(relayCard);

    const netRow = el("div", "settings-row settings-relay-controls");
    netRow.dataset.setting = "v86 network";
    const relayField = el("div", "settings-relay-field");
    const relayLabel = el("label", undefined, "WSS relay address");
    const netInput = el("input", "input");
    netInput.id = `v86-relay-url-${win.id}`;
    relayLabel.setAttribute("for", netInput.id);
    netInput.type = "url";
    netInput.placeholder = SHARED_WISP_WSS;
    netInput.setAttribute("aria-label", "WSS relay address");
    netInput.value = displayV86Relay(getSettings().v86Network);
    relayField.append(relayLabel, netInput);
    const saveNet = el("button", "btn primary", "Save relay");
    saveNet.addEventListener("click", () => {
      setSettings({ v86Network: normalizeV86Relay(netInput.value.trim()) || "off" });
      netInput.value = displayV86Relay(getSettings().v86Network);
      saveNet.textContent = "Saved ✓";
      setTimeout(() => (saveNet.textContent = "Save relay"), 1400);
    });
    const sharedNet = el("button", "btn", "Use shared");
    sharedNet.title = "Use the same secure Wisp endpoint as Scramjet";
    sharedNet.addEventListener("click", () => {
      netInput.value = SHARED_WISP_WSS;
      setSettings({ v86Network: normalizeV86Relay(SHARED_WISP_WSS) });
    });
    const offNet = el("button", "btn", "Network off");
    offNet.addEventListener("click", () => {
      setSettings({ v86Network: "off" });
      netInput.value = "off";
    });
    const testNet = el("button", "btn", "Test connection");
    const netResult = el("div", "settings-note settings-relay-result", "Test the relay here; network changes apply the next time the guest starts.");
    testNet.addEventListener("click", () => {
      testNet.disabled = true;
      const relay = normalizeV86Relay(netInput.value.trim());
      netResult.textContent = `Checking ${relayBackendName(relay)} relay…`;
      void probeRelay(relay)
        .then((r) => {
          netResult.textContent = `${r.message} (${r.ms} ms)`;
        })
        .catch((err) => {
          netResult.textContent = `Failed: ${(err as Error).message}`;
        })
        .finally(() => {
          testNet.disabled = false;
        });
    });
    netRow.append(relayField, sharedNet, saveNet, offNet, testNet);
    host.append(netRow, netResult);
    host.append(note("Use a Wisp URL for the shared relay, or a wsproxy URL for a compatible wsproxy server. In the guest, /networking.sh brings the card up. Public relays are shared; use a server you trust."));
  }

  /* ---------- Storage ---------- */

  /**
   * Whether the browser may keep this origin's storage (IndexedDB, OPFS, Cache)
   * under pressure. Safari can purge script-written storage after 7 days of
   * no use unless the origin is persistent or installed to the Home Screen, so
   * on Safari the answer is shown as a warning. Asking is a user action: the
   * browser may show a prompt, so we never ask at boot.
   */
  function renderPersistence(): HTMLElement {
    const row = el("div", "settings-row");
    row.dataset.setting = "Keep disk in this browser";
    const note = el("div", "settings-note", "Checking whether the browser keeps this disk…");
    const btn = el("button", "btn", "Ask the browser to keep this disk");
    btn.hidden = true;
    const isSafari = /Safari\//.test(navigator.userAgent) && !/Chrome|Chromium|Android|CriOS|FxiOS|Edg\//.test(navigator.userAgent);
    const paint = (persisted: boolean | null): void => {
      if (persisted === null) {
        note.textContent = "This browser does not say whether it keeps this disk.";
        return;
      }
      if (persisted) {
        note.textContent = "The browser will keep this disk. It will not clear it to free space.";
        btn.hidden = true;
        return;
      }
      btn.hidden = false;
      note.textContent = isSafari
        ? "Safari may delete this disk after 7 days without a visit unless you add Dragon86 to your Home Screen. Export a snapshot regularly as a backup."
        : "The browser may clear this disk when space is low. Export a snapshot regularly as a backup.";
      if (isSafari) note.classList.add("warn");
    };
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        const granted = await navigator.storage?.persist?.();
        paint(granted === true ? true : await persistedOrNull());
        if (granted === false) note.textContent = "The browser said no. Export snapshots as a backup.";
      } catch {
        note.textContent = "The browser would not change this setting.";
      } finally {
        btn.disabled = false;
      }
    });
    async function persistedOrNull(): Promise<boolean | null> {
      const p = await navigator.storage?.persisted?.();
      return typeof p === "boolean" ? p : null;
    }
    row.append(note, btn);
    void persistedOrNull().then(paint, () => paint(null));
    return row;
  }

  function renderStorage(host: HTMLElement): void {
    host.append(section("Disk", "Your files live in this browser's IndexedDB — no account, no server."));
    const usage = el("div", "settings-note", "Measuring…");
    host.append(usage);
    void (async () => {
      try {
        const estimate = await navigator.storage?.estimate?.();
        if (!estimate) {
          usage.textContent = "This browser does not report disk usage.";
          return;
        }
        const used = estimate.usage ?? 0;
        const quota = estimate.quota ?? 0;
        usage.textContent = quota
          ? `${formatBytes(used)} used of ${formatBytes(quota)} available (${Math.round((used / quota) * 100)}%).`
          : `${formatBytes(used)} used.`;
        if (quota) {
          const bar = el("div", "usage-bar");
          const fill = el("div", "usage-fill");
          fill.style.width = `${Math.min(100, Math.round((used / quota) * 100))}%`;
          bar.append(fill);
          usage.after(bar);
        }
      } catch {
        usage.textContent = "This browser does not report disk usage.";
      }
    })();

    host.append(renderPersistence());

    host.append(section("Snapshots", "Take the whole filesystem with you — or bring one back."));
    const exportRow = el("div", "settings-row");
    exportRow.dataset.setting = "Export filesystem";
    const exportBtn = el("button", "btn", "Export filesystem");
    const exportNote = el("div", "settings-note", "");
    exportBtn.addEventListener("click", async () => {
      exportBtn.disabled = true;
      exportBtn.textContent = "Exporting…";
      try {
        const { blob, files, bytes } = await exportFsSnapshot((p) => {
          exportNote.textContent = `Packing… ${p.files} entries, ${formatBytes(p.bytes)} so far (${p.path})`;
        });
        downloadBlob(blob, snapshotFilename());
        exportNote.textContent = `Done: ${files} entries, ${formatBytes(bytes)} of file data → ${formatBytes(blob.size)} compressed. The download is in your browser's Downloads.`;
        logInfo("os", `filesystem exported: ${files} entries, ${bytes} bytes (${blob.size} compressed)`);
      } catch (err) {
        exportNote.textContent = `Export failed: ${(err as Error).message}`;
      } finally {
        exportBtn.disabled = false;
        exportBtn.textContent = "Export filesystem";
      }
    });
    exportRow.append(exportBtn);
    host.append(exportRow);
    host.append(
      note(
        "Downloads a snapshot of the ZenFS state as a .tar.gz — every file in / and /home, symlinks and permission bits included, exactly as they are right now. /tmp is skipped (it is in-memory scratch that empties on reload). With a distro installed this is the whole OS tree, so expect a big file.",
      ),
    );
    host.append(exportNote);

    const importRow = el("div", "settings-row");
    importRow.dataset.setting = "Import filesystem";
    const importBtn = el("button", "btn", "Import filesystem");
    const importNote = el("div", "settings-note", "");
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = ".tar.gz,.tgz,.tar,application/gzip,application/x-tar";
    picker.style.display = "none";
    importBtn.addEventListener("click", () => {
      picker.value = "";
      picker.click();
    });
    picker.addEventListener("change", async () => {
      const file = picker.files?.[0];
      if (!file) return;
      importNote.textContent = `Validating ${file.name} before changing the filesystem…`;
      let preview: SnapshotInspection;
      try {
        preview = await inspectFsSnapshot(file);
      } catch (err) {
        importNote.textContent = `Archive validation failed; nothing was changed: ${(err as Error).message}`;
        return;
      }
      const examples = preview.samplePaths.length ? `\n\nExamples: ${preview.samplePaths.join(", ")}` : "";
      const skipped = preview.skipped ? `\n\n${preview.skipped} unsupported, unsafe, or scratch-path entr${preview.skipped === 1 ? "y will" : "ies will"} be skipped.` : "";
      const ok = await showConfirm(
        "Import filesystem",
        `Archive validated: ${preview.entries} entries and ${formatBytes(preview.bytes)} of file data will be restored from "${file.name}". Same-path entries are replaced; other files stay untouched.${examples}${skipped}\n\nDragon86 will first download a safety snapshot of the current filesystem. For an exact restore, factory reset first and import after the reload.`,
        true,
      );
      if (!ok) {
        importNote.textContent = "Import cancelled; the filesystem was not changed.";
        return;
      }
      importBtn.disabled = true;
      importBtn.textContent = "Importing…";
      let safetyFilename: string | null = null;
      try {
        importNote.textContent = "Creating a pre-restore recovery snapshot…";
        const before = await exportFsSnapshot((p) => {
          importNote.textContent = `Packing safety snapshot… ${p.files} entries, ${formatBytes(p.bytes)} (${p.path})`;
        });
        const snapshotName = snapshotFilename(new Date(), "pre-restore");
        downloadBlob(before.blob, snapshotName);
        safetyFilename = snapshotName;
        logInfo("os", `pre-restore safety snapshot downloaded as ${snapshotName}: ${before.files} entries, ${before.bytes} bytes`);
        const { files, bytes, skipped } = await importFsSnapshot(file, (p) => {
          importNote.textContent = `Restoring… ${p.files} entries, ${formatBytes(p.bytes)} so far (${p.path})`;
        });
        logInfo("os", `filesystem imported: ${files} entries, ${bytes} bytes, ${skipped} skipped`);
        importNote.textContent = `Done: ${files} entries, ${formatBytes(bytes)} of file data restored${skipped ? ` (${skipped} entries skipped — see the console)` : ""}. Reloading so every app sees the imported state…`;
        setTimeout(() => window.location.reload(), 1500);
      } catch (err) {
        importNote.textContent = `Import failed: ${(err as Error).message}${safetyFilename ? ` The safety snapshot was downloaded as ${safetyFilename}; if any entries were written, import that snapshot to recover.` : " No safety snapshot was completed."}`;
        importBtn.disabled = false;
        importBtn.textContent = "Import filesystem";
      }
    });
    importRow.append(importBtn, picker);
    host.append(importRow);
    host.append(
      note(
        "Restores a snapshot .tar.gz into ZenFS — the files it contains are written back exactly where they were, symlinks and permission bits included. Plain .tar and archives made by real tar (GNU or POSIX format) work too. Entries under /tmp are skipped, and paths that try to climb out of the tree are refused.",
      ),
    );
    host.append(importNote);

    host.append(section("Danger zone", "This cannot be undone."));
    const row = el("div", "settings-row");
    row.dataset.setting = "Factory reset";
    const resetBtn = el("button", "btn danger", "Factory reset");
    resetBtn.addEventListener("click", async () => {
      const ok = await showConfirm(
        "Factory reset",
        "Erase the virtual hard drive and all settings? This cannot be undone.",
        true,
      );
      if (ok) await vfs.factoryReset();
    });
    row.append(resetBtn);
    host.append(row);
    host.append(note("Wipes the filesystem (browser storage) and every Dragon86 setting, then reloads."));
  }

  /* ---------- About ---------- */

  function renderDeveloper(host: HTMLElement): void {
    const settings = getSettings();
    host.append(section("Developer console", "Eruda is bundled locally with Dragon86. When enabled, it loads at startup and provides browser-side console, element, network and resource inspection."));
    const row = el("div", "settings-row");
    row.append(el("label", undefined, "Enable Eruda developer console"));
    const toggle = el("button", "btn sm", settings.devConsole ? "On" : "Off");
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-checked", String(settings.devConsole));
    toggle.addEventListener("click", async () => {
      const enabled = !getSettings().devConsole;
      setSettings({ devConsole: enabled });
      toggle.textContent = enabled ? "On" : "Off";
      toggle.setAttribute("aria-checked", String(enabled));
      if (enabled) {
        const { startDeveloperConsole } = await import("../core/eruda");
        await startDeveloperConsole();
      } else {
        const { stopDeveloperConsole } = await import("../core/eruda");
        stopDeveloperConsole();
      }
    });
    row.append(toggle);
    host.append(row, note("Eruda runs from public/vendor/eruda; no third-party script is fetched. Reloading applies the startup preference."));

    host.append(section("Diagnostics", "Copy a small local report for troubleshooting. It includes browser capabilities and deployment details, not filesystem contents, saved URLs, or credentials."));
    const report = el("pre", "settings-note");
    report.style.whiteSpace = "pre-wrap";
    report.style.overflowWrap = "anywhere";
    const copy = el("button", "btn", "Refresh and copy diagnostics");
    copy.addEventListener("click", async () => {
      const storage = await navigator.storage?.estimate?.().catch(() => undefined);
      const data = {
        ...isolationReport(),
        baseUrl: import.meta.env.BASE_URL,
        storage: storage ? { usage: storage.usage ?? null, quota: storage.quota ?? null } : null,
        filesystemApps: getFsApps().length,
        timestamp: new Date().toISOString(),
      };
      const text = JSON.stringify(data, null, 2);
      report.textContent = text;
      try {
        await navigator.clipboard.writeText(text);
        copy.textContent = "Copied diagnostics";
      } catch {
        copy.textContent = "Report ready — select and copy the text";
      }
    });
    host.append(copy, report);
  }

  function renderAi(host: HTMLElement): void {
    host.append(section("AI provider access", "Connect OpenRouter here, or select Pollinations.ai or Hugging Face in the Dragon86 AI app and enter that provider’s API key. OpenRouter stays in browser storage; Pollinations and Hugging Face credentials are session-scoped. Requests go directly to the selected provider."));
    const status = el("p", "settings-blurb", localStorage.getItem("dragon86.openrouter.error") ?? (localStorage.getItem("dragon86.openrouter.key") ? "Connected to OpenRouter on this browser." : "Not connected."));
    const connect = el("button", "btn primary", "Sign in to OpenRouter");
    connect.addEventListener("click", async () => {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const verifier = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      localStorage.removeItem("dragon86.openrouter.error");
      localStorage.setItem("dragon86.openrouter.verifier", verifier);
      const callback = `${location.origin}${location.pathname}?openrouter_callback=1`;
      const url = new URL("https://openrouter.ai/auth");
      url.searchParams.set("callback_url", callback);
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      location.assign(url.href);
    });
    const disconnect = el("button", "btn", "Disconnect");
    disconnect.addEventListener("click", () => { localStorage.removeItem("dragon86.openrouter.key"); localStorage.removeItem("dragon86.openrouter.error"); status.textContent = "Not connected."; });
    host.append(status, connect, disconnect, note("OpenRouter sign-in uses its PKCE flow. Model/API charges and provider policies are managed by your OpenRouter account."));

  }

  function renderAbout(host: HTMLElement): void {
    host.append(section("About this machine", "What you are looking at."));
    const table = el("table", "about-table");
    const facts: [string, string][] = [
      ["OS", "Dragon86 0.15.0 (dev build)"],
      ["Vendor", "Dragon Gaming Platforms"],
      ["Machine", "x86 (32-bit) · x86-64 · ARM64 (no OS installed) — emulated in-page"],
      ["Filesystem", "ZenFS · IndexedDB + /tmp in memory"],
      ["Storage", "Local to this browser — no account, no server"],
      [
        "Isolation",
        window.crossOriginIsolated
          ? "ON — COOP/COEP from the coi service worker"
          : "off — not needed by the current engine",
      ],
      [
        "Service worker",
        navigator.serviceWorker?.controller
          ? `controlling this page (${navigator.serviceWorker.controller.scriptURL.split("/").pop()})`
          : "not controlling this page",
      ],
      ["Filesystem apps", `${getFsApps().length} installed`],
      ["Themes", THEMES.map((t) => t.name).join(", ")],
      ["Terminal", "xterm.js 6 · bridge protocol v1"],
    ];
    for (const [k, v] of facts) {
      const tr = el("tr");
      tr.append(el("td", undefined, k), el("td", undefined, v));
      table.append(tr);
    }
    host.append(table);
  }

  /* ---------- shared bits ---------- */

  function section(title: string, blurb: string): HTMLElement {
    const box = el("div", "settings-section");
    box.append(el("h2", undefined, title), el("p", "settings-blurb", blurb));
    return box;
  }

  function note(text: string): HTMLElement {
    return el("div", "settings-note", text);
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1048576).toFixed(1)} MB`;
    return `${(bytes / 1073741824).toFixed(2)} GB`;
  }

  /* ---------- search ---------- */

  searchInput.addEventListener("input", () => {
    const q = searchInput.value.trim().toLowerCase();
    if (!q) {
      renderPage();
      return;
    }
    const hits = SEARCH_INDEX.filter((hit) =>
      `${hit.label} ${hit.pageTitle} ${hit.keywords}`.toLowerCase().includes(q),
    );
    renderPage(hits);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      searchInput.value = "";
      renderPage();
    }
  });

  void loadDefaults();
  /* Deep links (Settings → Default apps from a file's menu) land on a page. */
  if (startPage && pages.some((p) => p.id === startPage)) current = startPage;
  renderNav();
  renderPage();
}
