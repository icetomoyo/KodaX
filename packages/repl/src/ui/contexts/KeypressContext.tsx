/**
 * KeypressContext
 *
 * Provides a priority-based keyboard manager backed by KodaX's local terminal
 * runtime. This keeps keyboard input ownership below the shell layer instead of
 * depending on Ink's `useInput`.
 */

import React, {
  createContext,
  useContext,
  useEffect,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useStdout, useTerminalInput } from "../tui.js";
import { KeypressParser } from "../utils/keypress-parser.js";
import { configureTerminalTheme, OSC_BACKGROUND_QUERY, parseOscBackground } from "../themes/terminal-theme.js";
import {
  OSC_7501_QUERY,
  isTerminalTitleDisabled,
  parseOsc7501Response,
} from "../../tui/terminal-title.js";
import {
  KeypressHandlerPriority,
  type KeyInfo,
  type KeypressHandler,
} from "../types.js";
import { createKeyLayerRegistry, type KeyLayer, type KeyLayerRegistry } from "../shortcuts/key-layers.js";
import type { HintKey } from "../view-models/shell-chrome.js";

/** Key layers route every key; only the pointer's click targets run before them. */
const KEY_LAYER_PRIORITY = KeypressHandlerPriority.Critical + 1;

const ESC_TIMEOUT = 50;

export interface KeypressManager {
  register: (priority: number, handler: KeypressHandler) => () => void;
  dispatch: (event: KeyInfo) => boolean;
  size: () => number;
}

export function createKeypressManager(): KeypressManager {
  const handlers = new Map<number, KeypressHandler[]>();
  let sortedPrioritiesCache: number[] | null = null;

  const getSortedPriorities = (): number[] => {
    if (sortedPrioritiesCache === null) {
      sortedPrioritiesCache = [...handlers.keys()].sort((a, b) => b - a);
    }
    return sortedPrioritiesCache;
  };

  return {
    register(priority: number, handler: KeypressHandler): () => void {
      if (!handlers.has(priority)) {
        handlers.set(priority, []);
      }

      handlers.get(priority)!.push(handler);
      sortedPrioritiesCache = null;

      return () => {
        const priorityHandlers = handlers.get(priority);
        if (!priorityHandlers) {
          return;
        }

        const index = priorityHandlers.indexOf(handler);
        if (index >= 0) {
          priorityHandlers.splice(index, 1);
        }

        if (priorityHandlers.length === 0) {
          handlers.delete(priority);
        }

        sortedPrioritiesCache = null;
      };
    },

    dispatch(event: KeyInfo): boolean {
      const sortedPriorities = getSortedPriorities();

      for (const priority of sortedPriorities) {
        const priorityHandlers = handlers.get(priority);
        if (!priorityHandlers) {
          continue;
        }

        for (let index = priorityHandlers.length - 1; index >= 0; index -= 1) {
          const handler = priorityHandlers[index];
          if (!handler) {
            continue;
          }

          if (handler(event) === true) {
            return true;
          }
        }
      }

      return false;
    },

    size(): number {
      let count = 0;
      for (const priorityHandlers of handlers.values()) {
        count += priorityHandlers.length;
      }
      return count;
    },
  };
}

const KeypressManagerContext = createContext<KeypressManager | null>(null);
const KeyLayerRegistryContext = createContext<KeyLayerRegistry | null>(null);

export interface TerminalSignalsState {
  readonly focusSupported: boolean;
  readonly focused: boolean;
  readonly osc7501Supported: boolean;
}

const DEFAULT_TERMINAL_SIGNALS: TerminalSignalsState = {
  focusSupported: false,
  focused: true,
  osc7501Supported: false,
};

const TerminalSignalsContext = createContext<TerminalSignalsState>(DEFAULT_TERMINAL_SIGNALS);

export function useTerminalSignals(): TerminalSignalsState {
  return useContext(TerminalSignalsContext);
}

export interface KeypressProviderProps {
  children: ReactNode;
  enabled?: boolean;
}

export function KeypressProvider({
  children,
  enabled = true,
}: KeypressProviderProps): React.ReactElement {
  const { stdout } = useStdout();
  const managerRef = useRef<KeypressManager>(createKeypressManager());
  const layersRef = useRef<KeyLayerRegistry>(createKeyLayerRegistry());
  useEffect(
    () => managerRef.current.register(KEY_LAYER_PRIORITY, (event) => layersRef.current.dispatch(event)),
    [],
  );
  const parserRef = useRef<KeypressParser | null>(null);
  const escTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const [terminalSignals, setTerminalSignals] = useState<TerminalSignalsState>(DEFAULT_TERMINAL_SIGNALS);

  const dispatch = useCallback((event: KeyInfo) => {
    if (!enabled) {
      return;
    }
    managerRef.current.dispatch(event);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    stdout?.write?.("\x1b[?2004h");
    if (stdout?.isTTY) {
      stdout.write("\x1b[?1004h");
    }

    const parser = new KeypressParser();
    parserRef.current = parser;
    const unsubscribeParser = parser.onKeypress(dispatch);
    // Ask the terminal for its background so the theme can fit it. Written
    // after the first frame like bracketed paste (a pre-render write corrupts
    // ConPTY startup). Nothing waits for the answer: a terminal that never
    // answers keeps the default palette, and a late answer re-themes.
    const unsubscribeReports = parser.onTerminalReport((report) => {
      if (report === "\x1b[I") {
        setTerminalSignals((prev) =>
          prev.focusSupported && prev.focused ? prev : { ...prev, focusSupported: true, focused: true },
        );
        return;
      }
      if (report === "\x1b[O") {
        setTerminalSignals((prev) =>
          prev.focusSupported && !prev.focused ? prev : { ...prev, focusSupported: true, focused: false },
        );
        return;
      }
      if (parseOsc7501Response(report)) {
        setTerminalSignals((prev) =>
          prev.osc7501Supported ? prev : { ...prev, osc7501Supported: true },
        );
        return;
      }
      const background = parseOscBackground(report);
      if (background) configureTerminalTheme({ background });
    });
    if (stdout?.isTTY) {
      stdout.write(OSC_BACKGROUND_QUERY);
      if (!isTerminalTitleDisabled()) {
        stdout.write(OSC_7501_QUERY);
      }
    }

    return () => {
      if (escTimeoutRef.current) {
        clearTimeout(escTimeoutRef.current);
        escTimeoutRef.current = null;
      }

      unsubscribeParser();
      unsubscribeReports();
      parserRef.current = null;

      try {
        stdout?.write?.("\x1b[?2004l");
        if (stdout?.isTTY) {
          stdout.write("\x1b[?1004l");
        }
      } catch {
        // Ignore terminals that reject bracketed paste / focus cleanup.
      }
    };
  }, [dispatch, enabled, stdout]);

  useTerminalInput((data) => {
    if (!enabled) {
      return;
    }

    if (escTimeoutRef.current) {
      clearTimeout(escTimeoutRef.current);
    }

    parserRef.current?.feed(data);

    if (data.length !== 0) {
      escTimeoutRef.current = setTimeout(() => {
        parserRef.current?.feed("", true);
      }, ESC_TIMEOUT);
    }
  }, {
    isActive: enabled,
    rawMode: true,
  });

  return React.createElement(
    KeypressManagerContext.Provider,
    { value: managerRef.current },
    React.createElement(
      KeyLayerRegistryContext.Provider,
      { value: layersRef.current },
      React.createElement(
        TerminalSignalsContext.Provider,
        { value: terminalSignals },
        children,
      ),
    ),
  );
}

function useKeyLayerRegistry(): KeyLayerRegistry {
  const registry = useContext(KeyLayerRegistryContext);
  if (!registry) {
    throw new Error("useKeyLayer must be used within a KeypressProvider");
  }
  return registry;
}

/**
 * Put this view's keys in the registry while `layer` is defined. The layer is
 * re-read on every commit, so its handlers always see the current render.
 */
export function useKeyLayer(layer: KeyLayer | undefined): void {
  const registry = useKeyLayerRegistry();
  const [id] = useState(() => Symbol("key-layer"));
  useLayoutEffect(() => {
    registry.set(id, layer);
  });
  useLayoutEffect(() => () => registry.set(id, undefined), [registry, id]);
}

/** The hint line's keys for the layers live now. */
export function useKeyLayerHints(): readonly HintKey[] {
  const registry = useKeyLayerRegistry();
  return useSyncExternalStore(registry.subscribe, registry.hints, registry.hints);
}

export function useKeypressManager(): KeypressManager {
  const context = useContext(KeypressManagerContext);
  if (!context) {
    throw new Error("useKeypressManager must be used within a KeypressProvider");
  }
  return context;
}

export interface UseKeypressOptions {
  isActive?: boolean;
  priority?: number | boolean;
}

export function useKeypress(
  priorityOrHandler: number | boolean | KeypressHandler,
  handlerOrOptions?: KeypressHandler | UseKeypressOptions,
  deps: React.DependencyList = [],
): void {
  const manager = useKeypressManager();
  const isGeminiStyle = typeof priorityOrHandler === "function";

  let handler: KeypressHandler;
  let actualPriority: number;
  let isActive: boolean;

  if (isGeminiStyle) {
    handler = priorityOrHandler as KeypressHandler;
    const options = (handlerOrOptions as UseKeypressOptions) ?? {};
    isActive = options.isActive ?? true;

    const priority = options.priority;
    actualPriority =
      typeof priority === "boolean"
        ? priority
          ? KeypressHandlerPriority.High
          : KeypressHandlerPriority.Normal
        : (priority ?? KeypressHandlerPriority.Normal);
  } else {
    actualPriority =
      typeof priorityOrHandler === "boolean"
        ? priorityOrHandler
          ? KeypressHandlerPriority.High
          : KeypressHandlerPriority.Normal
        : priorityOrHandler;
    handler = handlerOrOptions as KeypressHandler;
    isActive = true;
  }

  const handlerRef = useRef<KeypressHandler>(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!isActive) {
      return;
    }

    const unregister = manager.register(actualPriority, (event) => handlerRef.current(event));
    return unregister;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manager, actualPriority, isActive, ...(isGeminiStyle ? [] : deps)]);
}

export function createKeyMatcher(pattern: Partial<KeyInfo>): (event: KeyInfo) => boolean {
  return (event: KeyInfo): boolean => {
    if (pattern.name !== undefined && event.name !== pattern.name) return false;
    if (pattern.ctrl !== undefined && event.ctrl !== pattern.ctrl) return false;
    if (pattern.meta !== undefined && event.meta !== pattern.meta) return false;
    if (pattern.shift !== undefined && event.shift !== pattern.shift) return false;
    if (pattern.sequence !== undefined && event.sequence !== pattern.sequence) return false;
    if (pattern.insertable !== undefined && event.insertable !== pattern.insertable) return false;
    return true;
  };
}

export const KeyMatchers = {
  isEnter: createKeyMatcher({ name: "return" }),
  isEscape: createKeyMatcher({ name: "escape" }),
  isCtrlC: createKeyMatcher({ name: "c", ctrl: true }),
  isCtrlD: createKeyMatcher({ name: "d", ctrl: true }),
  isUp: createKeyMatcher({ name: "up" }),
  isDown: createKeyMatcher({ name: "down" }),
  isLeft: createKeyMatcher({ name: "left" }),
  isRight: createKeyMatcher({ name: "right" }),
  isBackspace: createKeyMatcher({ name: "backspace" }),
  isDelete: createKeyMatcher({ name: "delete" }),
  isTab: createKeyMatcher({ name: "tab" }),
  isShiftEnter: (event: KeyInfo) =>
    event.name === "return" && event.shift === true,
  isCtrlEnter: (event: KeyInfo) =>
    event.name === "return" && event.ctrl === true,
  isInsertable: (event: KeyInfo) =>
    event.insertable === true && !event.ctrl && !event.meta,
} as const;

export { KeypressManagerContext };
