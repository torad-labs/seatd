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

interface DesktopStartSession {
  isJsonRecord(value: unknown): value is DesktopRecord;
  recordField(record: DesktopRecord | undefined, key: string): DesktopRecord | undefined;
  stringField(record: DesktopRecord | undefined, key: string): string | undefined;
  wireObject(entries: readonly (readonly [string, DesktopValue | undefined])[]): DesktopRecord;
}

interface DesktopBridge {
  readonly frames: DesktopTurnFrames;
  readonly startSession: DesktopStartSession;
}

interface DesktopOutput extends DesktopBridge {
  write(bytes: Uint8Array): void | Promise<void>;
}

export type { DesktopBridge, DesktopOutput, DesktopRecord, DesktopStartSession, DesktopTurnFrames };
