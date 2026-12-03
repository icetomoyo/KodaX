/**
 * The settings of a Host that are plain data. Kept apart from the Host
 * assembly so the client entry can name them without the runtime's types.
 */
export interface KodaXHostSettings {
  /**
   * The KodaX data root this Host owns, as an absolute path. Give it a home of
   * its own: while it runs, no other Host, CLI or app can serve that home.
   */
  readonly home: string;
  /** The provider new Sessions use unless they name one. */
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  /** How long a tool approval waits for an answer; 0 waits indefinitely. Defaults to thirty minutes. */
  readonly permissionTimeoutMs?: number;
  /** How long a question to the person waits; 0 (default) waits indefinitely. */
  readonly userInputTimeoutMs?: number;
}
