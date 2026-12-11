/**
 * ../../index.js Compaction Utils
 *
 * 消息序列化工具 - 将消息转换为结构化文本格式
 */

import type {
  KodaXMessage,
  KodaXContentBlock,
  KodaXTextBlock,
  KodaXToolUseBlock,
  KodaXToolResultBlock,
  KodaXThinkingBlock,
} from '@kodax-ai/llm';

/**
 * 序列化对话为文本
 *
 * 将消息转换为结构化文本格式，保留完整内容不截断
 * 参考 pi-mono 的实现：让 LLM 决定重点，不通过截断丢失信息
 *
 * 输出格式:
 * ```
 * [User]: 用户说的内容
 * [Assistant thinking]: 内部推理
 * [Assistant]: 响应文本
 * [Assistant tool calls]: read(path="foo.ts"); edit(path="bar.ts", ...)
 * [Tool result]: 工具输出
 * ```
 *
 * @param messages - 消息列表
 * @returns 序列化后的文本
 */
export interface SerializeConversationOptions {
  /**
   * Controls whether historical assistant `thinking` blocks are serialized.
   * - `false` (default for non-replaying models): omit thinking blocks.
   * - `true`: include all thinking blocks verbatim (backward compatible).
   * - `{ maxTotalChars }`: include only the most recent thinking blocks up to
   *   `maxTotalChars` total characters so old chain-of-thought never balloons
   *   compaction prompts.
   */
  readonly includeThinking?: boolean | { readonly maxTotalChars: number };
}

export function serializeConversation(
  messages: KodaXMessage[],
  options?: SerializeConversationOptions,
): string {
  const includeThinking = options?.includeThinking ?? true;
  const maxThinkingChars =
    typeof includeThinking === 'object'
      ? Math.max(0, Math.floor(includeThinking.maxTotalChars))
      : undefined;

  // When a character budget is configured for thinking blocks, allocate it from
  // the newest messages backwards so recent reasoning is preferred over stale
  // early scratchpad.
  const allowedThinkingSlices = new Map<KodaXThinkingBlock, string>();
  if (maxThinkingChars !== undefined && maxThinkingChars > 0) {
    let remainingBudget = maxThinkingChars;
    for (let i = messages.length - 1; i >= 0 && remainingBudget > 0; i -= 1) {
      const msg = messages[i]!;
      if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
      for (let j = msg.content.length - 1; j >= 0 && remainingBudget > 0; j -= 1) {
        const block = msg.content[j]!;
        if (block.type !== 'thinking' || block.thinking.length === 0) continue;
        if (block.thinking.length <= remainingBudget) {
          allowedThinkingSlices.set(block, block.thinking);
          remainingBudget -= block.thinking.length;
        } else {
          const head = block.thinking.slice(0, remainingBudget);
          allowedThinkingSlices.set(block, `${head}… [thinking truncated]`);
          remainingBudget = 0;
        }
      }
    }
  }

  const lines: string[] = [];

  for (const msg of messages) {
    if (msg.role === 'user') {
      const text = extractTextFromMessage(msg);
      lines.push(`[User]: ${text}`);

      // 检查是否有 tool_result
      if (Array.isArray(msg.content)) {
        const toolResults = msg.content.filter(
          (b): b is KodaXToolResultBlock => b.type === 'tool_result'
        );
        for (const result of toolResults) {
          const content = typeof result.content === 'string'
            ? result.content
            : JSON.stringify(result.content);
          lines.push(`[Tool result]: ${content}`);
        }
      }
    } else if (msg.role === 'assistant') {
      if (Array.isArray(msg.content)) {
        // Thinking blocks
        if (includeThinking !== false) {
          const thinkingBlocks = msg.content.filter(
            (b): b is KodaXThinkingBlock => b.type === 'thinking'
          );
          for (const thinking of thinkingBlocks) {
            if (thinking.thinking.length === 0) continue;
            const rendered = maxThinkingChars !== undefined
              ? allowedThinkingSlices.get(thinking)
              : thinking.thinking;
            if (rendered) {
              lines.push(`[Assistant thinking]: ${rendered}`);
            }
          }
        }

        // Text blocks
        const textBlocks = msg.content.filter(
          (b): b is KodaXTextBlock => b.type === 'text'
        );
        for (const text of textBlocks) {
          lines.push(`[Assistant]: ${text.text}`);
        }

        // Tool calls
        const toolBlocks = msg.content.filter(
          (b): b is KodaXToolUseBlock => b.type === 'tool_use'
        );
        if (toolBlocks.length > 0) {
          const calls = toolBlocks.map(tc => {
            const input = tc.input as Record<string, unknown>;
            // 使用 JSON.stringify 保留完整参数，不截断
            const params = Object.entries(input)
              .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
              .join(', ');
            return `${tc.name}(${params})`;
          }).join('; ');
          lines.push(`[Assistant tool calls]: ${calls}`);
        }
      } else {
        lines.push(`[Assistant]: ${msg.content}`);
      }
    }
  }

  return lines.join('\n');
}

/**
 * 从消息中提取文本内容
 *
 * @param msg - 消息
 * @returns 文本内容
 */
function extractTextFromMessage(msg: KodaXMessage): string {
  if (typeof msg.content === 'string') {
    return msg.content;
  }

  const textBlocks = msg.content.filter(
    (b): b is KodaXTextBlock => b.type === 'text'
  );

  return textBlocks.map(b => b.text).join(' ');
}
