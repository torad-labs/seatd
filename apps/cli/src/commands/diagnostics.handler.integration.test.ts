import { afterAll, expect, test } from "bun:test";
import type { Output } from "../cli/cli-environment.types.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";

/**
 * `doctor` against real files in a root folder this test makes, with no daemon listening. What it reports
 * for a path that is missing and for a path that cannot be looked at must differ, and each must say so.
 */

/** Both a failed diagnostic and a refused command exit 4. */
const REFUSED_EXIT = 4;

// Integration tests run side by side, so a root folder is removed once every test is done with its own.
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => Bun.spawn(["rm", "-rf", root]).exited));
});

async function newRoot(): Promise<string> {
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-doctor-${crypto.randomUUID()}`;
  await Bun.spawn(["mkdir", "-p", root]).exited;
  roots.push(root);
  return root;
}

interface Run {
  readonly exitCode: number;
  readonly out: string[];
  readonly err: string[];
}

async function runCommand(input: {
  readonly command: "doctor" | "list";
  readonly root: string;
  readonly isJson: boolean;
  readonly env?: Readonly<Record<string, string>>;
}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const output: Output = {
    out: (line: string): void => {
      out.push(line);
    },
    err: (line: string): void => {
      err.push(line);
    },
  };
  const argv = [input.command, "--root", input.root];
  if (input.isJson) {
    argv.push("--json");
  }
  const exitCode = await runSeatd({
    argv,
    environment: {
      env: { ...Object.fromEntries([["LANG", "C.UTF-8"]]), ...input.env },
      cwd: "/",
      isStdinTty: false,
      output,
      readStdin: async () => "",
    },
  });
  return { exitCode, out, err };
}

/** The line a check printed, found by its name right after its mark: passed, failed or skipped. */
function lineOf(run: Run, name: string): string {
  const line = run.out.find((candidate) => new RegExp(`^[✓✗○] ${name} `, "u").test(candidate));
  if (line === undefined) {
    throw new Error(`no ${name} line in ${JSON.stringify(run.out)}`);
  }
  return line;
}

test("doctor and list agree on the unreadable token cause in text and JSON when the path is a folder", async () => {
  const root = await newRoot();
  await Bun.write(`${root}/host.token/inside`, "x");

  const run = await runCommand({ command: "doctor", root, isJson: false });

  expect(run.exitCode).toBe(REFUSED_EXIT);
  const token = lineOf(run, "token");
  expect(token).toStartWith("✗");
  expect(token).toContain(`the host token at ${root}/host.token cannot be read: `);
  expect(token).toContain("EISDIR");
  expect(token).not.toContain("no host token");

  const structured = await runCommand({ command: "doctor", root, isJson: true });
  expect(structured.exitCode).toBe(REFUSED_EXIT);
  expect(structured.out).toHaveLength(1);
  const reply = JSON.parse(structured.out[0] ?? "null");
  expect(reply).toMatchObject({ ok: false, command: "doctor", error: "DOCTOR_FAILED" });
  const check = reply.result.checks.find((entry: { name: string }) => entry.name === "token");
  expect(check.status).toBe("fail");
  expect(check.detail).toContain("EISDIR");
  expect(token).toContain(check.detail);
  expect(check.detail).not.toContain("is the daemon running");

  const list = await runCommand({ command: "list", root, isJson: false });
  expect(list.exitCode).toBe(REFUSED_EXIT);
  expect(list.err).toEqual([`✗ seatd list: ${check.detail}`, "  TOKEN_UNREADABLE · exit 4"]);
  const json = await runCommand({ command: "list", root, isJson: true });
  expect(json.exitCode).toBe(list.exitCode);
  expect(json.out.map((line) => JSON.parse(line))).toEqual([
    { ok: false, command: "list", error: "TOKEN_UNREADABLE", reason: check.detail },
  ]);
});

test("a root that is a file fails the socket and the token with the system's cause, not as missing", async () => {
  const root = await newRoot();
  await Bun.write(`${root}/a-file`, "x");

  const run = await runCommand({ command: "doctor", root: `${root}/a-file`, isJson: false });

  expect(run.exitCode).toBe(REFUSED_EXIT);
  const socket = lineOf(run, "socket");
  expect(socket).toContain(`the socket at ${root}/a-file/seatd.sock cannot be checked: `);
  expect(socket).toContain("ENOTDIR");
  expect(socket).not.toContain("is the daemon running");
  const token = lineOf(run, "token");
  expect(token).toContain("ENOTDIR");
  expect(token).toContain(`${root}/a-file/host.token`);
  const list = await runCommand({ command: "list", root: `${root}/a-file`, isJson: true });
  expect(list.exitCode).toBe(REFUSED_EXIT);
  const failure = JSON.parse(list.out.join("\n"));
  expect(failure.error).toBe("TOKEN_UNREADABLE");
  expect(failure.reason).toContain("ENOTDIR");
  expect(token).toContain(failure.reason);
});

test("an invalid executable is reported before the status pattern; fixing it reveals the bad pattern", async () => {
  const root = await newRoot();
  const file = `${root}/harness-profiles.json`;
  const status = { waiting: [{ source: "(", flags: "u" }] };
  await Bun.write(file, JSON.stringify([{ provider: "goose", executable: "", status }]));
  const first = await runCommand({ command: "doctor", root, isJson: false });
  expect(first.exitCode).toBe(REFUSED_EXIT);
  expect(lineOf(first, "profiles")).toStartWith("✗");
  expect(lineOf(first, "profiles")).toContain("executable must be a non-empty string");

  await Bun.write(file, JSON.stringify([{ provider: "goose", executable: "goose", status }]));
  const next = lineOf(await runCommand({ command: "doctor", root, isJson: false }), "profiles");
  expect(next).toStartWith("✗");
  expect(next).toContain("profile 1 (goose): status.waiting[0] does not compile");
});

test("the same file can patch a built-in and a variable's declaration, but not an absent profile", async () => {
  const root = await newRoot();
  await Bun.write(
    `${root}/harness-profiles.json`,
    JSON.stringify([
      { provider: "claude", wakeText: "wake up" },
      { provider: "goose", executable: { kind: "bareName", name: "goose" } },
      { provider: "quill", wakeText: "hello" },
    ]),
  );
  const env = Object.fromEntries([
    ["SEATD_HARNESS_PROFILES", JSON.stringify([{ provider: "quill", executable: "quill" }])],
  ]);
  const withVariable = lineOf(await runCommand({ command: "doctor", root, isJson: false, env }), "profiles");
  expect(withVariable).toStartWith("✓");
  expect(withVariable).toContain("3 configured profile(s)");
  expect(withVariable).toContain("SEATD_HARNESS_PROFILES");
  const without = lineOf(await runCommand({ command: "doctor", root, isJson: false }), "profiles");
  expect(without).toStartWith("✗");
  expect(without).toContain("profile 3 (quill): has no executable and patches no profile declared before it");
});

test("doctor reports the first broken profile source: naming conflict, variable, then file", async () => {
  const root = await newRoot();
  await Bun.write(`${root}/harness-profiles.json`, "{not-json");
  const env = Object.fromEntries([
    ["SEATD_HARNESS_PROFILES", "[]"],
    ["TORAD_SEATD_HARNESS_PROFILES", JSON.stringify([{ provider: "quill", executable: "quill" }])],
  ]);
  const line = lineOf(await runCommand({ command: "doctor", root, isJson: false, env }), "profiles");
  expect(line).toStartWith("✗");
  expect(line).toContain("name one setting");
  const malformed = Object.fromEntries([["SEATD_HARNESS_PROFILES", "[{"]]);
  const variable = lineOf(
    await runCommand({ command: "doctor", root, isJson: false, env: malformed }),
    "profiles",
  );
  expect(variable).toStartWith("✗");
  expect(variable).toContain("SEATD_HARNESS_PROFILES is not JSON:");
  const file = lineOf(await runCommand({ command: "doctor", root, isJson: false }), "profiles");
  expect(file).toStartWith("✗");
  expect(file).toContain(`${root}/harness-profiles.json is not JSON:`);
});
