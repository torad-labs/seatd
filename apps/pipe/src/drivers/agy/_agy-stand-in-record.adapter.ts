import { wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { AGY_PROFILE } from "../../adapters/agy-state/agy-paths.policy.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";

const { existsSync, join, mkdirSync, readFileSync, writeFileSync }: typeof fixture = fixture;

/** Where AGY keeps its record of a conversation, in the home `home`. */
function recordFolder(home: string, conversation: string): string {
  return join(home, AGY_PROFILE, "brain", conversation, ".system_generated/logs");
}

/** What was sent, as AGY writes it down. */
function inputRow(message: string): JsonRecord {
  const content = `<USER_REQUEST>\n${message}\n</USER_REQUEST>`;
  return { type: "USER_INPUT", source: "USER_EXPLICIT", content };
}

/** The record the stand-in for AGY keeps of a conversation. It goes on with one that is there already. */
class StandInRecord {
  readonly conversation: string;
  readonly folder: string;
  readonly path: string;
  readonly rows: string[] = [];

  constructor(home: string, conversation: string) {
    this.conversation = conversation;
    this.folder = recordFolder(home, conversation);
    this.path = join(this.folder, "transcript_full.jsonl");
    if (existsSync(this.path)) {
      this.rows.push(...readFileSync(this.path, "utf8").trimEnd().split("\n"));
    }
  }

  /** Writes the next row, and answers its step. */
  add(fields: JsonRecord): number {
    const step = this.rows.length;
    const own = wireObject([
      ["step_index", step],
      ["created_at", new Date().toISOString()],
    ]);
    this.rows.push(JSON.stringify({ ...own, status: "DONE", ...fields }));
    mkdirSync(this.folder, { recursive: true });
    writeFileSync(this.path, `${this.rows.join("\n")}\n`);
    return step;
  }
}

export { inputRow, StandInRecord };
