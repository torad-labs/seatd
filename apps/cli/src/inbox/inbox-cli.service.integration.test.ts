import { afterAll, expect, test } from "bun:test";
import { inboxAnswerLine, readInboxLine } from "@seatd/protocol/inbox";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";

const SHORT_ID_LEN = 8;
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => Bun.spawn(["rm", "-rf", root]).exited));
});

async function newInboxRoot(seat: string): Promise<{ readonly root: string; readonly socketPath: string }> {
  const suffix = crypto.randomUUID().slice(0, SHORT_ID_LEN);
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-inbox-${suffix}`;
  await Bun.spawn(["mkdir", "-p", `${root}/inbox`]).exited;
  roots.push(root);
  return { root, socketPath: `${root}/inbox/${seat}.sock` };
}

async function runCli(
  root: string,
  argv: readonly string[],
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const environment: CliEnvironment = {
    env: {},
    cwd: "/work/here",
    isStdinTty: false,
    output: {
      out: (line: string): void => {
        out.push(line);
      },
      err: (line: string): void => {
        err.push(line);
      },
    },
    readStdin: (): Promise<string> => Promise.resolve(""),
  };
  const code = await runSeatd({ argv: ["--root", root, ...argv], environment });
  return { code, out, err };
}

function respondToSendAndNow(socket: Bun.Socket<undefined>, raw: string, receivedKinds: string[]): void {
  const req = readInboxLine(raw);
  receivedKinds.push(req.kind);
  if (req.kind === "message") {
    socket.write(inboxAnswerLine({ id: req.id, receipt: "accepted", ahead: 1, from: req.from }));
    socket.write(inboxAnswerLine({ id: req.id, receipt: "held", reason: "queued-mid-turn", since: "now" }));
  } else if (req.kind === "now") {
    socket.write(inboxAnswerLine({ now: req.id, receipt: "done" }));
    socket.write(inboxAnswerLine({ id: req.id, receipt: "entering" }));
    socket.write(inboxAnswerLine({ id: req.id, receipt: "entered", seatWasIdle: false }));
  }
}

function respondToControl(socket: Bun.Socket<undefined>, raw: string): void {
  const req = readInboxLine(raw);
  if (req.kind === "pending") {
    socket.write(inboxAnswerLine({ id: "m-2", receipt: "accepted", ahead: 0, from: "cli" }));
    socket.write(inboxAnswerLine({ pending: true, receipt: "done", count: 1 }));
  } else if (req.kind === "cancel") {
    socket.write(inboxAnswerLine({ cancel: req.id, receipt: "done" }));
  } else if (req.kind === "stop") {
    socket.write(inboxAnswerLine({ stop: true, receipt: "done" }));
  }
}

test("seatd inbox send --wait --now delivers a message, promotes it with now, and waits until entered", async () => {
  const { root, socketPath } = await newInboxRoot("builder");
  const receivedKinds: string[] = [];
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const raw of new TextDecoder().decode(chunk).split("\n")) {
          if (raw.trim().length > 0) {
            respondToSendAndNow(socket, raw, receivedKinds);
          }
        }
      },
    },
  });

  try {
    const res = await runCli(root, [
      "--json",
      "inbox",
      "send",
      "builder",
      "--id",
      "msg-1",
      "--now",
      "--wait",
      "Ship it",
    ]);
    expect(res.code).toBe(0);
    expect(receivedKinds).toEqual(["message", "now"]);
    expect(JSON.parse(res.out[0] ?? "{}")).toEqual({
      ok: true,
      command: "inbox",
      action: "send",
      result: { seat: "builder", id: "msg-1", receipt: "entered", ahead: 1, holds: ["queued-mid-turn"] },
    });
  } finally {
    listener.stop(true);
  }
});

test("seatd inbox pending, cancel, stop, and --help work over the inbox socket", async () => {
  const { root, socketPath } = await newInboxRoot("builder");
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const raw of new TextDecoder().decode(chunk).split("\n")) {
          if (raw.trim().length > 0) {
            respondToControl(socket, raw);
          }
        }
      },
    },
  });

  try {
    const pendingRes = await runCli(root, ["--json", "inbox", "pending", "builder"]);
    expect(pendingRes.code).toBe(0);
    expect(JSON.parse(pendingRes.out[0] ?? "{}")).toMatchObject({
      ok: true,
      command: "inbox",
      action: "pending",
      result: { seat: "builder", count: 1 },
    });

    const cancelRes = await runCli(root, ["--json", "inbox", "cancel", "builder", "m-2"]);
    expect(cancelRes.code).toBe(0);
    expect(JSON.parse(cancelRes.out[0] ?? "{}")).toMatchObject({
      ok: true,
      action: "cancel",
      result: { seat: "builder", cancel: "m-2", receipt: "done" },
    });

    const stopRes = await runCli(root, ["--json", "inbox", "stop", "builder"]);
    expect(stopRes.code).toBe(0);

    const helpRes = await runCli(root, ["inbox", "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.out.join("\n")).toContain("usage: seatd inbox <action> [arguments]");
    expect(helpRes.out.join("\n")).toContain("<seat> [--id <key>]");
  } finally {
    listener.stop(true);
  }
});
