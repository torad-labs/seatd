import { expect, test } from "bun:test";
import type { ManagedRestore } from "@seatd/protocol/managed-restore.types";
import type { Result } from "#kernel/result.ts";
import { parseScopeName } from "#kernel/scope-name.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { Registration } from "./managed.port.ts";
import { ARMED, ended, waiting } from "./managed-restore.policy.ts";
import { entering } from "./managed-restore.service.ts";

const NOW = 1000;
const DEPS = { now: () => NOW, io: { bootId: () => "boot", scopes: { containment: "session" } } } as const;

function unwrap<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`refused: ${JSON.stringify(result.error)}`);
  }
  return result.value;
}
function launch(restore: ManagedRestore, source = "one"): Registration {
  const seat = unwrap(parseSeatName("brain"));
  const [launchKey, session, cwd] = ["key", "run:brain", "/work"];
  const template = { id: "brain", workspace: "shared", cwd, argv: ["/bin/cat"], adapter: "raw" } as const;
  return {
    request: { op: "launch", launchKey, session, seat, restore: true, template },
    owner: { kind: "host" },
    seat,
    source,
    receipt: {
      launchKey,
      session,
      seat,
      source,
      directory: "/m",
      cwd,
      declaration: "brain",
      status: "reserved",
      restore,
    },
  };
}

test("a launch that was ended, lost or succeeded just before its start is not started", () => {
  const scope = unwrap(parseScopeName("seatd-spawn-brain.scope"));
  const record = launch(ARMED);
  function start(held: Registration | undefined): () => Registration {
    return () => entering(DEPS, { launch: () => held }, { record, scope });
  }
  expect(start(record)()).toMatchObject({
    scope,
    run: { at: NOW, bootId: "boot", containment: "session" },
    receipt: { restore: { state: "armed", starts: 1 } },
  });
  const refusal = "managed launch ended before it was started";
  expect(start(launch(ended(ARMED, "it was retired")))).toThrow(refusal);
  expect(start(launch(waiting(ARMED, "lost")))).toThrow(refusal);
  expect(start(launch(ARMED, "two"))).toThrow(refusal);
  expect(start(undefined)).toThrow(refusal);
});
