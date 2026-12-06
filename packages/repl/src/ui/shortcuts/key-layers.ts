/**
 * Key layers: the one place a key press is routed (FEATURE_333 V11).
 *
 * Every keyboard binding lives in a layer with a scope. A press goes to the
 * topmost open surface first, which handles it completely; then to the focused
 * region and the global layer, where bound keys are tried before any catch-all.
 * A modal surface keeps every key. The same layers list the hint line's keys,
 * so a hint names a key that works; the most specific level with hints fills
 * the line, so a card or a focused region shows its own keys and not the composer's.
 */
import type { KeyInfo } from "../types.js";
import type { HintKey } from "../view-models/shell-chrome.js";
import type { KeyChord } from "./types.js";

export type KeyScope = "global" | "composer" | "transcript" | "panel" | "list" | "card" | "text";

/** Surfaces that cover the screen, topmost first. Only the highest open one takes keys. */
export const SURFACE_ORDER = [
  "side-chat",
  "actor",
  "shell",
  "sessions",
  "tasks",
  "diff",
  "help",
  "changelog",
  "request",
  "card",
  "transcript-mode",
  "welcome",
] as const;
export type SurfaceId = (typeof SURFACE_ORDER)[number];

export interface KeyEntry {
  readonly keys: readonly KeyChord[];
  /** The hint line's entry while this key is live. */
  readonly hint?: HintKey;
  /** A disabled entry neither takes keys nor shows a hint. Defaults to enabled. */
  readonly enabled?: boolean;
  /** Returning `false` hands the key on to the next layer. */
  readonly run: (key: KeyInfo) => boolean | void;
}

export interface KeyLayer {
  readonly scope: KeyScope;
  /** The open surface this layer belongs to. Without one the layer is a focused region or global. */
  readonly surface?: SurfaceId;
  readonly entries?: readonly KeyEntry[];
  /** Keys no entry in the chain claims: typed text, or a view's own key resolver. */
  readonly otherwise?: (key: KeyInfo) => boolean;
  /** Hints for the keys `otherwise` handles. */
  readonly hints?: readonly HintKey[];
  /** Nothing below a modal surface sees a key. */
  readonly modal?: boolean;
  /** Visited before any surface: the Ctrl+C ladder, which works everywhere. */
  readonly first?: boolean;
  /** Sees every press before routing and never takes it. */
  readonly observe?: (key: KeyInfo) => void;
}

const KEY_ALIASES: Readonly<Record<string, string>> = { return: "enter", esc: "escape", " ": "space" };

function normalizeKeyName(name: string): string {
  return KEY_ALIASES[name] ?? name;
}

/** True when `key` is the chord. An upper-case letter chord means Shift and that letter. */
export function chordMatchesKey(chord: KeyChord, key: KeyInfo): boolean {
  const upperLetter = /^[A-Z]$/.test(chord.key);
  const chordName = normalizeKeyName(chord.key.toLowerCase());
  if (chordName !== normalizeKeyName(key.name.toLowerCase())) return false;
  return (chord.ctrl ?? false) === key.ctrl
    && (upperLetter || (chord.shift ?? false)) === key.shift
    && (chord.meta ?? false) === key.meta;
}

function surfaceRank(layer: KeyLayer): number {
  return layer.surface === undefined ? SURFACE_ORDER.length : SURFACE_ORDER.indexOf(layer.surface);
}

/** The layers a press visits: `first` layers, the topmost surface's layers, the focused region, then global. */
export function keyLayerChain(layers: readonly KeyLayer[]): KeyLayer[] {
  const first = layers.filter((layer) => layer.first);
  const rest = layers.filter((layer) => !layer.first);
  const topRank = Math.min(...rest.map(surfaceRank));
  const top = rest.filter((layer) => layer.surface !== undefined && surfaceRank(layer) === topRank);
  if (top.some((layer) => layer.modal)) return [...first, ...top];
  const regions = rest.filter((layer) => layer.surface === undefined && layer.scope !== "global");
  const global = rest.filter((layer) => layer.surface === undefined && layer.scope === "global");
  return [...first, ...top, ...regions, ...global];
}

function liveEntries(layer: KeyLayer): readonly KeyEntry[] {
  return (layer.entries ?? []).filter((entry) => entry.enabled !== false);
}

function runEntries(layer: KeyLayer, key: KeyInfo): boolean {
  return liveEntries(layer).some(
    (entry) => entry.keys.some((chord) => chordMatchesKey(chord, key)) && entry.run(key) !== false,
  );
}

/** Route one press through the chain. True when a layer took it. */
export function dispatchKey(chain: readonly KeyLayer[], key: KeyInfo): boolean {
  for (const layer of chain) layer.observe?.(key);
  // `first` layers and the open surface own a key outright: their catch-all
  // (a card's typed answer, a list's keys) beats a bound key further down.
  const owners = chain.filter((layer) => layer.first || layer.surface !== undefined);
  for (const layer of owners) {
    if (runEntries(layer, key) || layer.otherwise?.(key)) return true;
  }
  // The focused region and global share the rest: any bound key, then any catch-all.
  const shared = chain.filter((layer) => !owners.includes(layer));
  if (shared.some((layer) => runEntries(layer, key))) return true;
  if (shared.some((layer) => layer.otherwise?.(key))) return true;
  // A modal surface keeps the keyboard; the pointer still reaches its own handlers.
  return chain.some((layer) => layer.modal) && !key.mouse;
}

function ownHints(layer: KeyLayer): HintKey[] {
  return [...(layer.hints ?? []), ...liveEntries(layer).flatMap((entry) => (entry.hint ? [entry.hint] : []))];
}

/** Which level of the chain a layer is on: `first`, the open surface, the focused region, global. */
function hintLevel(layer: KeyLayer): number {
  if (layer.first) return 0;
  if (layer.surface !== undefined) return 1;
  return layer.scope === "global" ? 3 : 2;
}

/** The hint line's keys: those of the most specific level that has any, in chain order. */
export function layerHints(chain: readonly KeyLayer[]): HintKey[] {
  for (let level = 0; level <= 3; level += 1) {
    const hints = chain.filter((layer) => hintLevel(layer) === level).flatMap(ownHints);
    if (hints.length > 0) return hints;
  }
  return [];
}

/** The live set of layers: each mounted view sets its own under a private id. */
export interface KeyLayerRegistry {
  set(id: symbol, layer: KeyLayer | undefined): void;
  chain(): KeyLayer[];
  dispatch(key: KeyInfo): boolean;
  /** The hint line's keys; the same array until they change. */
  hints(): readonly HintKey[];
  subscribe(listener: () => void): () => void;
}

function hintSignature(hints: readonly HintKey[]): string {
  return hints.map((hint) => `${hint.key}\u0000${hint.label}`).join("\u0001");
}

export function createKeyLayerRegistry(): KeyLayerRegistry {
  const layers = new Map<symbol, KeyLayer>();
  const listeners = new Set<() => void>();
  let hints: readonly HintKey[] = [];
  let signature = "";
  const chain = (): KeyLayer[] => keyLayerChain([...layers.values()]);
  return {
    set(id, layer) {
      if (layer) layers.set(id, layer);
      else layers.delete(id);
      const next = layerHints(chain());
      const nextSignature = hintSignature(next);
      if (nextSignature === signature) return;
      hints = next;
      signature = nextSignature;
      for (const listener of listeners) listener();
    },
    chain,
    dispatch: (key) => dispatchKey(chain(), key),
    hints: () => hints,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
