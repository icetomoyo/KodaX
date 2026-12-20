/**
 * Hooks 导出
 */

export { useTextBuffer } from "./useTextBuffer.js";
export type { UseTextBufferOptions } from "./useTextBuffer.js";

export {
  useInputHistory,
  hydrateSessionInputHistory,
  extractUserInputHistoryTexts,
} from "./useInputHistory.js";
export type {
  UseInputHistoryOptions,
  UseInputHistoryReturn,
  HydrateSessionInputHistoryOptions,
} from "./useInputHistory.js";

export { useAutocomplete, AutocompleteContextProvider, useAutocompleteContext } from "./useAutocomplete.js";
export type { UseAutocompleteOptions, UseAutocompleteReturn } from "./useAutocomplete.js";
// Note: File is useAutocomplete.tsx but imports use .js extension for ESM
