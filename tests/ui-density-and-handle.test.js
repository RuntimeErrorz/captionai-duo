const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { loadShared } = require("./helpers");

const root = path.resolve(__dirname, "..");
const contentCss = fs.readFileSync(path.join(root, "content.css"), "utf8");
const stateUiSource = fs.readFileSync(path.join(root, "content", "state-ui.js"), "utf8");

function rule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]+)\\}`));
  assert.ok(match, `missing CSS rule: ${selector}`);
  return match[1];
}

function createDragTestHarness() {
  const saved = [];
  const timers = [];
  const makeEl = (tag) => {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag || "div").toUpperCase(),
      id: "",
      className: "",
      textContent: "",
      children: [],
      parentNode: null,
      isConnected: false,
      capturedPointers: [],
      releasedPointers: [],
      style: {
        setProperty(k, v) { this[k] = v; }
      },
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        remove(...names) { names.forEach((n) => classes.delete(n)); },
        toggle(name, force) {
          if (force === undefined) {
            if (classes.has(name)) { classes.delete(name); return false; }
            classes.add(name); return true;
          }
          if (force) classes.add(name); else classes.delete(name);
          return !!force;
        },
        contains(name) { return classes.has(name); }
      },
      appendChild(child) {
        child.parentNode = el;
        child.isConnected = el.isConnected;
        el.children.push(child);
        return child;
      },
      remove() {
        el.isConnected = false;
        if (el.parentNode) {
          el.parentNode.children = el.parentNode.children.filter((c) => c !== el);
          el.parentNode = null;
        }
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, eventInit = {}) {
        const event = {
          type,
          button: 0,
          pointerId: 1,
          clientX: 0,
          clientY: 0,
          currentTarget: el,
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; },
          ...eventInit
        };
        for (const fn of (listeners.get(type) || [])) fn(event);
        return event;
      },
      setPointerCapture(id) { el.capturedPointers.push(id); },
      releasePointerCapture(id) { el.releasedPointers.push(id); },
      getBoundingClientRect() { return { top: 400, left: 100, width: 800, height: 60 }; }
    };
    return el;
  };

  const player = makeEl("div");
  player.id = "movie_player";
  player.isConnected = true;
  player.getBoundingClientRect = () => ({ top: 0, left: 0, width: 1000, height: 500 });

  const context = {
    YTDS_SHARED: loadShared(),
    window: {},
    location: { href: "https://www.youtube.com/watch?v=abcdefghijk" },
    Date,
    Math,
    Number,
    String,
    Set,
    Map,
    Array,
    Object,
    Promise,
    Uint32Array,
    setTimeout(fn) {
      const id = timers.length + 1;
      timers.push({ id, fn, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
    document: {
      documentElement: makeEl("html"),
      createElement: makeEl,
      querySelector(sel) {
        if (sel === "#movie_player" || sel === ".html5-video-player") return player;
        return null;
      }
    },
    chrome: {
      runtime: { id: "test-ext" },
      i18n: { getMessage: () => "" },
      storage: {
        sync: {
          get(_k, cb) { cb({}); },
          set(obj) { saved.push({ ...obj }); }
        },
        onChanged: { addListener() {} }
      }
    },
    captionSession: {},
    observeSemanticLayout() {},
    emitDebug() {},
    stopCueLoop() {},
    stopPlayerToggle() {}
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(stateUiSource, context, { filename: "content/state-ui.js" });
  const overlay = vm.runInContext("ensureOverlay()", context);
  const panel = overlay.children.find((c) => c.className === "ytds-panel");
  const flushTimers = () => {
    for (const entry of timers) {
      if (!entry.cleared) {
        entry.cleared = true;
        entry.fn();
      }
    }
  };
  return { context, overlay, panel, saved, flushTimers };
}

test("subtitle panel becomes vertically draggable when visible without a corner handle", () => {
  assert.doesNotMatch(contentCss, /\.ytds-handle\b/, "corner drag handle CSS should be removed");
  const panel = rule(contentCss, ".ytds-panel");
  assert.match(panel, /pointer-events\s*:\s*none/);
  assert.match(panel, /touch-action\s*:\s*none/);
  assert.match(panel, /user-select\s*:\s*none/);
  assert.match(
    contentCss,
    /#movie_player:not\(\.ytp-autohide\)\s+#ytds-overlay:not\(\.ytds-empty\)\s+\.ytds-panel[\s\S]*?#ytds-overlay\.ytds-dragging\s+\.ytds-panel\s*\{[^}]*pointer-events\s*:\s*auto[^}]*cursor\s*:\s*move\b/
  );
});

test("dragging directly on the subtitle panel moves vertically only, suppresses trailing click, and resets on dblclick", () => {
  const { context, overlay, panel, saved, flushTimers } = createDragTestHarness();
  assert.equal(overlay.children.some((c) => c.className === "ytds-handle"), false);

  // Horizontal-only movement on the subtitle panel must not enter custom mode or suppress click.
  panel.dispatch("pointerdown", { pointerId: 7, clientX: 500, clientY: 430 });
  assert.equal(overlay.classList.contains("ytds-dragging"), true);
  assert.deepEqual(panel.capturedPointers, [7]);

  panel.dispatch("pointermove", { pointerId: 7, clientX: 640, clientY: 431 });
  panel.dispatch("pointerup", { pointerId: 7, clientX: 640, clientY: 431 });
  assert.deepEqual(panel.releasedPointers, [7]);
  assert.equal(overlay.classList.contains("ytds-dragging"), false);
  assert.equal(vm.runInContext("settings.posMode", context), "preset");
  flushTimers();
  assert.equal(saved.length, 0);

  const bareClick = panel.dispatch("click");
  assert.equal(bareClick.propagationStopped, false, "bare click on subtitle should reach the player");

  // Vertical drag on the subtitle panel enters custom mode with horizontal center locked.
  panel.dispatch("pointerdown", { pointerId: 8, clientX: 500, clientY: 430 });
  panel.dispatch("pointermove", { pointerId: 8, clientX: 720, clientY: 250 });
  panel.dispatch("pointerup", { pointerId: 8, clientX: 720, clientY: 250 });

  assert.equal(vm.runInContext("settings.posMode", context), "custom");
  assert.equal(vm.runInContext("settings.posXpct", context), 50);
  assert.equal(vm.runInContext("settings.posYpct", context), 50);
  assert.equal(overlay.style.left, "50%");
  assert.equal(overlay.style.top, "50%");

  const dragClick = panel.dispatch("click");
  assert.equal(dragClick.propagationStopped, true, "trailing click after a real drag must be suppressed");

  flushTimers();
  assert.deepEqual(saved, [{ posMode: "custom", posXpct: 50, posYpct: 50 }]);

  // Double-clicking the subtitle panel resets back to preset mode.
  const dbl = panel.dispatch("dblclick");
  assert.equal(dbl.propagationStopped, true);
  assert.equal(vm.runInContext("settings.posMode", context), "preset");
  assert.deepEqual(saved[saved.length - 1], { posMode: "preset" });
});

test("custom drag anchors to bottom in lower region, top in upper region, and center in middle", () => {
  const { context, overlay, panel, saved, flushTimers } = createDragTestHarness();
  // Player height is 500px; overlay rect is top: 400, height: 60 (center: 430, halfHeight: 30).

  // Lower region (> 60%): drag center to y=420 (84%) -> bottom edge at y=450 (90%) -> bottom: 10%.
  panel.dispatch("pointerdown", { pointerId: 10, clientX: 500, clientY: 430 });
  panel.dispatch("pointermove", { pointerId: 10, clientX: 500, clientY: 420 });
  panel.dispatch("pointerup", { pointerId: 10, clientX: 500, clientY: 420 });
  assert.equal(vm.runInContext("settings.posYpct", context), 90);
  assert.equal(overlay.style.top, "auto");
  assert.equal(overlay.style.bottom, "10%");
  assert.equal(overlay.style.transform, "translateX(-50%)");

  // Upper region (< 40%): drag center to y=80 (16%) -> top edge at y=50 (10%) -> top: 10%.
  panel.dispatch("pointerdown", { pointerId: 11, clientX: 500, clientY: 430 });
  panel.dispatch("pointermove", { pointerId: 11, clientX: 500, clientY: 80 });
  panel.dispatch("pointerup", { pointerId: 11, clientX: 500, clientY: 80 });
  assert.equal(vm.runInContext("settings.posYpct", context), 10);
  assert.equal(overlay.style.top, "10%");
  assert.equal(overlay.style.bottom, "auto");
  assert.equal(overlay.style.transform, "translateX(-50%)");

  // Middle region (40%..60%): drag center to y=260 (52%) -> center-anchored at top: 52%.
  panel.dispatch("pointerdown", { pointerId: 12, clientX: 500, clientY: 430 });
  panel.dispatch("pointermove", { pointerId: 12, clientX: 500, clientY: 260 });
  panel.dispatch("pointerup", { pointerId: 12, clientX: 500, clientY: 260 });
  assert.equal(vm.runInContext("settings.posYpct", context), 52);
  assert.equal(overlay.style.top, "52%");
  assert.equal(overlay.style.bottom, "auto");
  assert.equal(overlay.style.transform, "translate(-50%, -50%)");

  // Extreme bottom drag clamps the bottom edge to 98% (2% margin) instead of clipping half off-screen.
  panel.dispatch("pointerdown", { pointerId: 13, clientX: 500, clientY: 430 });
  panel.dispatch("pointermove", { pointerId: 13, clientX: 500, clientY: 495 });
  panel.dispatch("pointerup", { pointerId: 13, clientX: 500, clientY: 495 });
  assert.equal(vm.runInContext("settings.posYpct", context), 98);
  assert.equal(overlay.style.top, "auto");
  assert.equal(overlay.style.bottom, "2%");
  assert.equal(overlay.style.transform, "translateX(-50%)");

  flushTimers();
  assert.deepEqual(saved.at(-1), { posMode: "custom", posXpct: 50, posYpct: 98 });
});

test("grid row ordering and continuous panel surface are gated by ytds-two-lines", () => {
  // Grid row 2 placement must only apply when both lines are present,
  // so single-line captions do not create an empty row 1 track or unwanted row gap.
  assert.match(
    contentCss,
    /#ytds-overlay\.ytds-two-lines\.ytds-trans-top \.ytds-orig[\s\S]*?grid-row:\s*2/,
    "trans-top orig row 2 must be gated by ytds-two-lines"
  );
  assert.match(
    contentCss,
    /#ytds-overlay\.ytds-two-lines\.ytds-orig-top \.ytds-trans[\s\S]*?grid-row:\s*2/,
    "orig-top trans row 2 must be gated by ytds-two-lines"
  );
  assert.ok(
    !/#ytds-overlay\.(?:ytds-trans-top|ytds-orig-top)\s+\.ytds-(?:orig|trans)\s*[,{]/.test(contentCss),
    "single-line overlay must not assign children to grid-row 2"
  );

  const sharedPanel = rule(contentCss, "#ytds-overlay.ytds-two-lines.ytds-shared-bg .ytds-panel");
  assert.match(sharedPanel, /background\s*:/, "shared-bg panel must paint background only for two-line overlay");
  assert.match(sharedPanel, /border-radius\s*:/, "shared-bg panel must provide border radius");
});

