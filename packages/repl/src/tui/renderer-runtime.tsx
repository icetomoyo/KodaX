import process from "node:process";
import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useCallback,
  useRef,
} from "react";
import {
  Box as LegacyInkBox,
  Text as LegacyInkText,
  Static as LegacyInkStatic,
  type Key,
} from "./core/root.js";
import {
  render as localRender,
  type RenderOptions,
} from "./root.js";
import parseKeypress, {
  nonAlphanumericKeys,
} from "./core/parse-keypress.js";
import { createInputParser } from "./core/input-parser.js";

type InkRenderOptions = RenderOptions & {
  readonly preserveRawModeOnUnmount?: () => boolean;
};
export interface StdoutState {
  readonly stdout: NodeJS.WriteStream;
}

export interface StdinState {
  readonly stdin: NodeJS.ReadStream;
  readonly setRawMode: (isEnabled: boolean) => void;
  readonly isRawModeSupported: boolean;
}

export interface AppState {
  readonly exit: () => void;
}

type OutputStream = StdoutState["stdout"];
type InputStream = NodeJS.ReadStream;
type TerminalInputChunk = Buffer | string;

interface TerminalInputSource {
  on?: (event: "data", listener: (chunk: TerminalInputChunk) => void) => void;
  off?: (event: "data", listener: (chunk: TerminalInputChunk) => void) => void;
  hasRef?: () => boolean;
  ref?: () => void;
  resume?: () => unknown;
  unref?: () => void;
  isRaw?: boolean;
}

const transferredRawModeInputs = new WeakSet<TerminalInputSource>();

export interface TerminalSize {
  columns: number;
  rows: number;
}

export interface TerminalInputOptions {
  isActive?: boolean;
  rawMode?: boolean;
}

interface TerminalInputSubscription {
  listener: (data: TerminalInputChunk) => void;
  rawMode: boolean;
}

export interface TerminalInputController {
  subscribe: (
    listener: (data: TerminalInputChunk) => void,
    options?: Pick<TerminalInputOptions, "rawMode">,
  ) => () => void;
  dispose: () => void;
}

interface CompatParsedKeypress {
  name: string;
  sequence: string;
  ctrl: boolean;
  shift: boolean;
  meta: boolean;
  option?: boolean;
  super?: boolean;
  hyper?: boolean;
  capsLock?: boolean;
  numLock?: boolean;
  eventType?: "press" | "repeat" | "release";
  isKittyProtocol?: boolean;
  isPrintable?: boolean;
  text?: string;
}

const COMPAT_ESCAPE_TIMEOUT_MS = 50;

function resolveTerminalSize(stdout: OutputStream | undefined): TerminalSize {
  return {
    columns: stdout?.columns ?? 80,
    rows: stdout?.rows ?? 24,
  };
}

interface TuiRuntimeContextValue {
  stdout: OutputStream;
  stdin: InputStream;
  setRawMode: StdinState["setRawMode"];
  isRawModeSupported: StdinState["isRawModeSupported"];
  exit: AppState["exit"];
  terminalSize: TerminalSize;
  isTTY: boolean;
  writeRaw: (chunk: string) => boolean;
  /**
   * Terminal title, OSC 7501 status and desktop notifications. They change no
   * cell, so the renderer keeps the painted frame instead of repainting the
   * screen the way a raw write does (FEATURE_333 V01).
   */
  writeOutOfBand: (chunk: string) => boolean;
  subscribeInput: TerminalInputController["subscribe"];
}

const TuiRuntimeContext = createContext<TuiRuntimeContextValue | null>(null);

interface MutableTuiRuntimeContextValue extends TuiRuntimeContextValue {
  attachExit: (exit: () => void) => void;
  attachOutOfBandWrite: (write: (chunk: string) => void) => void;
  preserveRawModeOnUnmount: () => boolean;
}

const fallbackStdout = {
  isTTY: false,
  columns: 80,
  rows: 24,
  write: () => true,
  on: () => undefined,
  off: () => undefined,
} as unknown as OutputStream;

const fallbackStderr = {
  isTTY: false,
  write: () => true,
  on: () => undefined,
  off: () => undefined,
} as unknown as NodeJS.WriteStream;

const fallbackStdin = {
  isTTY: false,
  isRaw: false,
  on: () => undefined,
  off: () => undefined,
  pause: () => undefined,
  resume: () => undefined,
  setRawMode: () => undefined,
} as unknown as InputStream;

function hasRawModeSubscribers(subscriptions: ReadonlySet<TerminalInputSubscription>): boolean {
  for (const subscription of subscriptions) {
    if (subscription.rawMode) {
      return true;
    }
  }

  return false;
}

export function createTerminalInputController({
  stdin,
  setRawMode,
  isRawModeSupported,
  preserveRawModeOnDetach,
}: {
  stdin: TerminalInputSource | undefined;
  setRawMode: StdinState["setRawMode"];
  isRawModeSupported: boolean;
  preserveRawModeOnDetach?: () => boolean;
}): TerminalInputController {
  const subscriptions = new Set<TerminalInputSubscription>();
  let attachedInput: TerminalInputSource | undefined;
  let inputRefOwned = false;
  let rawModeEnabledByController = false;

  const handleData = (chunk: TerminalInputChunk) => {
    for (const subscription of subscriptions) {
      subscription.listener(chunk);
    }
  };

  const disableRawModeIfOwned = () => {
    if (!rawModeEnabledByController) {
      return;
    }

    try {
      setRawMode(false);
    } catch {
      // Ignore terminals that reject raw-mode restoration during teardown.
    }
    rawModeEnabledByController = false;
  };

  const detachInput = () => {
    const input = attachedInput;
    input?.off?.("data", handleData);
    if (
      input
      && rawModeEnabledByController
      && preserveRawModeOnDetach?.() === true
    ) {
      transferredRawModeInputs.add(input);
      rawModeEnabledByController = false;
    } else {
      disableRawModeIfOwned();
    }
    if (inputRefOwned) {
      input?.unref?.();
      inputRefOwned = false;
    }
    attachedInput = undefined;
  };

  const syncInputOwnership = () => {
    if (attachedInput && attachedInput !== stdin) {
      detachInput();
    }

    if (!stdin || subscriptions.size === 0) {
      detachInput();
      return;
    }

    if (attachedInput !== stdin) {
      const inheritedRawMode = transferredRawModeInputs.delete(stdin)
        && stdin.isRaw === true;
      if (stdin.hasRef?.() !== true && typeof stdin.ref === "function") {
        stdin.ref();
        inputRefOwned = true;
      }
      stdin.on?.("data", handleData);
      // A previous terminal owner may have left the shared ReadStream paused
      // or stopped after releasing its ref. `ref()` only keeps the underlying
      // handle alive; it does not guarantee that the stream is flowing again.
      // Resume after installing our listener so sequential renderers (for
      // example the session picker followed by the REPL) cannot lose input.
      stdin.resume?.();
      attachedInput = stdin;
      rawModeEnabledByController = inheritedRawMode;
    }

    const requiresRawMode = isRawModeSupported && hasRawModeSubscribers(subscriptions);
    if (!requiresRawMode) {
      disableRawModeIfOwned();
      return;
    }

    if (stdin.isRaw === false && !rawModeEnabledByController) {
      try {
        setRawMode(true);
        rawModeEnabledByController = true;
      } catch {
        rawModeEnabledByController = false;
      }
    }
  };

  return {
    subscribe(listener, options = {}) {
      const subscription: TerminalInputSubscription = {
        listener,
        rawMode: options.rawMode !== false,
      };
      subscriptions.add(subscription);
      syncInputOwnership();

      return () => {
        subscriptions.delete(subscription);
        syncInputOwnership();
      };
    },
    dispose() {
      subscriptions.clear();
      detachInput();
    },
  };
}

interface TuiRuntimeProviderProps {
  children: React.ReactNode;
  runtime: MutableTuiRuntimeContextValue;
}

const TuiRuntimeProvider: React.FC<TuiRuntimeProviderProps> = ({
  children,
  runtime,
}) => {
  const [terminalSize, setTerminalSize] = useState<TerminalSize>(
    () => runtime.terminalSize,
  );

  useEffect(() => {
    setTerminalSize(resolveTerminalSize(runtime.stdout));

    if (typeof runtime.stdout?.on !== "function" || typeof runtime.stdout?.off !== "function") {
      return;
    }

    const handleResize = () => {
      setTerminalSize(resolveTerminalSize(runtime.stdout));
    };

    runtime.stdout.on("resize", handleResize);
    return () => {
      runtime.stdout.off?.("resize", handleResize);
    };
  }, [runtime.stdout]);

  const writeRaw = useCallback((chunk: string): boolean => {
    if (typeof runtime.stdout?.write !== "function") {
      return false;
    }

    runtime.stdout.write(chunk);
    return true;
  }, [runtime.stdout]);

  const inputController = useMemo(
    () => createTerminalInputController({
      stdin: runtime.stdin,
      setRawMode: runtime.setRawMode,
      isRawModeSupported: runtime.isRawModeSupported,
      preserveRawModeOnDetach: runtime.preserveRawModeOnUnmount,
    }),
    [
      runtime.stdin,
      runtime.isRawModeSupported,
      runtime.preserveRawModeOnUnmount,
      runtime.setRawMode,
    ],
  );

  useEffect(() => () => {
    inputController.dispose();
  }, [inputController]);

  const writeOutOfBand = useCallback(
    (chunk: string): boolean => runtime.writeOutOfBand(chunk),
    [runtime],
  );

  const value = useMemo<TuiRuntimeContextValue>(() => ({
    stdout: runtime.stdout,
    stdin: runtime.stdin,
    setRawMode: runtime.setRawMode,
    isRawModeSupported: runtime.isRawModeSupported,
    exit: runtime.exit,
    terminalSize,
    isTTY: runtime.stdout?.isTTY === true,
    writeRaw,
    writeOutOfBand,
    subscribeInput: inputController.subscribe,
  }), [
    inputController.subscribe,
    runtime.exit,
    runtime.isRawModeSupported,
    runtime.setRawMode,
    runtime.stdin,
    runtime.stdout,
    inputController.subscribe,
    terminalSize,
    writeRaw,
    writeOutOfBand,
  ]);

  return (
    <TuiRuntimeContext.Provider value={value}>
      {children}
    </TuiRuntimeContext.Provider>
  );
};

function createRuntimeValue(
  options: InkRenderOptions | undefined,
): MutableTuiRuntimeContextValue {
  const stdout = options?.stdout ?? fallbackStdout;
  const stdin = options?.stdin ?? fallbackStdin;
  const setRawMode = (enabled: boolean) => {
    if (typeof stdin?.setRawMode === "function") {
      stdin.setRawMode(enabled);
    }
  };

  let instanceExit: (() => void) | undefined;
  let instanceOutOfBandWrite: ((chunk: string) => void) | undefined;

  return {
    stdout,
    stdin,
    setRawMode,
    isRawModeSupported: typeof stdin?.setRawMode === "function",
    exit: () => {
      instanceExit?.();
    },
    terminalSize: resolveTerminalSize(stdout),
    isTTY: stdout?.isTTY === true,
    writeRaw: (chunk: string) => {
      if (typeof stdout?.write !== "function") {
        return false;
      }

      stdout.write(chunk);
      return true;
    },
    writeOutOfBand: (chunk: string) => {
      if (instanceOutOfBandWrite) {
        instanceOutOfBandWrite(chunk);
        return true;
      }
      if (typeof stdout?.write !== "function") {
        return false;
      }

      stdout.write(chunk);
      return true;
    },
    preserveRawModeOnUnmount: options?.preserveRawModeOnUnmount ?? (() => false),
    subscribeInput: () => () => undefined,
    attachExit(exit: () => void) {
      instanceExit = exit;
    },
    attachOutOfBandWrite(write: (chunk: string) => void) {
      instanceOutOfBandWrite = write;
    },
  };
}

export function render(
  node: React.ReactNode,
  options?: InkRenderOptions,
): ReturnType<typeof localRender> {
  const runtime = createRuntimeValue(options);
  const instance = localRender(
    <TuiRuntimeProvider runtime={runtime}>
      {node}
    </TuiRuntimeProvider>,
    options,
  );

  runtime.attachExit(instance.unmount);
  runtime.attachOutOfBandWrite(instance.writeOutOfBand);
  return instance;
}

export const Box = LegacyInkBox;
export const Text = LegacyInkText;
export const Static = LegacyInkStatic;

function createCompatKeypress(
  keypress: CompatParsedKeypress,
): { input: string; key: Key } {
  const key: Key = {
    upArrow: keypress.name === "up",
    downArrow: keypress.name === "down",
    leftArrow: keypress.name === "left",
    rightArrow: keypress.name === "right",
    pageDown: keypress.name === "pagedown",
    pageUp: keypress.name === "pageup",
    home: keypress.name === "home",
    end: keypress.name === "end",
    return: keypress.name === "return",
    escape: keypress.name === "escape",
    ctrl: keypress.ctrl,
    shift: keypress.shift,
    tab: keypress.name === "tab",
    backspace: keypress.name === "backspace",
    delete: keypress.name === "delete",
    meta: keypress.meta || keypress.name === "escape" || keypress.option === true,
    super: keypress.super ?? false,
    hyper: keypress.hyper ?? false,
    capsLock: keypress.capsLock ?? false,
    numLock: keypress.numLock ?? false,
    eventType: keypress.eventType,
  };

  let input = "";

  if (keypress.isKittyProtocol) {
    if (keypress.isPrintable) {
      input = keypress.text ?? keypress.name;
    } else if (keypress.ctrl && keypress.name.length === 1) {
      input = keypress.name;
    }
  } else if (keypress.ctrl) {
    input = keypress.name;
  } else {
    input = keypress.sequence;
  }

  if (!keypress.isKittyProtocol && nonAlphanumericKeys.includes(keypress.name)) {
    input = "";
  }

  if (input.startsWith("\u001b")) {
    input = input.slice(1);
  }

  if (
    input.length === 1 &&
    typeof input[0] === "string" &&
    /[A-Z]/.test(input[0])
  ) {
    key.shift = true;
  }

  return { input, key };
}

export function useInput(
  inputHandler: (input: string, key: Key) => void,
  options: { isActive?: boolean } = {},
): void {
  const { isActive = true } = options;
  const handlerRef = useRef(inputHandler);
  const parserRef = useRef<ReturnType<typeof createInputParser> | null>(null);
  const escapeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    handlerRef.current = inputHandler;
  }, [inputHandler]);

  useEffect(() => {
    if (!isActive) {
      parserRef.current = null;
      if (escapeTimeoutRef.current) {
        clearTimeout(escapeTimeoutRef.current);
        escapeTimeoutRef.current = null;
      }
      return;
    }

    parserRef.current = createInputParser();

    return () => {
      parserRef.current?.reset();
      parserRef.current = null;
      if (escapeTimeoutRef.current) {
        clearTimeout(escapeTimeoutRef.current);
        escapeTimeoutRef.current = null;
      }
    };
  }, [isActive]);

  const emitCompatKeypress = useCallback((sequence: string) => {
    const { input, key } = createCompatKeypress(
      parseKeypress(sequence) as CompatParsedKeypress,
    );

    handlerRef.current(input, key);
  }, []);

  useTerminalInput((data) => {
    if (!isActive) {
      return;
    }

    if (escapeTimeoutRef.current) {
      clearTimeout(escapeTimeoutRef.current);
      escapeTimeoutRef.current = null;
    }

    const parser = parserRef.current;
    const chunk = typeof data === "string" ? data : data.toString("utf8");
    const sequences = parser?.push(chunk) ?? [chunk];

    for (const sequence of sequences) {
      emitCompatKeypress(sequence);
    }

    if (chunk.length > 0) {
      escapeTimeoutRef.current = setTimeout(() => {
        const pending = parserRef.current?.flushPendingEscape();
        if (pending) {
          emitCompatKeypress(pending);
        }
      }, COMPAT_ESCAPE_TIMEOUT_MS);
    }
  }, {
    isActive,
    rawMode: true,
  });
}

export function useStdout(): StdoutState {
  const runtime = useContext(TuiRuntimeContext);
  return {
    stdout: runtime?.stdout ?? fallbackStdout,
  };
}

export function useStdin(): StdinState {
  const runtime = useContext(TuiRuntimeContext);
  const stdin = runtime?.stdin ?? fallbackStdin;
  const setRawMode = runtime?.setRawMode ?? ((enabled: boolean) => {
    if (typeof stdin?.setRawMode === "function") {
      stdin.setRawMode(enabled);
    }
  });

  return {
    stdin,
    setRawMode,
    isRawModeSupported: runtime?.isRawModeSupported ?? (typeof stdin?.setRawMode === "function"),
  };
}

export function useApp(): AppState {
  const runtime = useContext(TuiRuntimeContext);
  return {
    exit: runtime?.exit ?? (() => undefined),
  };
}

export function useTerminalOutput(): OutputStream {
  const runtime = useContext(TuiRuntimeContext);
  return runtime?.stdout ?? fallbackStdout;
}

export function useTerminalSize(): TerminalSize {
  const output = useTerminalOutput();
  const runtime = useContext(TuiRuntimeContext);

  return runtime?.terminalSize ?? resolveTerminalSize(output);
}

export function useTerminalWrite(): (chunk: string) => boolean {
  const output = useTerminalOutput();
  const runtime = useContext(TuiRuntimeContext);

  return runtime?.writeRaw ?? ((chunk: string) => {
    if (typeof output?.write !== "function") {
      return false;
    }

    output.write(chunk);
    return true;
  });
}

/**
 * Write terminal-state sequences (window title, OSC 7501, notifications) that
 * occupy no cell. Unlike `useTerminalWrite`, this leaves the painted frame
 * valid, so a per-tick title update does not repaint the screen.
 */
export function useTerminalOutOfBandWrite(): (chunk: string) => boolean {
  const runtime = useContext(TuiRuntimeContext);
  const writeRaw = useTerminalWrite();

  return runtime?.writeOutOfBand ?? writeRaw;
}

export function useTerminalInput(
  onData: (data: TerminalInputChunk) => void,
  options: TerminalInputOptions = {},
): void {
  const { isActive = true, rawMode = true } = options;
  const runtime = useContext(TuiRuntimeContext);
  const { stdin, setRawMode, isRawModeSupported } = useStdin();
  const handlerRef = useRef(onData);

  useEffect(() => {
    handlerRef.current = onData;
  }, [onData]);

  useEffect(() => {
    if (!isActive || !stdin) {
      return;
    }

    if (runtime) {
      return runtime.subscribeInput((chunk) => {
        handlerRef.current(chunk);
      }, { rawMode });
    }

    const input = stdin;
    const wasRaw = input.isRaw;

    if (rawMode && isRawModeSupported && wasRaw === false) {
      setRawMode(true);
    }

    const handleData = (chunk: TerminalInputChunk) => {
      handlerRef.current(chunk);
    };

    input.on?.("data", handleData);

    return () => {
      input.off?.("data", handleData);

      if (rawMode && isRawModeSupported && wasRaw === false) {
        try {
          setRawMode(false);
        } catch {
          // Ignore terminals that reject raw-mode restoration during teardown.
        }
      }
    };
  }, [runtime, stdin, isActive, rawMode, isRawModeSupported, setRawMode]);
}

export type { Key };
