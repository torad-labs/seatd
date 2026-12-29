import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { ruleScope, type SourceLine } from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/** Lines that build the frame telling Desktop its state, each deciding the state itself, and lines that do not. */
const SITE_CASES: readonly SourceLine[] = [
  { code: 'import { sessionStateChangedFrame } from "./acp-frames.policy.ts";', reports: 1 },
  { code: 'import * as frames from "./acp-frames.policy.ts";' },
  { code: "declare const state: { deps: { writeLine(line: unknown): void; uuid(): string } };" },
  { code: "declare const live: { sessionId: string };" },
  { code: "declare const context: { sessionId: string; uuid(): string };" },
  {
    code: 'state.deps.writeLine(sessionStateChangedFrame({ sessionId: live.sessionId, uuid: () => state.deps.uuid() }, "requires_action"));',
    reports: 1,
  },
  { code: 'state.deps.writeLine(sessionStateChangedFrame(context, "idle"));', reports: 1 },
  { code: 'state.deps.writeLine(frames.sessionStateChangedFrame(context, "running"));', reports: 1 },
  { code: "const told = sessionStateChangedFrame;", reports: 1 },
  { code: "const builders = { sessionStateChangedFrame };", reports: 1 },
  { code: "tellSessionState(state, live);" },
];

const SITE = "apps/pipe/src/acp/acp-card-site.service.ts";
const TOLD = "apps/pipe/src/acp/acp-desktop-state.service.ts";
const TEST_FILE = "apps/pipe/src/acp/acp-card-site.service.test.ts";
const HELPER = "apps/pipe/src/acp/_acp-card-scene.ts";

test("session-state-told-once refuses naming the state frame's builder anywhere in the translator but its one teller", async () => {
  const { reported, expected } = await ruleScope({
    ruleId: "session-state-told-once",
    cases: SITE_CASES,
    covered: [SITE],
    left: [TOLD, TEST_FILE, HELPER],
  });
  expect(reported).toEqual(expected);
});
