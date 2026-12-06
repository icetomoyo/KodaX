/**
 * KeypressParser - Terminal keypress parser - 终端按键解析器
 *
 * Reference implementation: Gemini CLI keypress.ts - 参考实现: Gemini CLI keypress.ts
 *
 * Resolves Ink useInput Backspace/Delete confusion issue: - 解决 Ink useInput 的 Backspace/Delete 混淆问题：
 * - Ink maps \x7f (ASCII 127) to delete - Ink 将 \x7f (ASCII 127) 映射为 delete
 * - But many terminals (especially Windows) send \x7f for Backspace key - 但很多终端（尤其是 Windows）发送 \x7f 表示 Backspace 键
 * - Real Delete key sends escape sequence \x1b[3~ - 真正的 Delete 键发送转义序列 \x1b[3~
 *
 * This parser's mapping rules (following Gemini CLI): - 本解析器的映射规则（参考 Gemini CLI）：
 * - \b (ASCII 8) → backspace - \b (ASCII 8) → backspace
 * - \x7f (ASCII 127) → backspace (not delete!) - \x7f (ASCII 127) → backspace (不是 delete!)
 * - \x1b[3~ → real delete - \x1b[3~ → 真正的 delete
 */

import type { KeyInfo } from "../types.js";

/**
 * Escape sequence to key name mapping - 转义序列到键名的映射
 */
const ESCAPE_SEQUENCE_MAP: Record<string, Partial<KeyInfo>> = {
  // Arrow keys - 方向键
  "[A": { name: "up" },
  "[B": { name: "down" },
  "[C": { name: "right" },
  "[D": { name: "left" },

  // Bracketed paste mode (Issue 075) - 粘贴模式 (Issue 075)
  // These sequences wrap pasted content, allowing us to distinguish paste from typing - 这些序列包装粘贴内容，让我们区分粘贴和输入
  "[200~": { name: "paste_start" },  // Start of pasted content - 粘贴内容开始
  "[201~": { name: "paste_end" },    // End of pasted content - 粘贴内容结束

  // Shift+Tab (common terminal sequence) - Shift+Tab (常见终端序列)
  "[Z": { name: "tab", shift: true },

  // Shift+arrow keys (some terminals) - Shift+方向键 (某些终端)
  "[1;2A": { name: "up", shift: true },
  "[1;2B": { name: "down", shift: true },
  "[1;2C": { name: "right", shift: true },
  "[1;2D": { name: "left", shift: true },

  // Modified Enter (CSI u + xterm modifyOtherKeys)
  "[13;2u": { name: "return", shift: true },
  "[13;3u": { name: "return", meta: true },  // Alt+Enter
  "[13;5u": { name: "return", ctrl: true },  // Ctrl+Enter
  "[27;2;13~": { name: "return", shift: true },
  "[27;3;13~": { name: "return", meta: true },
  "[27;5;13~": { name: "return", ctrl: true },
  "[92;5u": { name: "\\", ctrl: true },      // Ctrl+\ (CSI u)

  // Home/End - Home/End
  "[H": { name: "home" },
  "[F": { name: "end" },
  "[1~": { name: "home" },
  "[4~": { name: "end" },
  "[7~": { name: "home" }, // rxvt
  "[8~": { name: "end" }, // rxvt

  // Insert/Delete - Insert/Delete
  "[2~": { name: "insert" },
  "[3~": { name: "delete" }, // 真正的 Delete 键

  // Page Up/Down - Page Up/Down
  "[5~": { name: "pageup" },
  "[6~": { name: "pagedown" },

  // F1-F12 - F1-F12
  "[11~": { name: "f1" },
  "[12~": { name: "f2" },
  "[13~": { name: "f3" },
  "[14~": { name: "f4" },
  "[15~": { name: "f5" },
  "[17~": { name: "f6" },
  "[18~": { name: "f7" },
  "[19~": { name: "f8" },
  "[20~": { name: "f9" },
  "[21~": { name: "f10" },
  "[23~": { name: "f11" },
  "[24~": { name: "f12" },

  // xterm/gnome ESC O letter - xterm/gnome ESC O letter
  OP: { name: "f1" },
  OQ: { name: "f2" },
  OR: { name: "f3" },
  OS: { name: "f4" },
  OA: { name: "up" },
  OB: { name: "down" },
  OC: { name: "right" },
  OD: { name: "left" },
  OH: { name: "home" },
  OF: { name: "end" },
};

/**
 * Regex for escape sequences with modifier keys - 带修饰键的转义序列正则
 * Matches: ESC [ number ; modifier ~ or ESC [ 1 ; modifier letter - 匹配: ESC [ number ; modifier ~ 或 ESC [ 1 ; modifier letter
 */
const MODIFIED_KEY_RE = /^\x1b\[([0-9]+);?([0-9]+)?([~A-Za-z])?/;
const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;

function parseMouseButton(baseCode: number): "left" | "middle" | "right" | "unknown" {
  switch (baseCode & 0b11) {
    case 0:
      return "left";
    case 1:
      return "middle";
    case 2:
      return "right";
    default:
      return "unknown";
  }
}

/**
 * Parse modifier key bitmask - 解析修饰键位掩码
 * modifier: 1=shift, 2=alt, 4=ctrl, 8=meta. KeyInfo.meta is the Alt key, so
 * Alt and Meta both set it.
 */
function parseModifier(modifier: number): { shift: boolean; ctrl: boolean; meta: boolean } {
  return {
    shift: (modifier & 1) !== 0,
    ctrl: (modifier & 4) !== 0,
    meta: (modifier & (2 | 8)) !== 0,
  };
}

/**
 * Parse single keypress sequence - 解析单个按键序列
 *
 * @param sequence - Raw input sequence - 原始输入序列
 * @param inBracketedPaste - Whether we're inside a bracketed paste (Issue 075) - 是否在粘贴模式中 (Issue 075)
 * @returns Parsed KeyInfo object - 解析后的 KeyInfo 对象
 */
export function parseKeypress(sequence: string, inBracketedPaste: boolean = false): KeyInfo {
  const key: KeyInfo = {
    name: "",
    sequence,
    ctrl: false,
    meta: false,
    shift: false,
    insertable: false,
    isPasted: false,
  };
  if (!sequence || sequence.length === 0) {
    return key;
  }

  const sgrMouseMatch = sequence.match(SGR_MOUSE_RE);
  if (sgrMouseMatch) {
    const [, buttonCode, column, row, terminator] = sgrMouseMatch;
    const code = Number(buttonCode);
    const mouseColumn = Number(column);
    const mouseRow = Number(row);
    const modifierBits = code & (4 | 8 | 16);
    // Shift/Alt/Ctrl add 4/8/16 to the button code, so a wheel with a
    // modifier is 68, 72, 80, ...; compare without them.
    const buttonBits = code & ~modifierBits;

    key.shift = (modifierBits & 4) !== 0;
    key.meta = (modifierBits & 8) !== 0;
    key.ctrl = (modifierBits & 16) !== 0;

    if (buttonBits === 64) {
      key.name = "wheelup";
      key.mouse = {
        action: "wheel",
        button: "wheelup",
        row: mouseRow,
        column: mouseColumn,
      };
      return key;
    }

    if (buttonBits === 65) {
      key.name = "wheeldown";
      key.mouse = {
        action: "wheel",
        button: "wheeldown",
        row: mouseRow,
        column: mouseColumn,
      };
      return key;
    }

    key.name = "mouse";
    key.mouse = {
      action:
        terminator === "m"
          ? "release"
          : (code & 32) !== 0
            ? "drag"
            : "press",
      button: parseMouseButton(code),
      row: mouseRow,
      column: mouseColumn,
    };
    return key;
  }

  // 1. CRLF sequence (CR+LF) - Windows paste newline (Issue 075) - 1. CRLF 序列 (CR+LF) - Windows 粘贴换行 (Issue 075)
  // Must be checked before single CR/LF - 必须在单独的 CR/LF 之前检查
  if (sequence === "\r\n") {
    key.name = "newline";
    return key;
  }

  // 2. Enter (CR) - 2. 回车 (CR)
  // During bracketed paste, treat CR as newline instead of return (Issue 075) - 粘贴模式中，将 CR 当作换行而非提交 (Issue 075)
  if (sequence === "\r") {
    key.name = inBracketedPaste ? "newline" : "return";
    return key;
  }

  // 3. Line feed (LF) - Ctrl+J or terminal-sent newline - 3. 换行 (LF) - Ctrl+J 或终端发送的换行
  // Reference Gemini CLI: Ctrl+J is used to insert newline - 参考 Gemini CLI: Ctrl+J 用于插入换行
  if (sequence === "\n") {
    key.name = "newline";  // Use "newline" to distinguish from "return" - 使用 "newline" 区分于 "return"
    return key;
  }

  // 3. Tab - 3. Tab
  if (sequence === "\t") {
    key.name = "tab";
    return key;
  }

  // 4. Backspace (critical fix!) - 4. Backspace (关键修复!)
  // Both \b (ASCII 8) and \x7f (ASCII 127) should be recognized as backspace - \b (ASCII 8) 或 \x7f (ASCII 127) 都应识别为 backspace
  // This is the key to solving Windows terminal issues - 这是解决 Windows 终端问题的关键
  if (sequence === "\b" || sequence === "\x7f") {
    key.name = "backspace";
    return key;
  }

  // Alt+Backspace - Alt+Backspace
  if (sequence === "\x1b\b" || sequence === "\x1b\x7f") {
    key.name = "backspace";
    key.meta = true;
    return key;
  }

  // Alt+Enter (\x1b\r) vs Alt+LF / Shift+Enter (\x1b\n)
  if (sequence === "\x1b\r") {
    key.name = "return";
    key.meta = true;
    return key;
  }
  if (sequence === "\x1b\n") {
    key.name = "enter";
    key.shift = true;
    return key;
  }

  // Ctrl+\ (ASCII 28 / FS) — opens the session list (FEATURE_324 U09)
  if (sequence === "\x1c") {
    key.name = "\\";
    key.ctrl = true;
    return key;
  }

  // 5. Escape - 5. Escape
  if (sequence === "\x1b" || sequence === "\x1b\x1b") {
    key.name = "escape";
    key.meta = sequence.length === 2;
    return key;
  }

  // 6. Space - 6. Space
  if (sequence === " " || sequence === "\x1b ") {
    key.name = "space";
    key.meta = sequence.length === 2;
    key.insertable = !key.meta; // Regular space is insertable - 普通空格可插入
    return key;
  }

  // 7. Ctrl+letter (ASCII 1-26) - 7. Ctrl+字母 (ASCII 1-26)
  if (sequence.length === 1 && sequence.charCodeAt(0) <= 26) {
    key.name = String.fromCharCode(sequence.charCodeAt(0) + 96); // 1->a, 2->b, etc.
    key.ctrl = true;
    return key;
  }

  // 8. Digits (0-9) - insertable - 8. 数字 (0-9) - 可插入
  if (sequence.length === 1 && sequence >= "0" && sequence <= "9") {
    key.name = sequence;
    key.insertable = true;
    return key;
  }

  // 9. Lowercase letters - insertable - 9. 小写字母 - 可插入
  if (sequence.length === 1 && sequence >= "a" && sequence <= "z") {
    key.name = sequence;
    key.insertable = true;
    return key;
  }

  // 10. Uppercase letters (Shift+letter) - insertable - 10. 大写字母 (Shift+字母) - 可插入
  if (sequence.length === 1 && sequence >= "A" && sequence <= "Z") {
    key.name = sequence.toLowerCase();
    key.shift = true;
    key.insertable = true;
    return key;
  }

  // 11. Printable characters - insertable - 11. 可打印字符 - 可插入
  if (sequence.length === 1 && sequence.charCodeAt(0) >= 32) {
    key.name = sequence;
    key.insertable = true;
    return key;
  }

  // 12. Escape sequences (starting with ESC) - 12. 转义序列 (以 ESC 开头)
  if (sequence.startsWith("\x1b")) {
    const afterEsc = sequence.slice(1);

    // Alt+single character - insertable (except for modifier keys) - Alt+单字符 - 可插入（除了修饰键）
    if (afterEsc.length === 1) {
      key.meta = true;
      if (afterEsc >= "a" && afterEsc <= "z") {
        key.name = afterEsc;
        key.insertable = true;
      } else if (afterEsc >= "A" && afterEsc <= "Z") {
        key.name = afterEsc.toLowerCase();
        key.shift = true;
        key.insertable = true;
      } else if (afterEsc.charCodeAt(0) >= 32) {
        key.name = afterEsc;
        key.insertable = true;
      }
      return key;
    }

    // Check for modified sequences - 检查带修饰键的序列
    const modifiedMatch = sequence.match(MODIFIED_KEY_RE);
    if (modifiedMatch) {
      const [, codeNum, modifierStr, suffix] = modifiedMatch;
      const effectiveSuffix = suffix || "~";

      // First try direct lookup with afterEsc (for CSI u format like [13;2u) - 首先尝试直接用 afterEsc 查找（用于 CSI u 格式如 [13;2u）
      const directCode = afterEsc;
      const directMapped = ESCAPE_SEQUENCE_MAP[directCode];
      if (directMapped) {
        Object.assign(key, directMapped);
        return key;
      }

      // Then look up the unmodified key: ESC [ 1 ; 5 D -> "[D", ESC [ 3 ; 5 ~ -> "[3~".
      const code = effectiveSuffix === "~" ? "[" + codeNum + "~" : "[" + effectiveSuffix;
      const baseKey = ESCAPE_SEQUENCE_MAP[code];
      if (baseKey && baseKey.name) {
        key.name = baseKey.name;

        // Parse modifier keys - 解析修饰键
        if (modifierStr) {
          const modifier = parseInt(modifierStr, 10) - 1;
          const mods = parseModifier(modifier);
          Object.assign(key, mods);
        }
        return key;
      }
    }

    // Look up regular escape sequences - 查找普通转义序列
    const escCode = afterEsc;
    const mapped = ESCAPE_SEQUENCE_MAP[escCode];
    if (mapped) {
      Object.assign(key, mapped);
      return key;
    }

    // Double ESC (Alt key in some terminals) - 双 ESC (某些终端的 Alt 键)
    if (sequence.startsWith("\x1b\x1b")) {
      key.meta = true;
      const subSequence = "\x1b" + sequence.slice(2);
      const subKey = parseKeypress(subSequence);
      key.name = subKey.name;
      return key;
    }
  }

  return key;
}

/**
 * Keypress parser class - 按键解析器类
 *
 * Used for processing terminal input streams, correctly parsing multi-byte escape sequences - 用于处理终端输入流，正确解析多字节转义序列
 *
 * Reference Gemini CLI's emitKeys implementation: - 参考 Gemini CLI 的 emitKeys 实现：
 * - Does not wait for more data, processes immediately - 不等待更多数据，立即处理
 * - Uses external timeout mechanism to handle incomplete ESC sequences - 通过外部超时机制处理不完整的 ESC 序列
 */
export class KeypressParser {
  private buffer: string = "";
  private listeners: Array<(key: KeyInfo) => void> = [];
  /** Whether in timeout flush mode (handling incomplete ESC sequences) - 是否处于超时刷新模式（处理不完整的 ESC 序列） */
  private flushing = false;
  /** Whether we're inside a bracketed paste (Issue 075) - 是否在粘贴模式中 (Issue 075) */
  private inBracketedPaste = false;
  /**
   * Issue 121: accumulator for content arriving between `paste_start` and
   * `paste_end`. Bracketed paste from the terminal normally arrives byte-by-
   * byte, so if we emitted per-char events downstream consumers (PasteStore
   * threshold, Layer 1 placeholder insert) would never see the full paste
   * in one call. We buffer insertable content here and emit ONE synthetic
   * aggregated event at `paste_end`.
   */
  private pasteAccumulator: string = "";
  private reportListeners: Array<(report: string) => void> = [];

  /**
   * Add keypress listener - 添加按键监听器
   */
  onKeypress(listener: (key: KeyInfo) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) {
        this.listeners.splice(index, 1);
      }
    };
  }

  /** Listens for terminal reports such as the OSC 11 background colour; they never reach keypress listeners. */
  onTerminalReport(listener: (report: string) => void): () => void {
    this.reportListeners.push(listener);
    return () => {
      this.reportListeners = this.reportListeners.filter(existing => existing !== listener);
    };
  }

  /**
   * Process input data - 处理输入数据
   *
   * @param data - Raw input data (can be Buffer or string) - 原始输入数据（可以是 Buffer 或 string）
   * @param flush - Whether in timeout flush mode (handling incomplete ESC sequences) - 是否为超时刷新模式（处理不完整的 ESC 序列）
   */
  feed(data: Buffer | string, flush = false): void {
    const input = typeof data === "string" ? data : data.toString("utf8");
    this.buffer += input;
    this.flushing = flush;
    this.processBuffer();
  }

  /**
   * Process data in buffer - 处理缓冲区中的数据
   */
  private processBuffer(): void {
    while (this.buffer.length > 0) {
      const result = this.extractNextSequence();
      if (!result) {
        // In flush mode, send directly if there's still data - 在刷新模式下，如果还有数据，直接发送
        if (this.flushing && this.buffer.length > 0) {
          const sequence = this.buffer;
          this.buffer = "";
          const key = parseKeypress(sequence, this.inBracketedPaste);
          this.emit(key);
        }
        break;
      }

      const { sequence, remaining } = result;
      this.buffer = remaining;

      if (sequence === "\x1b[I" || sequence === "\x1b[O") {
        // DEC focus-in / focus-out report (CSI ?1004h), never a key.
        for (const listener of this.reportListeners) listener(sequence);
        continue;
      }

      if (sequence.length > 2 && sequence.startsWith("\x1b]")) {
        // A terminal report, never a key. A report cut short is dropped.
        if (sequence.endsWith("\x07") || sequence.endsWith("\x1b\\")) {
          for (const listener of this.reportListeners) listener(sequence);
        }
        continue;
      }

      const key = parseKeypress(sequence, this.inBracketedPaste);

      // Handle bracketed paste mode state transitions (Issue 075) - 处理粘贴模式状态转换 (Issue 075)
      if (key.name === "paste_start") {
        this.inBracketedPaste = true;
        this.pasteAccumulator = ""; // Issue 121: start fresh accumulator
        continue; // Don't emit paste_start to listeners - 不要将 paste_start 发送给监听器
      }
      if (key.name === "paste_end") {
        this.inBracketedPaste = false;
        // Issue 121: emit one aggregated event carrying the whole paste body
        // so downstream Layer 1 threshold (PasteStore) sees the full content
        // in a single call. Without this, bracketed paste's per-char emission
        // would prevent the placeholder logic from ever triggering.
        this.flushPasteAccumulator();
        continue;
      }

      this.emit(key);
    }
  }

  /**
   * Flush the accumulated paste content as one synthetic keypress event.
   * Called when `paste_end` arrives. Newlines inside the paste are preserved
   * in the aggregated `sequence` so the buffer layer can split them normally.
   */
  private flushPasteAccumulator(): void {
    if (this.pasteAccumulator.length === 0) return;
    const aggregated: KeyInfo = {
      name: "paste",
      sequence: this.pasteAccumulator,
      ctrl: false,
      meta: false,
      shift: false,
      insertable: true,
      isPasted: true,
    };
    this.pasteAccumulator = "";
    for (const listener of this.listeners) {
      listener(aggregated);
    }
  }

  /**
   * A terminal report (`ESC ] … BEL` or `ESC ] … ESC \`), such as the answer
   * to the OSC 11 background query. Until the terminator arrives the parser
   * waits; on the idle flush, an unterminated `ESC ] <digits>;` is a report
   * cut short and is dropped, because emitting it would type its text into
   * the prompt. Anything else after `ESC ]` falls through as Alt+].
   */
  private extractOscReport(): { sequence: string; remaining: string } | null | undefined {
    const bell = this.buffer.indexOf("\x07", 2);
    const st = this.buffer.indexOf("\x1b\\", 2);
    const end = bell >= 0 && (st < 0 || bell < st) ? bell + 1 : st >= 0 ? st + 2 : -1;
    if (end > 0) return { sequence: this.buffer.slice(0, end), remaining: this.buffer.slice(end) };
    if (!this.flushing) return null;
    const partial = /^\x1b\]\d+;[0-9A-Za-z:/;?]*/.exec(this.buffer);
    if (partial) return { sequence: partial[0], remaining: this.buffer.slice(partial[0].length) };
    return undefined;
  }

  /**
   * Extract next complete keypress sequence from buffer - 从缓冲区提取下一个完整的按键序列
   *
   * Key improvement (following Gemini CLI): - 关键改进（参考 Gemini CLI）：
   * - Does not wait for more data, immediately processes known complete sequences - 不等待更多数据，立即处理已知的完整序列
   * - For incomplete ESC sequences, relies on external timeout mechanism calling feed("", true) to flush - 对于不完整的 ESC 序列，依赖外部超时机制调用 feed("", true) 刷新
   */
  private extractNextSequence(): { sequence: string; remaining: string } | null {
    if (this.buffer.length === 0) {
      return null;
    }

    const firstChar = this.buffer[0];

    // Non-ESC character - check for special sequences - 非 ESC 字符 - 检查特殊序列
    if (firstChar !== "\x1b") {
      // CRLF handling (Issue 075) - extract \r\n as a single sequence - CRLF 处理 (Issue 075) - 将 \r\n 提取为单个序列
      if (firstChar === "\r" && this.buffer.length >= 2 && this.buffer[1] === "\n") {
        return {
          sequence: this.buffer.slice(0, 2),
          remaining: this.buffer.slice(2),
        };
      }

      // Single character - 单个字符
      return {
        sequence: this.buffer[0]!,
        remaining: this.buffer.slice(1),
      };
    }

    // Escape sequence starting with ESC - ESC 开头的转义序列
    if (this.buffer.length === 1) {
      // Only ESC
      if (this.flushing) {
        // Timeout flush mode: send ESC immediately - 超时刷新模式：立即发送 ESC
        return {
          sequence: this.buffer,
          remaining: "",
        };
      }
      // Non-flush mode: wait for timeout or more data - 非刷新模式：等待超时或更多数据
      return null;
    }

    const secondChar = this.buffer[1];

    if (secondChar === "]") {
      const report = this.extractOscReport();
      if (report !== undefined) return report;
    }

    // ESC + single character (Alt combination) - return immediately - ESC + 单字符 (Alt 组合) - 立即返回
    if (secondChar !== "[" && secondChar !== "O") {
      return {
        sequence: this.buffer.slice(0, 2),
        remaining: this.buffer.slice(2),
      };
    }

    if (this.buffer.startsWith("\x1b[<")) {
      let endPos = 3;
      while (endPos < this.buffer.length) {
        const ch = this.buffer[endPos];
        if (!ch) break;

        if ((ch >= "0" && ch <= "9") || ch === ";" || ch === "<") {
          endPos++;
          continue;
        }

        if (ch === "M" || ch === "m") {
          endPos++;
          return {
            sequence: this.buffer.slice(0, endPos),
            remaining: this.buffer.slice(endPos),
          };
        }

        break;
      }

      if (this.flushing) {
        return {
          sequence: this.buffer,
          remaining: "",
        };
      }

      return null;
    }

    // Escape sequence starting with ESC [ or ESC O - ESC [ 或 ESC O 开头的转义序列
    // Find sequence end position - 查找序列结束位置
    let endPos = 2;
    while (endPos < this.buffer.length) {
      const ch = this.buffer[endPos];
      if (!ch) break;

      // Digits and semicolon continue sequence - 数字和分号继续序列
      if ((ch >= "0" && ch <= "9") || ch === ";") {
        endPos++;
        continue;
      }

      // Letter or ~ ends sequence - 字母或 ~ 结束序列
      if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "~") {
        endPos++;
        break;
      }

      // Other characters end sequence - 其他字符结束
      break;
    }

    // Check if complete escape sequence was found - 检查是否找到完整的转义序列
    const lastChar = this.buffer[endPos - 1];
    const isComplete = lastChar && (
      (lastChar >= "A" && lastChar <= "Z") ||
      (lastChar >= "a" && lastChar <= "z") ||
      lastChar === "~"
    );

    if (isComplete) {
      // Complete escape sequence, return immediately - 完整的转义序列，立即返回
      return {
        sequence: this.buffer.slice(0, endPos),
        remaining: this.buffer.slice(endPos),
      };
    }

    // Incomplete escape sequence - 不完整的转义序列
    if (this.flushing) {
      // Timeout flush mode: return current buffer - 超时刷新模式：返回当前缓冲区
      return {
        sequence: this.buffer.slice(0, endPos),
        remaining: this.buffer.slice(endPos),
      };
    }

    // Non-flush mode: wait for more data or timeout - 非刷新模式：等待更多数据或超时
    return null;
  }

  /**
   * Emit keypress event to all listeners - 发送按键事件给所有监听器
   *
   * Issue 121: while `inBracketedPaste` is true, the parser buffers printable
   * content + newlines into `pasteAccumulator` instead of emitting each char.
   * `flushPasteAccumulator` then emits the whole paste as one synthetic
   * keypress event when `paste_end` arrives. This preserves Issue 075's CRLF
   * normalization (CR/LF both become `\n` inside the accumulator) while
   * letting Layer 1 threshold logic see the full paste size.
   */
  private emit(key: KeyInfo): void {
    // Inject bracketed paste state into key before emitting - 注入粘贴模式状态到 key
    if (this.inBracketedPaste) {
      key.isPasted = true;

      // Accumulate insertable text and paste-mode newlines instead of emitting.
      // Other special keys (escape, arrows, etc.) while pasting are dropped
      // — they are terminal control sequences that don't belong in text.
      if (key.insertable) {
        this.pasteAccumulator += key.sequence;
        return;
      }
      if (key.name === "newline") {
        this.pasteAccumulator += "\n";
        return;
      }
      // Drop any other events during bracketed paste (return/backspace/etc.
      // should not appear inside a paste body).
      return;
    }
    for (const listener of this.listeners) {
      listener(key);
    }
  }
  /**
   * Clear buffer - 清空缓冲区
   */
  clear(): void {
    this.buffer = "";
  }
}

/**
 * Check if is a function key (non-character input) - 检查是否是功能键（非字符输入）
 */
export function isFunctionKey(key: KeyInfo): boolean {
  const functionKeys = [
    "up",
    "down",
    "left",
    "right",
    "home",
    "end",
    "insert",
    "delete",
    "pageup",
    "pagedown",
    "wheelup",
    "wheeldown",
    "f1",
    "f2",
    "f3",
    "f4",
    "f5",
    "f6",
    "f7",
    "f8",
    "f9",
    "f10",
    "f11",
    "f12",
    "tab",
    "return",
    "enter",
    "backspace",
    "escape",
  ];
  return functionKeys.includes(key.name);
}

/**
 * Check if is a printable character - 检查是否是可打印字符
 */
export function isPrintable(key: KeyInfo): boolean {
  if (key.ctrl || key.meta) {
    return false;
  }
  if (isFunctionKey(key)) {
    return false;
  }
  return key.sequence.length === 1 && key.sequence.charCodeAt(0) >= 32;
}

/**
 * Get display name of key - 获取按键的显示名称
 */
export function getKeyDisplayName(key: KeyInfo): string {
  const parts: string[] = [];

  if (key.ctrl) parts.push("Ctrl");
  if (key.meta) parts.push("Alt");
  if (key.shift) parts.push("Shift");

  if (key.name) {
    parts.push(key.name.toUpperCase());
  } else if (key.sequence) {
    parts.push(key.sequence);
  }

  return parts.join("+");
}
