import { describe, expect, test } from "bun:test";
import { confinementContract } from "./confinement.contract.ts";
import { createMemoryConfinement, type MemoryConfinementRun } from "./confinement.memory.ts";
import {
  collectDeniedPaths,
  isPathWithin,
  normalizeAbsolutePath,
  validateConfinementSpec,
} from "./confinement.port.ts";

const MISSING_BROKER_CODE = 2;
const BAD_REPLY_CODE = 3;
const NO_EOF_CODE = 4;
const INVALID_SPEC_RE = /confinement_invalid_spec/u;

confinementContract({
  name: "memory",
  createUnavailable: () =>
    createMemoryConfinement({
      availability: { available: false, reason: "backend disabled in test" },
    }),
  createAvailable: () => ({
    backend: createMemoryConfinement(),
    workspace: "/tmp/memory-workspace",
    deniedPath: "/tmp/memory-denied",
    argv: ["/bin/true"],
    cleanup(): void {
      // No host files created in memory mode.
    },
  }),
});

describe("confinement pure helpers", () => {
  test("collectDeniedPaths includes default credential directories under homeDir", () => {
    const denied = collectDeniedPaths({
      deniedPaths: ["/var/seatd-root/"],
      homeDir: "/home/alice/",
    });
    expect(denied).toContain("/var/seatd-root");
    expect(denied).toContain("/home/alice/.claude");
    expect(denied).toContain("/home/alice/.splice");
    expect(denied).toContain("/home/alice/.ssh");
    expect(denied).toContain("/home/alice/.config");
    expect(denied).toContain("/home/alice/.gnupg");
    expect(denied).toContain("/home/alice/.aws");
    expect(denied).toContain("/home/alice/Library/Keychains");
  });

  test("isPathWithin enforces segment boundaries and resolves .. traversal", () => {
    expect(isPathWithin("/tmp/root/host.token", "/tmp/root")).toBe(true);
    expect(isPathWithin("/tmp/root", "/tmp/root")).toBe(true);
    expect(isPathWithin("/tmp/root-sibling/file", "/tmp/root")).toBe(false);
    expect(normalizeAbsolutePath("/tmp/ws/../root/host.token")).toBe("/tmp/root/host.token");
    expect(isPathWithin("/tmp/ws/../root/host.token", "/tmp/root")).toBe(true);
    expect(() =>
      validateConfinementSpec({
        argv: ["/bin/true"],
        workspace: "/tmp/ws",
        scratchDir: "/tmp/ws/../denied",
        deniedPaths: ["/tmp/denied"],
      }),
    ).toThrow(INVALID_SPEC_RE);
  });
});

describe("memory broker channel", () => {
  test("memory broker channel exchanges frames and unblocks pending reads on close", async () => {
    const backend = createMemoryConfinement({
      async run({ broker }: MemoryConfinementRun): Promise<number> {
        let code: number = MISSING_BROKER_CODE;
        if (broker) {
          await broker.write("hello-host\n");
          const reply = await broker.read();
          if (reply === null || new TextDecoder().decode(reply) !== "hello-child\n") {
            code = BAD_REPLY_CODE;
          } else {
            const eof = await broker.read();
            code = NO_EOF_CODE;
            if (eof === null) {
              code = 0;
            }
          }
        }
        return code;
      },
    });
    const proc = await backend.spawn({
      argv: ["/bin/test-child"],
      workspace: "/tmp/ws",
      deniedPaths: ["/tmp/root"],
      shouldAttachBroker: true,
    });
    expect(proc.broker).toBeDefined();
    const first = await proc.broker?.read();
    expect(first).not.toBeNull();
    expect(new TextDecoder().decode(first ?? new Uint8Array())).toBe("hello-host\n");
    await proc.broker?.write("hello-child\n");
    proc.broker?.close();
    expect(proc.broker?.isClosed).toBe(true);
    expect(await proc.exited).toBe(0);
  });
});
