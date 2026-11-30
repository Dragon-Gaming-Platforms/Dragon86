/**
 * Engine Viewer — the machine's own screen.
 *
 * The Terminal shows the v86 guest's *serial* console: a byte stream. The
 * machine also has a VGA display, which is what the BIOS draws on and what
 * the kernel logs to (the guest is booted with `console=tty0 console=ttyS0`).
 * This window mirrors that display, live, on a canvas.
 *
 * How it shows the screen: it mounts the emulator's *own* display element
 * (bridge/v86.ts gives v86 a container, v86's screen adapter draws into it —
 * the same renderer copy.sh/v86 uses). Text comes out as coloured rows in a
 * div with a blinking cursor, graphical modes as a canvas underneath, and the
 * window scales that to fit. Nothing is re-drawn here, so the colours, the
 * font metrics and the cursor are the machine's, not an imitation.
 *
 * It is writable, too. Keys pressed while the screen has focus are sent to the
 * emulated PS/2 keyboard (bridge/v86-keys.ts) and land on the guest's VGA
 * console, which runs a login shell of its own on tty1 — a second terminal on
 * the same machine, not a picture of one. Ctrl-C, Ctrl-D, Tab completion,
 * arrows in the line editor and `vim` all work, because the guest's own
 * keyboard driver is doing the decoding. The page never sees those keys.
 *
 * The canvas below is the fallback for a backend with no element of its own
 * (and for tests): it mirrors the text buffer instead, and takes no input.
 *
 * The window never holds a machine *snapshot*: it asks for the current one on
 * every frame. So it can be opened before the Terminal (it attaches when the
 * machine appears), after it (it attaches straight away), and it keeps
 * telling the truth while the machine is booting or after its Terminal has
 * been closed.
 */

import { el } from "../core/dom";
import { logInfo, logWarn } from "../core/log";
import type { Win } from "../core/wm";
import type { EngineScreen, TerminalBackend } from "../bridge/engine";
import { rowsWithText } from "../bridge/v86-screen";
import { scancodesFor, scancodesForEvent, scancodesForText } from "../bridge/v86-keys";
import { retainEngineForViewer } from "../bridge/engine-lifecycle";

/** The machine last handed to the viewer, so the start menu can find one. */
let lastEngine: TerminalBackend | null = null;

/** Called by whoever starts a v86 machine (the Terminal does). */
export function rememberEngine(backend: TerminalBackend | null): void {
  lastEngine = backend;
}

export function engineForViewer(): TerminalBackend | null {
  return lastEngine;
}

/* The colour parsing lives in ansi-text.ts: pure functions, no DOM. */
export { parseRow, plainRow } from "./ansi-text";
import { DEFAULT_BG, parseRow } from "./ansi-text";

/* ---------- the window ---------- */

const FRAME_MS = 140;

/**
 * A machine has exactly one screen element, and an element can be in one
 * place in the document at a time. Two Engine Viewer windows on the same
 * machine would therefore fight over it — each frame re-mounting it into its
 * own stage — so the most recently opened window owns it and the other one
 * says where it went. (The Terminal is unaffected: it draws the serial
 * console, not this.)
 */
let viewerSeq = 0;
let screenOwner: { element: HTMLElement; seq: number; release: () => void } | null = null;

/** What the window can see right now. */
type Look =
  | { state: "none" }
  | { state: "stopped" }
  | { state: "waiting" }
  | { state: "live"; machine: TerminalBackend; screen: EngineScreen | null };

export function openEngineViewer(win: Win, backend?: TerminalBackend | null): void {
  const root = el("div", "app-root engine-viewer");
  const stage = el("div", "engine-stage");
  const canvas = document.createElement("canvas");
  canvas.className = "engine-canvas";
  stage.append(canvas);
  const status = el("div", "app-statusbar");
  status.textContent = "Engine Viewer — looking for a machine…";
  const hint = el(
    "div",
    "engine-hint",
    "The machine's own console — click it and type. Keys go to the guest's keyboard; " +
      "it has its own login shell here, separate from the Terminal's. Gamepad: focus this screen, then use the D-pad or left stick; A/B/X/Y map to Enter/Escape/Space/Tab.",
  );
  root.append(stage, hint, status);
  win.el.append(root);

  const ctx = canvas.getContext("2d");
  const seen = { key: "", scale: 0 };
  let timer: number | null = null;
  let gamepadTimer: number | null = null;
  let alive = true;
  /** The machine's own display element, once it has one. */
  let mounted: HTMLElement | null = null;
  /** This window's place in the queue; the newest one gets the screen. */
  const seq = ++viewerSeq;
  /** Take the keyboard as soon as the screen is on the page (see mount). */
  let wantsFocus = true;
  let retainedMachine: TerminalBackend | null = null;
  let releaseMachine: () => void = () => {};

  /**
   * Which machine to show: the most recently attached one (attach is the
   * latest statement of intent — the Terminal calls it whenever it starts a
   * machine), falling back to the machine this window was opened from.
   * There is no chain past that: an older machine that is still running must
   * not stand in for the one that was just pointed at.
   */
  const current = (): TerminalBackend | null => engineForViewer() ?? backend ?? null;
  const syncMachineLease = (): void => {
    const next = current();
    if (next === retainedMachine) return;
    releaseMachine();
    retainedMachine = next;
    releaseMachine = next ? retainEngineForViewer(next) : () => {};
  };

  /** True when the backend still owns a live machine. */
  const running = (candidate: TerminalBackend): boolean =>
    candidate.isRunning?.() ?? typeof candidate.getScreen === "function";

  const look = (): Look => {
    const live = current();
    if (!live) return { state: "none" };
    if (!running(live)) return { state: "stopped" };
    return { state: "live", machine: live, screen: live.getScreen?.() ?? null };
  };

  const ELSEWHERE =
    "This machine's screen is open in another Engine Viewer window — close that one to see it here.";
  const NO_MACHINE = "No v86 machine has been started yet — open the Terminal and pick the v86 engine.";
  const STOPPED = "That machine has stopped. Open a Terminal to start a new one.";
  const WAITING = "The machine is running, but its display is not readable yet — it is probably still booting.";

  const blankNotice = (text: string): void => {
    if (!ctx) return;
    const width = stage.clientWidth || 640;
    ctx.fillStyle = DEFAULT_BG;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#7c7c7c";
    ctx.font = "13px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "top";
    /* Wrap by hand: a message that runs off the canvas is not a message. */
    const maxChars = Math.max(24, Math.floor((width - 32) / 7.2));
    const words = text.split(" ");
    let line = "";
    let y = 20;
    for (const word of words) {
      if ((line + word).length > maxChars) {
        ctx.fillText(line.trim(), 16, y);
        y += 19;
        line = "";
      }
      line += `${word} `;
    }
    if (line.trim()) ctx.fillText(line.trim(), 16, y);
  };

  /* ---------- the keyboard ---------- */

  /** True while the keyboard is in the machine's screen (or this window). */
  const focused = (): boolean => {
    const active = document.activeElement;
    return Boolean(active && (active === root || (mounted && active === mounted)));
  };

  /** The machine that should receive keys right now, if any. */
  const keyTarget = (): TerminalBackend | null => {
    const live = current();
    if (!live || !running(live) || !live.sendScancodes) return null;
    return live;
  };

  /**
   * Send one key event to the machine, or let it through. Everything is
   * swallowed while the screen has focus: Ctrl-C belongs to the guest's line
   * editor, `Tab` to its completion, and an arrow key to its history — not to
   * the desktop, the window manager, or the browser's scroll.
   */
  const onKey = (event: KeyboardEvent, down: boolean): void => {
    const live = keyTarget();
    if (!live) return;
    const codes = scancodesForEvent(event, down);
    if (!codes.length) return;
    event.preventDefault();
    /* Also stop it reaching the OS's own shortcut handlers. */
    event.stopPropagation();
    live.sendScancodes?.(codes);
  };

  const onKeyDown = (event: KeyboardEvent) => onKey(event, true);
  const onKeyUp = (event: KeyboardEvent) => onKey(event, false);

  /* Standard Gamepad API mapping shared with the viewer keyboard path:
     D-pad/left stick → arrows; A → Enter; B → Escape; X → Space; Y → Tab.
     Poll only while this viewer owns keyboard focus and always release held
     guest keys on blur/disconnect, so controllers never type into the OS. */
  const gamepadHeld = new Set<string>();
  const pollGamepad = (): void => {
    const live = keyTarget();
    const next = new Set<string>();
    if (focused() && live && navigator.getGamepads) {
      const pad = Array.from(navigator.getGamepads()).find((candidate) => candidate?.connected);
      if (pad) {
        if (pad.axes[0] < -0.55 || pad.buttons[14]?.pressed) next.add("ArrowLeft");
        if (pad.axes[0] > 0.55 || pad.buttons[15]?.pressed) next.add("ArrowRight");
        if (pad.axes[1] < -0.55 || pad.buttons[12]?.pressed) next.add("ArrowUp");
        if (pad.axes[1] > 0.55 || pad.buttons[13]?.pressed) next.add("ArrowDown");
        for (const [index, code] of [[0, "Enter"], [1, "Escape"], [2, "Space"], [3, "Tab"]] as const) {
          if (pad.buttons[index]?.pressed) next.add(code);
        }
      }
    }
    const target = keyTarget();
    for (const code of gamepadHeld) if (!next.has(code)) target?.sendScancodes?.(scancodesFor(code, false));
    for (const code of next) if (!gamepadHeld.has(code)) target?.sendScancodes?.(scancodesFor(code, true));
    gamepadHeld.clear();
    for (const code of next) gamepadHeld.add(code);
  };

  /**
   * Pasting into the console: a text console has no "insert this string" call,
   * so the text is typed — one keystroke at a time, Shift and all. Without
   * this, paste on a focused console would silently do nothing.
   */
  const onPaste = (event: ClipboardEvent): void => {
    const live = keyTarget();
    if (!live) return;
    const text = event.clipboardData?.getData("text");
    if (!text) return;
    event.preventDefault();
    event.stopPropagation();
    for (const codes of scancodesForText(text)) live.sendScancodes?.(codes);
  };

  root.addEventListener("keydown", onKeyDown);
  root.addEventListener("keyup", onKeyUp);
  root.addEventListener("paste", onPaste);

  /** Put the keyboard where the user clicked. */
  const takeFocus = (): void => {
    const target = mounted ?? root;
    if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
  };
  root.addEventListener("pointerdown", takeFocus);
  root.tabIndex = -1;

  /* ---------- the mouse ---------- */

  /** The machine that should receive pointer input right now, if any. */
  const mouseTarget = (): TerminalBackend | null => {
    const live = current();
    if (!live || !running(live) || !live.sendMouseMove) return null;
    return live;
  };

  /**
   * Pointer events over the machine's display go to its emulated mouse: the
   * movement as PS/2 deltas, the position as an absolute point in the
   * display (which the vmware device hands to a guest whose mouse driver
   * speaks vmmouse — then the guest's cursor sits exactly under the user's,
   * no pointer lock needed). Buttons and the wheel ride along. On a plain
   * text console nothing visible happens, because the guest only reads the
   * mouse once something (an X server, gpm) asks for it — the messages are
   * cheap and honest either way.
   *
   * The display element is scaled to fit the window; deltas are divided
   * back to display pixels, and the absolute point is container-relative so
   * the ratio survives the scaling untouched (vmware maps it to 0–65535).
   */
  /* A finger is not a mouse, and the differences all matter here:
     - a mouse hovers to a spot and THEN clicks; a finger lands and clicks
       at once — so button events carry their position first, or the click
       lands wherever the cursor last was (this is exactly what broke taps
       on iPads: the guest's cursor followed the finger, the clicks did not);
     - iOS reports movementX/movementY as 0 for touch — deltas are computed
       from the last seen position instead;
     - iOS has reported buttons=0 on touch pointerdown — a touch contact IS
       a left button, so it is synthesized when missing;
     - a gesture the browser steals ends in pointercancel, never pointerup —
       without handling it the guest's button stays held down forever. */
  const lastTouch = { id: -1, x: 0, y: 0 };
  const onPointer = (event: PointerEvent): void => {
    const live = mouseTarget();
    if (!live || !mounted) return;
    const rect = mounted.getBoundingClientRect();
    const k = mounted.offsetWidth && rect.width ? rect.width / mounted.offsetWidth : 1;
    const absX = event.clientX - rect.left;
    const absY = event.clientY - rect.top;
    const sendMove = (dx: number, dy: number): void => {
      live.sendMouseMove?.(dx / k, dy / k, absX, absY, rect.width, rect.height);
    };
    if (event.type === "pointermove") {
      if (event.pointerType === "mouse") {
        sendMove(event.movementX, event.movementY);
      } else {
        const dx = lastTouch.id === event.pointerId ? event.clientX - lastTouch.x : 0;
        const dy = lastTouch.id === event.pointerId ? event.clientY - lastTouch.y : 0;
        lastTouch.id = event.pointerId;
        lastTouch.x = event.clientX;
        lastTouch.y = event.clientY;
        sendMove(dx, dy);
      }
      return;
    }
    /* down / up / cancel: position first, then the full button state. */
    sendMove(0, 0);
    let b = event.type === "pointercancel" ? 0 : event.buttons;
    if (event.type === "pointerdown" && event.pointerType !== "mouse") b |= 1;
    live.sendMouseButtons?.(Boolean(b & 1), Boolean(b & 4), Boolean(b & 2));
    if (event.type === "pointerdown") {
      lastTouch.id = event.pointerId;
      lastTouch.x = event.clientX;
      lastTouch.y = event.clientY;
      /* Keep the drag even when it leaves the window mid-move. */
      try {
        stage.setPointerCapture(event.pointerId);
      } catch {
        /* a capture that cannot be taken is not worth a crash */
      }
      event.preventDefault();
    }
  };
  stage.addEventListener("pointermove", onPointer);
  stage.addEventListener("pointerdown", onPointer);
  stage.addEventListener("pointerup", onPointer);
  stage.addEventListener("pointercancel", onPointer);
  const onWheel = (event: WheelEvent): void => {
    const live = mouseTarget();
    if (!live) return;
    event.preventDefault();
    if (event.deltaY) live.sendMouseWheel?.(event.deltaY < 0 ? 1 : -1);
  };
  stage.addEventListener("wheel", onWheel, { passive: false });
  /* The guest owns the right button (a WM's window menu, a browser's context
     menu) — the desktop's own menu would land on top of it. */
  stage.addEventListener("contextmenu", (event) => {
    if (mouseTarget()) event.preventDefault();
  });

  /**
   * Mount the machine's own display element. v86 created it before the machine
   * started and has been drawing into it ever since; it is only now put on
   * screen, which is why opening the viewer late still shows a live console
   * rather than an empty box.
   */
  const release = (): void => {
    mounted?.remove();
    mounted = null;
    seen.scale = 0;
  };

  const mount = (element: HTMLElement | null): void => {
    if (element === mounted) return;
    if (!element) {
      if (screenOwner?.release === release) screenOwner = null;
      release();
      return;
    }
    if (screenOwner && screenOwner.element === element && screenOwner.seq > seq) {
      /* An older window asking for a screen a newer one already shows: leave
         it there. Re-mounting would move it back and forth every frame. */
      release();
      return;
    }
    if (screenOwner?.element === element) screenOwner.release();
    release();
    mounted = element;
    screenOwner = { element, seq, release };
    element.classList.add("engine-screen");
    stage.append(element);
    /* Opened on a running machine: put the keyboard in it straight away, so
       "View Engine" then typing works without a click first. */
    if (wantsFocus) {
      wantsFocus = false;
      takeFocus();
    }
  };

  /**
   * Scale the machine's screen to fill the stage, keeping its aspect ratio.
   * A transform rather than a size: v86 writes the element's width and height
   * itself when the console resizes, and fighting it there causes a jitter
   * loop. `offsetWidth` is the *layout* size, so it is not affected by the
   * transform and there is nothing to feed back.
   */
  const fit = (): number => {
    if (!mounted) return 0;
    const naturalW = mounted.offsetWidth || 0;
    const naturalH = mounted.offsetHeight || 0;
    if (!naturalW || !naturalH) return 0;
    const availW = (stage.clientWidth || 640) - 16;
    const availH = (stage.clientHeight || 400) - 16;
    const scale = Math.max(0.2, Math.min(availW / naturalW, availH / naturalH));
    if (Math.abs(scale - seen.scale) > 0.001) {
      seen.scale = scale;
      mounted.style.transform = `translate(-50%, -50%) scale(${scale})`;
    }
    return scale;
  };

  /** A canvas notice, with the canvas sized to the stage (once per message). */
  const notice = (text: string, key: string): void => {
    const width = stage.clientWidth || 640;
    const height = stage.clientHeight || 400;
    canvas.hidden = false;
    status.textContent = text;
    if (seen.key === key) return;
    seen.key = key;
    canvas.width = Math.max(1, Math.floor(width * (window.devicePixelRatio || 1)));
    canvas.height = Math.max(1, Math.floor(height * (window.devicePixelRatio || 1)));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    if (ctx) {
      ctx.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
    }
    blankNotice(text);
  };

  const paint = (view: Look): void => {
    const width = stage.clientWidth || 640;
    const height = stage.clientHeight || 400;

    if (view.state !== "live") {
      /* No machine, or a machine that has stopped: nothing to mount. */
      mount(null);
      canvas.hidden = false;
      const message =
        view.state === "none" ? NO_MACHINE : view.state === "stopped" ? STOPPED : WAITING;
      status.textContent = message;
      if (seen.key !== view.state) {
        seen.key = view.state;
        canvas.width = Math.max(1, Math.floor(width * (window.devicePixelRatio || 1)));
        canvas.height = Math.max(1, Math.floor(height * (window.devicePixelRatio || 1)));
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
        if (ctx) ctx.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
        blankNotice(message);
      }
      return;
    }

    const element = view.machine.screenElement?.() ?? null;
    if (element) {
      /* The real thing: the machine's own screen, scaled to the window. */
      mount(element);
      if (mounted !== element) {
        notice(ELSEWHERE, "elsewhere");
        return;
      }
      canvas.hidden = true;
      const scale = fit();
      const cols = view.screen?.cols ?? 0;
      const rows = view.screen?.rows ?? 0;
      const size = cols && rows ? ` · ${cols}×${rows} characters` : "";
      const zoom = scale ? ` · ${Math.round(scale * 100)}%` : "";
      const focus = focused() ? "typing goes to the machine" : "click the screen to type";
      status.textContent = `The machine's own screen${size}${zoom} · ${focus}`;
      return;
    }

    /* A backend with no element of its own (a test double, or an engine that
       draws elsewhere): mirror its text buffer instead. */
    mount(null);
    canvas.hidden = false;
    const screen = view.screen;
    if (!screen) {
      status.textContent = WAITING;
      if (seen.key !== "waiting") {
        seen.key = "waiting";
        canvas.width = Math.max(1, Math.floor(width * (window.devicePixelRatio || 1)));
        canvas.height = Math.max(1, Math.floor(height * (window.devicePixelRatio || 1)));
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
        if (ctx) ctx.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
        blankNotice(WAITING);
      }
      return;
    }

    const key = `${screen.cols}x${screen.rows}:${screen.lines.join("\n")}`;
    if (key === seen.key) return;
    seen.key = key;

    if (!ctx) {
      /* No canvas support (or a test harness): still tell the truth. */
      status.textContent = `VGA text screen · ${screen.cols}×${screen.rows} · ${rowsWithText(
        screen,
      )} row(s) with text · this browser cannot draw on a canvas`;
      return;
    }

    /* Fit the grid: a character cell is ~0.6em wide and ~1.2em tall, so the
       whole screen scales to the window without a scrollbar. */
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const fontSize = Math.max(
      6,
      Math.min(width / (screen.cols * 0.62), height / (screen.rows * 1.22)),
    );
    const cellW = fontSize * 0.62;
    const cellH = fontSize * 1.22;
    const gridW = Math.ceil(screen.cols * cellW);
    const gridH = Math.ceil(screen.rows * cellH);

    canvas.width = Math.max(1, Math.floor(gridW * dpr));
    canvas.height = Math.max(1, Math.floor(gridH * dpr));
    canvas.style.width = `${gridW}px`;
    canvas.style.height = `${gridH}px`;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = DEFAULT_BG;
    ctx.fillRect(0, 0, gridW, gridH);
    ctx.textBaseline = "top";
    ctx.font = `${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

    let maxUsedRow = 0;
    for (let row = 0; row < screen.lines.length; row++) {
      const runs = parseRow(screen.lines[row]);
      let col = 0;
      for (const run of runs) {
        if (run.bg !== "transparent") {
          ctx.fillStyle = run.bg;
          ctx.fillRect(col * cellW, row * cellH, run.text.length * cellW, cellH);
        }
        if (run.text.trim()) maxUsedRow = Math.max(maxUsedRow, row);
        ctx.fillStyle = run.fg;
        ctx.fillText(run.text, col * cellW, row * cellH + (cellH - fontSize) / 2);
        col += run.text.length;
      }
    }
    const filled = rowsWithText(screen);
    status.textContent =
      filled === 0
        ? `VGA text screen · ${screen.cols}×${screen.rows} · blank — the guest has not drawn anything here`
        : `VGA text screen · ${screen.cols}×${screen.rows} · ${filled} row(s) of text · last written row ${maxUsedRow + 1}`;
  };

  const tick = () => {
    if (!alive) return;
    try {
      syncMachineLease();
      paint(look());
    } catch (err) {
      logWarn("engine-viewer", "could not read the screen", err);
      alive = false;
      if (timer !== null) window.clearInterval(timer);
    }
  };

  tick();
  timer = window.setInterval(tick, FRAME_MS);
  gamepadTimer = window.setInterval(pollGamepad, 50);
  {
    const live = current();
    logInfo(
      "engine-viewer",
      `opened; machine ${live ? (running(live) ? "running" : "stopped") : "none yet"}`,
    );
  }

  /* Repaint when the window is resized: the grid is fitted to the stage. */
  const observer =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          seen.key = "";
          seen.scale = 0;
          tick();
        })
      : null;
  observer?.observe(stage);

  win.setOnClose(() => {
    alive = false;
    if (gamepadTimer !== null) window.clearInterval(gamepadTimer);
    gamepadTimer = null;
    for (const code of gamepadHeld) current()?.sendScancodes?.(scancodesFor(code, false));
    gamepadHeld.clear();
    releaseMachine();
    releaseMachine = () => {};
    retainedMachine = null;
    root.removeEventListener("keydown", onKeyDown);
    root.removeEventListener("keyup", onKeyUp);
    root.removeEventListener("paste", onPaste);
    root.removeEventListener("pointerdown", takeFocus);
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    observer?.disconnect();
    /* The element belongs to the machine, not to this window: park it back
       out of the document (the Terminal keeps running, and the viewer can be
       opened again). It is not emptied — that is the live console. */
    mount(null);
  });
}
