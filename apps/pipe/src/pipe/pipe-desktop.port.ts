/** The launcher tracks Desktop stream-json; the bridge supplies its frame format and session policy. */
type DesktopValue = null | boolean | number | string | readonly DesktopValue[] | DesktopRecord;
interface DesktopRecord {
  readonly [key: string]: DesktopValue | undefined;
}

interface FrameContext {
  readonly sessionId: string;
  uuid(): string;
}

interface DesktopTurnFrames {
  controlOk(requestId: string): DesktopRecord;
  controlError(requestId: string, error: string): DesktopRecord;
  controlCancelRequest(requestId: string): DesktopRecord;
  errorResultFrame(context: FrameContext, error: string): DesktopRecord;
  sessionStateChangedFrame(context: FrameContext, state: "idle"): DesktopRecord;
}

type DesktopMessageForwarder = (server: string, message: DesktopRecord) => Promise<DesktopRecord | undefined>;
type Every = (milliseconds: number, tick: () => void) => () => void;

interface StartSessionEnforcer {
  afterCall(call: {
    readonly serverName: string;
    readonly message: DesktopRecord;
    readonly reply: DesktopRecord;
  }): Promise<DesktopRecord>;
  close(): void;
}

interface DesktopStartSession {
  isJsonRecord(value: unknown): value is DesktopRecord;
  recordField(record: DesktopRecord | undefined, key: string): DesktopRecord | undefined;
  stringField(record: DesktopRecord | undefined, key: string): string | undefined;
  wireObject(entries: readonly (readonly [string, DesktopValue | undefined])[]): DesktopRecord;
  mcpMessageRequest(
    requestId: string,
    options: { readonly serverName: string; readonly message: DesktopRecord },
  ): DesktopRecord;
  isEnforcerCall(serverName: string, message: DesktopRecord): boolean;
  pickerModelIdOf(model: string): string;
  isMcpReplyError(reply: DesktopRecord | undefined): boolean;
  mcpReplyTextOf(reply: DesktopRecord | undefined): string;
  createStartSessionEnforcer(options: {
    readonly forward: DesktopMessageForwarder;
    sleep(milliseconds: number): Promise<void>;
    readonly every: Every | undefined;
  }): StartSessionEnforcer;
}

interface DesktopBridge {
  readonly frames: DesktopTurnFrames;
  readonly startSession: DesktopStartSession;
}

interface DesktopOutput extends DesktopBridge {
  write(bytes: Uint8Array): void | Promise<void>;
}

export type {
  DesktopBridge,
  DesktopMessageForwarder,
  DesktopOutput,
  DesktopRecord,
  DesktopStartSession,
  DesktopTurnFrames,
  Every,
  StartSessionEnforcer,
};
