import { describe, expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { startDaemon } from "../commands/_inspect-daemon.ts";
import { listCommand } from "../commands/list.handler.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { statusBlock } from "../views/status-view.policy.ts";
import type { Output } from "./cli-environment.types.ts";
import type { CommandContext } from "./command-context.types.ts";
import { parseCommandLine } from "./command-line.policy.ts";
import { statusWire } from "./wire-json.policy.ts";

const TOKEN_HEX_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_HEX_LENGTH);

const BASE_STATUS: StatusResult = {
  seat: "worker-a",
  process: { pid: 7, hasExited: false, exitCode: undefined, signal: undefined },
  processSource: "process",
  screen: undefined,
  screenSource: "none",
  episode: undefined,
  episodeSource: "none",
  declaration: undefined,
  declarationSource: "none",
  lastAssistant: { text: "No status available for worker-a.", source: "none" },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function seatsFromJson(line: string): readonly Record<string, unknown>[] {
  const parsed: unknown = JSON.parse(line);
  if (!(isRecord(parsed) && isRecord(parsed.result))) {
    throw new Error(`expected JSON result object: ${line}`);
  }
  const { seats } = parsed.result;
  if (!Array.isArray(seats)) {
    throw new Error(`expected seats array: ${line}`);
  }
  return seats.filter(isJsonObjectValue);
}

describe("spawn and list classification CLI flags", () => {
  test("parses spawn classification flags and keeps bare stdin mode intact", () => {
    expect(parseCommandLine({ argv: ["spawn"], cwd: "/" })).toMatchObject({
      kind: "run",
      command: { name: "spawn" },
    });
    expect(
      parseCommandLine({
        argv: ["spawn", "--kind", "worker", "--ephemeral", "--tag", "run=r-1", "--tag", "run=r-2"],
        cwd: "/",
      }),
    ).toMatchObject({
      kind: "run",
      command: {
        name: "spawn",
        classification: { kind: "worker", isEphemeral: true, tags: { run: "r-2" } },
      },
    });
    expect(parseCommandLine({ argv: ["spawn", "--kind", "batch"], cwd: "/" }).kind).toBe("usage");
    expect(parseCommandLine({ argv: ["spawn", "--tag", "missing-equals"], cwd: "/" }).kind).toBe("usage");
  });

  test("parses list --kind and --exclude-ephemeral and refuses unknown kinds", () => {
    expect(
      parseCommandLine({ argv: ["list", "--kind", "interactive", "--exclude-ephemeral"], cwd: "/" }),
    ).toMatchObject({
      kind: "run",
      command: { name: "list", kind: "interactive", shouldExcludeEphemeral: true },
    });
    expect(parseCommandLine({ argv: ["list", "--kind", "batch"], cwd: "/" }).kind).toBe("usage");
  });
});

describe("statusWire and statusBlock classification display", () => {
  test("omits classification from statusWire when talking to an older daemon and preserves it when present", () => {
    const older = statusWire(BASE_STATUS);
    expect(older).not.toHaveProperty("kind");
    expect(older).not.toHaveProperty("ephemeral");
    expect(older).not.toHaveProperty("tags");

    const classified = statusWire({
      ...BASE_STATUS,
      kind: "worker",
      isEphemeral: true,
      tags: { run: "r-1" },
    });
    expect(classified).toMatchObject({ kind: "worker", ephemeral: true, tags: { run: "r-1" } });

    const rendered = statusBlock(
      { ...BASE_STATUS, kind: "worker", isEphemeral: true, tags: { run: "r-1" } },
      PLAIN_LOOKS.out,
    )
      .map((line) =>
        line
          .map((piece) => {
            if (typeof piece === "string") {
              return piece;
            }
            return piece.text;
          })
          .join(""),
      )
      .join("\n");
    expect(rendered).toContain("worker");
    expect(rendered).toContain("ephemeral");
    expect(rendered).toContain("run=r-1");
  });
});

describe("listCommand filtering", () => {
  test("filters raw JSON rows while preserving newer daemon fields and defaulting older rows to interactive", async () => {
    const daemon = startDaemon(
      () => ({
        ok: true,
        result: {
          seats: [
            { seat: "legacy-human", pid: 1, exited: false, futureField: "kept" },
            { seat: "worker-keep", pid: 2, exited: false, kind: "worker", ephemeral: false, tags: {} },
            { seat: "worker-temp", pid: 3, exited: false, kind: "worker", ephemeral: true, tags: { a: "1" } },
          ],
        },
      }),
      { verb: "list" },
    );
    try {
      const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: TOKEN });
      if (!opened.ok) {
        throw new Error(opened.error.reason);
      }
      const client = opened.value;
      try {
        const runFilter = async (
          kind: "interactive" | "worker" | undefined,
          shouldExcludeEphemeral: boolean,
        ): Promise<readonly Record<string, unknown>[]> => {
          const out: string[] = [];
          const output: Output = {
            out: (line: string): void => {
              out.push(line);
            },
            err: (line: string): never => {
              throw new Error(line);
            },
          };
          const context: CommandContext = {
            client,
            report: { command: "list", isJson: true, output, looks: PLAIN_LOOKS },
            environment: { env: {}, cwd: "/", isStdinTty: false, output, readStdin: async () => "" },
          };
          const code = await listCommand({ name: "list", levels: [], kind, shouldExcludeEphemeral }, context);
          expect(code).toBe(0);
          return seatsFromJson(out[0] ?? "{}");
        };

        expect(await runFilter("interactive", false)).toEqual([
          { seat: "legacy-human", pid: 1, exited: false, futureField: "kept" },
        ]);
        expect(await runFilter(undefined, true)).toEqual([
          { seat: "legacy-human", pid: 1, exited: false, futureField: "kept" },
          { seat: "worker-keep", pid: 2, exited: false, kind: "worker", ephemeral: false, tags: {} },
        ]);
        expect(await runFilter("worker", true)).toEqual([
          { seat: "worker-keep", pid: 2, exited: false, kind: "worker", ephemeral: false, tags: {} },
        ]);
      } finally {
        client.close();
      }
    } finally {
      daemon.stop();
    }
  });
});
