import type { TranscriptRange, TranscriptSlice, TranscriptStat } from "./agy-file.adapter.ts";
import type { AgyRuleName } from "./agy-paths.policy.ts";

type ResolvePath = (path: string) => Promise<string | undefined>;

interface TranscriptWatch {
  close(): void;
}

interface WatchTranscriptOptions {
  onEvent(): void;
  onError(): void;
}

interface WatchFileOptions extends WatchTranscriptOptions {
  readonly dirPath: string;
  readonly fileName: string;
}

interface StateOptions {
  readonly home: string | undefined;
  readonly resolvePath: ResolvePath;
  statFile(path: string): TranscriptStat | undefined;
  watchFile(options: WatchFileOptions): TranscriptWatch | undefined;
}

interface CatalogToolFile {
  readonly name: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly text: string | undefined;
}

interface CatalogFiles {
  readonly mtimeMs: number;
  readonly tools: readonly CatalogToolFile[];
}

interface RuleFile {
  readonly path: string;
  readonly text: string;
}

interface TranscriptSource {
  readTranscript(id: string, range: TranscriptRange): Promise<TranscriptSlice | undefined>;
  statTranscript(id: string): Promise<TranscriptStat | undefined>;
  watchTranscript(id: string, callbacks: WatchTranscriptOptions): Promise<TranscriptWatch | undefined>;
}

interface AgyState extends TranscriptSource {
  /** The transcript that shortens nothing, which `agy` writes right after the other. */
  readonly whole: TranscriptSource;
  /** The end of what the task printed, by `agy`'s name for it. */
  readTaskLogTail(task: string, length: number): Promise<TranscriptSlice | undefined>;
  listTranscriptIds(): Promise<readonly string[]>;
  readCatalog(server: string, isDescribed: boolean): Promise<CatalogFiles | undefined>;
  listCatalogServers(): Promise<readonly string[]>;
  readMcpConfig(overridePath?: string): Promise<string | undefined>;
  ruleRealPath(name: AgyRuleName): Promise<string | undefined>;
  readRule(name: AgyRuleName): Promise<RuleFile | undefined>;
  resolveOutside(path: string): Promise<string | undefined>;
  /** Has the next `agy` read the password store again; false when none had given up on it. */
  retryPasswordStore(): Promise<boolean>;
  /** Metadata-only stamp of `agy`'s sign-in files so an idle warm `agy` restarts after an account change. */
  readSignInStamp?(): Promise<string>;
}

interface Files {
  path(relative: string | undefined): Promise<string | undefined>;
  isAgyPath(path: string): Promise<boolean>;
}

export type {
  AgyState,
  CatalogFiles,
  CatalogToolFile,
  Files,
  ResolvePath,
  RuleFile,
  StateOptions,
  TranscriptSource,
  TranscriptWatch,
  WatchTranscriptOptions,
};
