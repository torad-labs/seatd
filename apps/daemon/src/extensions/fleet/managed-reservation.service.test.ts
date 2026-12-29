import { expect, test } from "bun:test";
import { type ClientPrincipal, parseRoleName } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { Launch, Registration } from "./managed.port.ts";
import { whyTaken } from "./managed-reservation.service.ts";

/* A launch that cannot have its session or its seat is told who has it, and what to do about it. */

const HOST: ClientPrincipal = { kind: "host" };
const REVIEWER: ClientPrincipal = { kind: "role", role: unwrap(parseRoleName("reviewer")) };

function unwrap<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`refused: ${JSON.stringify(result.error)}`);
  }
  return result.value;
}
function asked(launchKey: string, session: string, seat: string): Launch {
  const template = {
    id: "cli",
    workspace: "shared",
    cwd: "/work",
    argv: ["/bin/cat"],
    adapter: "raw",
  } as const;
  return { op: "launch", launchKey, session, seat, template };
}
function held(request: Launch, owner: ClientPrincipal = HOST): Registration {
  const { launchKey, session, seat } = request;
  const receipt = {
    launchKey,
    session,
    seat,
    source: "one",
    directory: "/m",
    cwd: "/work",
    declaration: "cli",
    status: "ready",
  } as const;
  return { request, owner, seat: unwrap(parseSeatName(seat)), source: "one", receipt };
}

test("the owner of the launch that holds a session is told its key and what to do with it", () => {
  const open = [held(asked("first", "claude:1", "cli-a"))];
  expect(whyTaken(open, asked("second", "claude:1", "cli-b"), HOST)).toBe(
    "session claude:1 is held by launch first: inspect that launch, send to it, or retire it first",
  );
  // A seat that another of its launches holds is named the same way, and so is the session when both are held.
  expect(whyTaken(open, asked("second", "claude:2", "cli-a"), HOST)).toBe(
    "seat cli-a is held by launch first: inspect that launch, send to it, or retire it first",
  );
  expect(whyTaken(open, asked("second", "claude:1", "cli-a"), HOST)).toContain("session claude:1 is held by");
});

test("another owner's launch is named as that, and its key is not told", () => {
  const other = held(asked("theirs", "claude:1", "cli-a"), REVIEWER);
  const why = whyTaken([other], asked("second", "claude:1", "cli-b"), HOST);
  expect(why).toBe("session claude:1 is held by another owner's launch");
  expect(why).not.toContain("theirs");
});

test("a seat no launch holds is one that runs already or has no usable name", () => {
  expect(whyTaken([], asked("second", "claude:1", "cli-b"), HOST)).toBe(
    "seat cli-b is running already, or is no name a managed seat can take: name another seat",
  );
});
