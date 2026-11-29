type ProtocolDirection = "app->cli" | "cli->app";

interface RecordedProtocolLine {
  readonly ts: string;
  readonly dir: ProtocolDirection;
  readonly seat: string;
  readonly hostSession?: string;
  readonly cliSessionId?: string;
  readonly frame?: unknown;
  readonly raw?: string;
}

export type { ProtocolDirection, RecordedProtocolLine };
