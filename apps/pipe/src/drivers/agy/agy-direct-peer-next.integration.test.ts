import { expect, test } from "bun:test";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import type { Command, Dispatch } from "../../stream/operation.types.ts";
import { bindOperations } from "../../stream/operation-binding.service.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { session } from "../../translators/_desktop-samples.ts";
import { desktopOperations } from "../../translators/desktop-operations.service.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { setup, wireLaunch } from "./_desktop-scenes.adapter.ts";

const BURST_LENGTH = 15;
const BURST_WITH_RECEIPT = 16;
const EXPECTED_WRITES = 3;
const { rmSync, temporary }: typeof fixture = fixture;

// Real Desktop burst: 8 plain peers, 7 marked next. The sender's MCP
// success is insufficient. Require a native input for every directed body.
function waiting(s: ReturnType<typeof setup>): void {
  s.adapter.input = s.id();
  s.adapter.address = { root: s.owner, step: 1 };
  for (const id of [s.id(), s.id()]) {
    s.send("waiting", {
      type: "control_request",
      id,
      name: "set_message_waiting",
      payload: { waiting: true },
    });
  }
}
function priority(i: number): { selectedPriority: "next" | undefined; selectedKind: "defer" | "submit" } {
  let selectedPriority: "next" | undefined;
  if (i % 2 === 1) {
    selectedPriority = "next";
  } else {
    selectedPriority = undefined;
  }
  let selectedKind: "defer" | "submit";
  if (i % 2 === 1) {
    selectedKind = "defer";
  } else {
    selectedKind = "submit";
  }
  return { selectedPriority, selectedKind };
}
test("fifteen directed messages preserve every idle and busy input outside a person's held transfer", async () => {
  const root = temporary("peer-next-");
  const s = setup(root);
  try {
    wireLaunch(s);
    const origin = { kind: "peer", from: `local_${s.id()}` };
    const n = s.effects.length;
    waiting(s);
    const tail = s.id();
    expect(s.send("tail", user(tail, "human B", "next")).disposition).toBe("isolated");
    expect(s.effects[n]?.value.channel).toBe("stdin");
    const ids = new Set<string>();
    for (let i = 0; i < BURST_LENGTH; i += 1) {
      const id = s.id();
      const content = `directed ${i}`;
      const { selectedPriority, selectedKind } = priority(i);
      const frame = { ...user(id, content, selectedPriority), content, origin };
      const r = s.send("peer", frame);
      expect(r.received).toMatchObject({
        kind: selectedKind,
        id,
        origin: "peer",
        parts: [content],
      });
      expect(r.disposition).toBe("isolated");
      const value = s.effects[n + 1 + i]?.value;
      if (value?.channel !== "stdin" || typeof value.line !== "string") {
        throw new Error("no native record");
      }
      expect(JSON.parse(value.line)).toEqual({
        event: "user",
        message: { role: "user", content: [{ type: "text", text: content }] },
      });
      ids.add(id);
    }
    expect(ids.size).toBe(BURST_LENGTH);
    expect(s.send("head", user(s.id(), "human A", "now")).disposition).toBe("unavailable");
    expect(
      s.send("missing", { ...user(s.id(), "wrong", "next"), origin: { kind: "peer" } }).disposition,
    ).toBe("invalid");
    expect(
      s.send("foreign", { ...user(s.id(), "foreign", "next"), origin, session: s.id() }).disposition,
    ).toBe("invalid");
    expect(s.send("later", { ...user(s.id(), "late", "later"), origin }).received?.kind).toBe("unmapped");
    expect(s.send("urgent", { ...user(s.id(), "urgent", "now"), origin }).received?.kind).toBe("unmapped");
    expect(s.effects).toHaveLength(n + BURST_WITH_RECEIPT);
  } finally {
    s.adapter.input = undefined;
    await s.client.close();
    rmSync(root, { recursive: true });
  }
});

function peerReview(
  root: string,
  c: ReturnType<typeof setup>,
): {
  frame(i: number): string;
  binding: ReturnType<typeof bindOperations>;
  gates: PromiseWithResolvers<void>[];
  lines: string[];
  readCount(): number;
} {
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
  const frame = (i: number): string => {
    let selectedPriority: "next" | undefined;
    if (i === 2) {
      selectedPriority = "next";
    } else {
      selectedPriority = undefined;
    }
    return encodeDesktop({
      ...user(c.id(), `note ${i}`, selectedPriority),
      origin: { kind: "peer", from: `local_${session}` },
    });
  };
  const received = { count: 0 };
  const lines: string[] = [];
  const binding = bindOperations(
    {
      translator: desktopOperations({ sessionId: session, uuid: () => c.id() }, (l) => lines.push(l)),
      adapter: {
        bind: (): void => undefined,
        writable: (cmd: Command) => c.adapter.writable(cmd),
        dispatch(cmd: Command): Dispatch {
          if (cmd.kind === "hostReply") {
            required(gates[0]).resolve();
            return "answered";
          }
          // Hold only the writer boundary, never return a simulated AGY receipt.
          const index = received.count;
          received.count += 1;
          const phase = c.adapter.dispatch(cmd);
          c.adapter.sending = required(gates[index]).promise.then(() => {
            c.adapter.sending = undefined;
          });
          return phase;
        },
        ended: c.adapter.ended,
        close(): void {
          c.adapter.close();
        },
      },
    },
    root,
  );

  return { frame, binding, gates, lines, readCount: (): number => received.count };
}
test("two peers during a pending host review wait for their own writes while the callback can still arrive", async () => {
  const root = temporary("peer-review-");
  const c = setup(root);
  wireLaunch(c);
  const { frame, binding, gates, lines, readCount } = peerReview(root, c);
  try {
    const base = c.effects.length;
    expect(binding.read(frame(0))).toBe("isolated");
    const second = binding.read(frame(1));
    const third = binding.read(frame(2));
    expect(readCount()).toBe(1);
    expect(binding.read(encodeDesktop({ type: "control_response", id: c.id(), result: {} }))).toBe(
      "answered",
    );
    expect(await second).toBe("isolated");
    expect(readCount()).toBe(2);
    required(gates[1]).resolve();
    expect(await third).toBe("isolated");
    expect(readCount()).toBe(EXPECTED_WRITES);
    required(gates[2]).resolve();
    expect(
      c.effects
        .slice(base)
        .map(
          ({ value }) =>
            value.channel === "stdin" &&
            typeof value.line === "string" &&
            JSON.parse(value.line).message.content[0].text,
        ),
    ).toEqual(["note 0", "note 1", "note 2"]);
    expect(lines).toHaveLength(EXPECTED_WRITES);
  } finally {
    for (const gate of gates) {
      gate.resolve();
    }
    await binding.close();
    await c.client.close();
    rmSync(root, { recursive: true });
  }
});
