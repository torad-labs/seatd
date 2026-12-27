import { cap, on, program } from "@seatd/program";
import { compileProgram, type ReactionPlan } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";

// Interactive terminals remain available across daemon restarts. This horizon
// keeps absolute deadlines within safe-integer milliseconds, even for services.
const TERMINAL_WINDOW_MS = Math.floor(Number.MAX_SAFE_INTEGER / 2);

export function commandProgram(payload: JsonObject): ReactionPlan {
  const { argv, cwd } = payload;
  if (
    !Array.isArray(argv) || !argv[0] || !argv.every((word): word is string => typeof word === "string" && !word.includes("\0")) ||
    typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0") ||
    payload.plan !== undefined || payload.objective !== undefined || payload.subject !== undefined
  ) {
    throw new Error("Supply either a program or a command with literal argv and an absolute cwd");
  }
  const terminal = cap.program("terminal", {
    cmd: argv,
    cwd,
    io: "pty",
    workspace: "shared",
    mode: "partitioned",
    actions: { waitExit: { input: {}, outcomes: { Exited: {}, Failed: {} } } },
  });
  return compileProgram(program({
    name: "command",
    caps: [terminal],
    timeoutMs: TERMINAL_WINDOW_MS,
    limit: 1,
    rules: [
      on({ id: "awaitExit", when: "program.started", requests: ["terminal.waitExit"] },
        ({ request }) => request("terminal.waitExit", {}, { cap: "terminal" })),
      on({ id: "completed", when: "Exited", stops: ["success"] }, ({ stop }) => stop("success")),
      on({ id: "failed", when: "Failed", stops: ["failure"] }, ({ stop }) => stop("failure")),
    ],
  }));
}
