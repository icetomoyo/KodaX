/**
 * KodaX Core Errors
 *
 * 错误类型体系 - 提供结构化的错误处理
 */

import { KodaXError } from '@kodax-ai/llm';

export { KodaXError, KodaXProviderError, KodaXRateLimitError } from '@kodax-ai/llm';

/** 工具执行错误 */
export class KodaXToolError extends KodaXError {
  constructor(
    message: string,
    public readonly toolName: string,
    public readonly toolId?: string
  ) {
    super(message, 'TOOL_ERROR');
    this.name = 'KodaXToolError';
  }
}

/** 会话错误 */
export class KodaXSessionError extends KodaXError {
  constructor(message: string, public readonly sessionId?: string) {
    super(message, 'SESSION_ERROR');
    this.name = 'KodaXSessionError';
  }
}

/** 终端不支持错误 */
export class KodaXTerminalError extends KodaXError {
  /** 建议的替代命令 */
  public readonly suggestions: string[];

  constructor(message: string, suggestions: string[] = []) {
    super(message, 'TERMINAL_ERROR');
    this.name = 'KodaXTerminalError';
    this.suggestions = suggestions;
  }
}
