/**
 * Shared declarations for the autocomplete & completer subsystem.
 *
 * Extracted to break cycles between `autocomplete.ts`, `argument-completer.ts`,
 * `skill-completer.ts`, and `command-arguments.ts`.
 */

/**
 * Completion item - 补全项
 */
export interface Completion {
  text: string;                // Completion text - 补全文本
  display: string;             // Display text - 显示文本
  description?: string;        // Description - 描述
  type: 'file' | 'command' | 'argument' | 'skill';
  /** Match score (internal use) - 匹配评分（内部使用） */
  score?: number;
}

/**
 * Completer interface - 补全器接口
 */
export interface Completer {
  canComplete(input: string, cursorPos: number): boolean;
  getCompletions(input: string, cursorPos: number): Promise<Completion[]>;
}

/**
 * Find the last valid command prefix slash in the input.
 * A valid command prefix slash is at position 0 or preceded by whitespace.
 * This is needed to distinguish the command slash from slashes within arguments
 * (e.g., "/model anthropic/cl" where the second slash separates provider from model).
 * Returns -1 if no valid command prefix slash is found.
 *
 * 查找输入中最后一个有效的命令前缀斜杠。
 * 有效命令前缀斜杠位于位置 0 或前面是空白字符。
 * 需要区分命令斜杠和参数中的斜杠
 * （如 "/model anthropic/cl" 中第二个斜杠分隔 provider 和 model）。
 */
export function findCommandSlashIndex(beforeCursor: string): number {
  let idx = beforeCursor.lastIndexOf('/');
  if (idx === -1) return -1;

  while (idx > 0 && !/\s/.test(beforeCursor[idx - 1] ?? '')) {
    idx = beforeCursor.lastIndexOf('/', idx - 1);
    if (idx === -1) return -1;
  }
  return idx;
}

/** Argument definition for autocomplete. */
export interface ArgumentDefinition {
  /** Argument name/value. */
  name: string;
  /** Description for display. */
  description: string;
  /** Argument type. */
  type?: 'string' | 'number' | 'boolean' | 'enum';
  /** Whether this argument is required. */
  required?: boolean;
}

/** Command arguments registry type. */
export type CommandArgumentsRegistry = Map<string, ArgumentDefinition[]>;
