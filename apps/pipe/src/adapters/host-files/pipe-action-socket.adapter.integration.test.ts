import { expect, test } from "bun:test";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { createFlockPathLease } from "@seatd/host/darwin/flock-path-lease.adapter";
import { createAbstractPathLease } from "@seatd/host/linux/abstract-path-lease.adapter";
import type { PathLease } from "@seatd/host/path-lease.port";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import { answer, message, permission, registration, request } from "../../actions-v2/_actions.ts";
import type { ActionDriver } from "../../actions-v2/action-server.port.ts";
import { connectManagedActions } from "../../actions-v2/managed-actions.service.ts";
import {
  type LaunchRequest,
  managedLaunch,
  type Supervisor,
} from "../../actions-v2/managed-launch.service.ts";
import { launchJournal } from "./pipe-action-ledger.adapter.ts";

function folderLease(): PathLease {
  return ofThisPlatform({
    darwin: createFlockPathLease,
    linux: (): PathLease => createAbstractPathLease({ prefix: "action-test-" }),
  })();
}

async function exchange(path: string, requestBody: JsonValue): Promise<JsonValue> {
  const encoded = encodeFrame(requestBody);
  if (!encoded.ok) {
    throw new Error("oversized request");
  }
  const result = Promise.withResolvers<JsonValue>();
  const decoder = new FrameDecoder();
  const connection = await Bun.connect({
    unix: path,
    socket: {
      data(_socket: Bun.Socket, bytes: Uint8Array): void {
        const [frame] = decoder.push(bytes).frames;
        if (frame?.kind === "payload") {
          result.resolve(frame.payload);
        }
      },
      close(): void {
        result.reject(new Error("no reply"));
      },
      error(_socket: Bun.Socket, error: Error): void {
        result.reject(error);
      },
    },
  });
  try {
    if (connection.write(encoded.value) !== encoded.value.length) {
      throw new Error("short write");
    }
    return await result.promise;
  } finally {
    connection.terminate();
  }
}
// No greeting. A second ordinary input before the answer is a protocol error.
const PROGRAM = `
const wanted=["input","answer_prompt","input"];
for await(const line of console){
 const action=JSON.parse(line);
 if(action.kind!==wanted.shift())process.exit(2);
 if(wanted.length===2)console.log("permission");
 if(wanted.length===1)console.log("answered");
 if(wanted.length===0){console.log(JSON.stringify(action.payload));break}
}
`;
function spawn(argv: readonly string[]): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  return Bun.spawn([...argv], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
}
function driverFor(child: ReturnType<typeof spawn>, opened: PromiseWithResolvers<void>): ActionDriver {
  const first = Promise.withResolvers<{ outcome: "entered" }>();
  const reader = child.stdout.getReader();
  let isOpen = false;
  async function read(): Promise<string> {
    const chunk = await reader.read();
    if (chunk.done) {
      throw new Error("child closed");
    }
    return new TextDecoder().decode(chunk.value).trim();
  }
  return {
    entity: (): typeof permission | undefined => {
      if (isOpen) {
        return permission;
      }
    },
    activity: () => ({ generation: 1, active: [] }),
    async actuate(action: PipeAction): ReturnType<ActionDriver["actuate"]> {
      child.stdin.write(`${JSON.stringify(action)}\n`);
      await child.stdin.flush();
      const reply = await read();
      if (reply === "permission") {
        isOpen = true;
        opened.resolve();
        return first.promise;
      }
      if (reply === "answered") {
        isOpen = false;
        first.resolve({ outcome: "entered" });
        return { outcome: "applied" };
      }
      if (reply !== JSON.stringify(message.payload)) {
        throw new Error("input changed");
      }
      return { outcome: "entered" };
    },
  };
}
const MODE_RANGE = 0o1000;
const PRIVATE = 0o600;
function connect(
  directory: string,
  child: ReturnType<typeof spawn>,
): {
  session: ReturnType<typeof connectManagedActions>;
  frames: ActionReceipt[];
  opened: Promise<void>;
  done: Promise<void>;
} {
  const opened = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const frames: ActionReceipt[] = [];
  const session = connectManagedActions(directory, {
    lease: folderLease(),
    driver: driverFor(child, opened),

    publish(receipt: ActionReceipt): void {
      frames.push(receipt);
      if (receipt.id === "two" && receipt.outcome === "entered") {
        done.resolve();
      }
    },
    fault: done.reject,
  });
  return { session, frames, opened: opened.promise, done: done.promise };
}
async function run(directory: string): Promise<{ child: ReturnType<typeof spawn>; status: string }> {
  let child: ReturnType<typeof spawn> | undefined;
  const journal = launchJournal(directory);
  const argv = [process.execPath, "-e", PROGRAM];
  const launch = await managedLaunch(
    { ...request, cwd: directory, argv },
    {
      journal,
      supervisor: {
        start(plan: LaunchRequest): ReturnType<Supervisor["start"]> {
          child = spawn(plan.argv);
          return Promise.resolve({ kind: "registered", registration });
        },
        recover: () => Promise.resolve(undefined),
      },
    },
  );
  if (child === undefined) {
    throw new Error("missing child");
  }
  return { child, status: launch.status };
}
test("managed silent child receives first input without launcher stdin and answers while ordinary work waits", async () => {
  const directory = realpathSync(mkdtempSync("/tmp/actions-"));
  try {
    const { child, status } = await run(directory);
    try {
      const { session, frames, opened, done } = connect(directory, child);
      using socket = session;
      const { server } = socket;
      const token = server.ownerToken;
      expect(status).toBe("registered");
      expect(lstatSync(socket.path).mode % MODE_RANGE).toBe(PRIVATE);
      expect(await exchange(socket.path, { token: "observer", action: message })).toEqual({
        error: "forbidden",
      });
      const first = await exchange(socket.path, { token, action: message });
      expect(first).toMatchObject({ outcome: "accepted" });
      expect(first).toEqual({ ...socket.daemon.pipeInput({ token, lookup: message }) });
      socket.ready(registration);
      await Promise.race([opened, done]);
      expect(socket.daemon.pipeInput({ token, action: { ...message, id: "two" } })).toMatchObject({
        outcome: "accepted",
      });
      expect(socket.daemon.pipeControl({ token, action: answer })).toMatchObject({ outcome: "accepted" });
      await done;
      expect(await exchange(socket.path, { token, lookup: { id: "two", sender: "desk" } })).toMatchObject({
        outcome: "entered",
      });
      expect(frames.filter((row) => row.outcome === "uncertain").map((row) => row.id)).toEqual([
        "one",
        "allow",
        "two",
      ]);
      expect(await child.exited).toBe(0);
      socket.exited(registration);
      expect(launchJournal(directory).load()?.value.status).toBe("exited");
    } finally {
      child.kill();
      await child.exited;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function reopen(directory: string): ReturnType<typeof connectManagedActions> {
  return connectManagedActions(directory, {
    lease: folderLease(),
    driver: {
      entity: () => undefined,
      activity: () => ({ generation: 2, active: [] }),
      actuate: () => Promise.resolve({ outcome: "entered" }),
    },
    publish: () => undefined,
    fault(cause: unknown): never {
      throw cause;
    },
  });
}

test("the single socket writer survives a competing open and rollover fences late lifecycle events", async () => {
  const directory = realpathSync(mkdtempSync("/tmp/managed-"));
  try {
    const journal = launchJournal(directory);
    journal.commit(0, { request, registration, status: "registered" });
    const next = { ...registration, child: 8, generation: 2, episode: "next" };
    {
      using first = reopen(directory);
      expect(() => reopen(directory)).toThrow();
      const token = first.server.ownerToken;
      expect(await exchange(first.path, { token, action: message })).toMatchObject({ outcome: "accepted" });
      first.replaced(registration, next);
      first.exited(registration);
      first.ready({ ...next, child: 7 });
      expect(journal.load()?.value.status).toBe("registered");
      expect(await exchange(first.path, { token, action: message })).toEqual({ error: "forbidden" });
    }
    using second = reopen(directory);
    const token = second.server.ownerToken;
    expect(await exchange(second.path, { token, lookup: message })).toMatchObject({ reason: "retired" });
    second.ready(next);
    expect(journal.load()?.value.status).toBe("ready");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Bind a real holder, then exit synchronously at durable admission. The
// original connection cannot get a reply and the socket name remains.
const DROP = `
import {connectManagedActions} from "./actions-v2/managed-actions.service.ts";
import {hostFolderLease} from "./composition/platform.ts";
import {message} from "./actions-v2/_actions.ts";
import {encodeFrame} from "@seatd/protocol/frame-codec";
const session=connectManagedActions(process.argv[1],{
 lease:hostFolderLease(),
 driver:{entity:()=>undefined,activity:()=>({generation:1,active:[]}),actuate:()=>process.exit(2)},
 publish(receipt){if(receipt.outcome==="accepted")process.exit(73);},
 fault(cause){throw cause}
});
const frame=encodeFrame({token:session.server.ownerToken,action:message});
const client=await Bun.connect({unix:session.path,socket:{data(){process.exit(3)}}});
if(client.write(frame.value)!==frame.value.length)process.exit(4);
`;
const LOST_REPLY = 73;
test("death after socket admission leaves one recoverable action and a reclaimable name", async () => {
  const directory = realpathSync(mkdtempSync("/tmp/reopen-"));
  try {
    launchJournal(directory).commit(0, { request, registration, status: "registered" });
    const result = Bun.spawn([process.execPath, "-e", DROP, directory], {
      cwd: `${import.meta.dir}/../..`,
      stdout: "ignore",
      stderr: "pipe",
    });
    const [exit, errors] = await Promise.all([result.exited, new Response(result.stderr).text()]);
    expect(errors).toBe("");
    expect(exit).toBe(LOST_REPLY);
    using session = reopen(directory);
    const token = session.server.ownerToken;
    const receipt = session.daemon.pipeInput({ token, lookup: message });
    expect(receipt).toMatchObject({ outcome: "accepted", seq: 1 });
    expect(await exchange(session.path, { token, action: message })).toEqual({ ...receipt });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
