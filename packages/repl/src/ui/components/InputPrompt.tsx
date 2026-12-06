/**
 * InputPrompt - Input prompt component - 输入提示组件
 *
 * Integrates multi-line input, history navigation, keyboard shortcuts
 * through a dedicated prompt input controller. - 通过独立的输入控制器集成多行输入、历史导航和键盘快捷键
 */

import React from "react";
import { Box } from "../tui.js";
import { TextInput } from "./TextInput.js";
import { SYMBOLS } from "../themes/index.js";
import { useKeyLayer } from "../contexts/KeypressContext.js";
import type { InputPromptProps } from "../types.js";
import { usePromptInputController } from "../utils/prompt-input-controller.js";

/**
 * Extended props for InputPrompt with autocomplete support
 * InputPrompt 的扩展属性，支持自动补全
 */
export interface InputPromptAutocompleteProps extends InputPromptProps {
  /** Working directory for file completion - 閺傚洣娆㈢悰銉ュ弿閻ㄥ嫬浼愭担婊呮窗瑜?*/
  cwd?: string;
  /** Git root for skill discovery - 技能发现的 Git 根目录 */
  gitRoot?: string;
  sessionId?: string;
  /** Whether autocomplete is enabled (default: true) - 是否启用自动补全（默认：true） */
  autocompleteEnabled?: boolean;
}

export const InputPrompt: React.FC<InputPromptAutocompleteProps> = ({
  onSubmit,
  onHistoryRecall,
  onPopPendingInputs,
  placeholder = "Type a message...",
  suggestion,
  onDismissSuggestion,
  prompt = SYMBOLS.prompt,
  focus = true,
  initialValue = "",
  cwd,
  gitRoot,
  sessionId,
  autocompleteEnabled = true,
  onInputChange,
  onPasteFallback,
  label,
  canSteer,
  width,
}) => {
  const {
    cursor,
    lines,
    handleKey,
    isPasting,
    terminalFocused,
    editingMode,
  } = usePromptInputController({
    onSubmit,
    focus,
    initialValue,
    cwd,
    gitRoot,
    sessionId,
    autocompleteEnabled,
    onInputChange,
    onPasteFallback,
    onHistoryRecall,
    onPopPendingInputs,
    canSteer,
    suggestion,
    onDismissSuggestion,
  });

  // Tab is bound so an open completion list wins over the global focus cycle;
  // everything else, Esc included, comes after the global keys. The buffer
  // ignores keys while it is unfocused.
  useKeyLayer({
    scope: "composer",
    entries: [{ keys: [{ key: "tab" }], run: handleKey }],
    otherwise: handleKey,
  });

  return (
    <Box flexDirection="column">
      <TextInput
        lines={lines}
        cursorRow={cursor.row}
        cursorCol={cursor.col}
        prompt={prompt}
        placeholder={suggestion || placeholder}
        focus={focus}
        terminalFocused={terminalFocused}
        isPasting={isPasting}
        editingMode={editingMode}
        label={label}
        width={width}
      />
    </Box>
  );
};
