import { describe, expect, it, vi } from "vitest";
import { parseKeypress } from "../utils/keypress-parser.js";
import {
  chordMatchesKey,
  createKeyLayerRegistry,
  dispatchKey,
  keyLayerChain,
  layerHints,
  type KeyLayer,
} from "./key-layers.js";

const key = (bytes: string) => parseKeypress(bytes);
const ESC = String.fromCharCode(27);

describe("key layers: chain", () => {
  it("puts the topmost open surface first, then the focused region, then global", () => {
    const global: KeyLayer = { scope: "global" };
    const composer: KeyLayer = { scope: "composer" };
    const tasks: KeyLayer = { scope: "list", surface: "tasks" };
    const shell: KeyLayer = { scope: "list", surface: "shell" };
    expect(keyLayerChain([global, tasks, composer, shell])).toEqual([shell, composer, global]);
  });

  it("gives a modal surface every key", () => {
    const diff: KeyLayer = { scope: "list", surface: "diff", modal: true };
    expect(keyLayerChain([{ scope: "global" }, { scope: "transcript" }, diff])).toEqual([diff]);
  });

  it("keeps every layer of the topmost surface", () => {
    const card: KeyLayer = { scope: "card", surface: "card" };
    const plan: KeyLayer = { scope: "card", surface: "card" };
    expect(keyLayerChain([card, { scope: "global" }, plan])).toEqual([card, plan, { scope: "global" }]);
  });

  it("visits a first layer before even a modal surface", () => {
    const ctrlC: KeyLayer = { scope: "global", first: true };
    const diff: KeyLayer = { scope: "list", surface: "diff", modal: true };
    expect(keyLayerChain([diff, { scope: "global" }, ctrlC])).toEqual([ctrlC, diff]);
  });
});

describe("key layers: dispatch", () => {
  it("lets the narrowest bound key win over a broader one", () => {
    const narrow = vi.fn(() => true);
    const broad = vi.fn(() => true);
    const chain = keyLayerChain([
      { scope: "global", entries: [{ keys: [{ key: "tab" }], run: broad }] },
      { scope: "composer", entries: [{ keys: [{ key: "tab" }], run: narrow }] },
    ]);
    expect(dispatchKey(chain, key("\t"))).toBe(true);
    expect(narrow).toHaveBeenCalledOnce();
    expect(broad).not.toHaveBeenCalled();
  });

  it("hands the key on when an entry declines it", () => {
    const broad = vi.fn(() => true);
    const chain = keyLayerChain([
      { scope: "global", entries: [{ keys: [{ key: "tab" }], run: broad }] },
      { scope: "composer", entries: [{ keys: [{ key: "tab" }], run: () => false }] },
    ]);
    expect(dispatchKey(chain, key("\t"))).toBe(true);
    expect(broad).toHaveBeenCalledOnce();
  });

  it("tries every bound key before any catch-all", () => {
    const typed = vi.fn(() => true);
    const help = vi.fn(() => true);
    const chain = keyLayerChain([
      { scope: "global", entries: [{ keys: [{ key: "?" }], run: help }] },
      { scope: "composer", otherwise: typed },
    ]);
    dispatchKey(chain, key("?"));
    expect(help).toHaveBeenCalledOnce();
    expect(typed).not.toHaveBeenCalled();
    dispatchKey(chain, key("a"));
    expect(typed).toHaveBeenCalledOnce();
  });

  it("lets an open surface's catch-all take a key before a region's bound key", () => {
    const card = vi.fn(() => true);
    const composerEsc = vi.fn(() => true);
    const chain = keyLayerChain([
      { scope: "composer", entries: [{ keys: [{ key: "escape" }], run: composerEsc }] },
      { scope: "card", surface: "card", otherwise: card },
    ]);
    dispatchKey(chain, key(ESC));
    expect(card).toHaveBeenCalledOnce();
    expect(composerEsc).not.toHaveBeenCalled();
  });

  it("shows every press to an observer without taking it", () => {
    const observe = vi.fn();
    const chain = keyLayerChain([{ scope: "global", first: true, observe }]);
    expect(dispatchKey(chain, key("a"))).toBe(false);
    expect(observe).toHaveBeenCalledOnce();
  });

  it("skips a disabled entry", () => {
    const run = vi.fn(() => true);
    const chain = keyLayerChain([{ scope: "panel", entries: [{ keys: [{ key: "x" }], enabled: false, run }] }]);
    expect(dispatchKey(chain, key("x"))).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("swallows a key a modal surface does not use, but not the mouse", () => {
    const chain = keyLayerChain([{ scope: "list", surface: "diff", modal: true }]);
    expect(dispatchKey(chain, key("z"))).toBe(true);
    expect(dispatchKey(chain, key(`${ESC}[<0;3;4M`))).toBe(false);
  });
});

describe("key layers: chords", () => {
  it("matches names and modifiers exactly", () => {
    expect(chordMatchesKey({ key: "tab", shift: true }, key(`${ESC}[Z`))).toBe(true);
    expect(chordMatchesKey({ key: "tab" }, key(`${ESC}[Z`))).toBe(false);
    expect(chordMatchesKey({ key: "enter" }, key("\r"))).toBe(true);
    expect(chordMatchesKey({ key: "escape" }, key(ESC))).toBe(true);
    expect(chordMatchesKey({ key: "space" }, key(" "))).toBe(true);
  });

  it("matches an upper-case letter by its character", () => {
    expect(chordMatchesKey({ key: "G" }, key("G"))).toBe(true);
    expect(chordMatchesKey({ key: "g" }, key("G"))).toBe(false);
  });
});

describe("key layers: hints", () => {
  it("lists a layer's own hints, then its live entries", () => {
    const chain = keyLayerChain([
      { scope: "global", entries: [{ keys: [{ key: "o", ctrl: true }], hint: { key: "Ctrl+O", label: "detail view" }, run: () => true }] },
      {
        scope: "panel",
        entries: [
          { keys: [{ key: "x" }], hint: { key: "x", label: "stop" }, enabled: false, run: () => true },
          { keys: [{ key: "n" }], hint: { key: "n", label: "new" }, run: () => true },
        ],
        hints: [{ key: "↑↓", label: "select" }],
      },
    ]);
    expect(layerHints(chain)).toEqual([
      { key: "↑↓", label: "select" },
      { key: "n", label: "new" },
    ]);
  });

  it("shows only the most specific level that has hints", () => {
    const global: KeyLayer = { scope: "global", hints: [{ key: "Enter", label: "send" }] };
    const transcript: KeyLayer = { scope: "transcript", hints: [{ key: "c", label: "copy" }] };
    const card: KeyLayer = { scope: "card", surface: "card", hints: [{ key: "y", label: "allow" }] };
    const armed: KeyLayer = { scope: "global", first: true, hints: [{ key: "Ctrl+C", label: "again to exit" }] };
    const quiet: KeyLayer = { scope: "global", first: true };
    expect(layerHints(keyLayerChain([global]))).toEqual([{ key: "Enter", label: "send" }]);
    expect(layerHints(keyLayerChain([global, transcript, quiet]))).toEqual([{ key: "c", label: "copy" }]);
    expect(layerHints(keyLayerChain([global, transcript, card]))).toEqual([{ key: "y", label: "allow" }]);
    expect(layerHints(keyLayerChain([global, card, armed]))).toEqual([{ key: "Ctrl+C", label: "again to exit" }]);
  });
});

describe("key layers: registry", () => {
  it("routes through the layers set on it and drops a cleared one", () => {
    const registry = createKeyLayerRegistry();
    const run = vi.fn(() => true);
    const id = Symbol("panel");
    registry.set(id, { scope: "panel", entries: [{ keys: [{ key: "x" }], run }] });
    expect(registry.dispatch(key("x"))).toBe(true);
    registry.set(id, undefined);
    expect(registry.dispatch(key("x"))).toBe(false);
    expect(run).toHaveBeenCalledOnce();
  });

  it("tells subscribers when the live hints change, and only then", () => {
    const registry = createKeyLayerRegistry();
    const listener = vi.fn();
    registry.subscribe(listener);
    const id = Symbol("panel");
    const layer: KeyLayer = { scope: "panel", hints: [{ key: "x", label: "stop" }] };
    registry.set(id, layer);
    expect(registry.hints()).toEqual([{ key: "x", label: "stop" }]);
    expect(listener).toHaveBeenCalledTimes(1);
    const before = registry.hints();
    registry.set(id, { ...layer });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(registry.hints()).toBe(before);
    registry.set(id, undefined);
    expect(registry.hints()).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("delivers PgUp/PgDn to panel focus when global paging is gated and lets non-panel wheel fall through", () => {
    const globalPage = vi.fn(() => true);
    const panelAction = vi.fn(() => true);
    const isPanelFocused = true;

    const chain = keyLayerChain([
      {
        scope: "global",
        entries: [{ keys: [{ key: "pageup" }, { key: "pagedown" }], enabled: !isPanelFocused, run: globalPage }],
      },
      {
        scope: "panel",
        otherwise: (event) => {
          if (event.mouse && (event.name === "wheelup" || event.name === "wheeldown")) {
            // Simulate pointer over transcript (col 10) instead of panel (col >= 90).
            if (event.mouse.column < 90) return false;
          }
          return panelAction();
        },
      },
    ]);

    expect(dispatchKey(chain, key(`${ESC}[5~`))).toBe(true);
    expect(panelAction).toHaveBeenCalledTimes(1);
    expect(globalPage).not.toHaveBeenCalled();

    // Mouse wheel over transcript (button 64 = wheelup, col 10, row 5) must fall through.
    expect(dispatchKey(chain, key(`${ESC}[<64;10;5M`))).toBe(false);
    expect(panelAction).toHaveBeenCalledTimes(1);

    // Mouse wheel over panel (col 95, row 5) is consumed by panel.
    expect(dispatchKey(chain, key(`${ESC}[<64;95;5M`))).toBe(true);
    expect(panelAction).toHaveBeenCalledTimes(2);
  });

  it("routes keys strictly to tasks overlay once sessions overlay is closed on switch", () => {
    const registry = createKeyLayerRegistry();
    const sessionsKey = vi.fn(() => true);
    const tasksKey = vi.fn(() => true);
    const sessionsId = Symbol("sessions");
    const tasksId = Symbol("tasks");

    registry.set(sessionsId, { scope: "list", surface: "sessions", modal: true, otherwise: sessionsKey });
    expect(registry.dispatch(key("1"))).toBe(true);
    expect(sessionsKey).toHaveBeenCalledTimes(1);

    // Mutually exclusive switch: opening tasks closes sessions.
    registry.set(sessionsId, undefined);
    registry.set(tasksId, { scope: "list", surface: "tasks", modal: true, otherwise: tasksKey });
    expect(registry.dispatch(key("1"))).toBe(true);
    expect(sessionsKey).toHaveBeenCalledTimes(1);
    expect(tasksKey).toHaveBeenCalledTimes(1);
  });
});
