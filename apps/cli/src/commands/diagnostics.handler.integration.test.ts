import { afterAll, describe, expect, test } from "bun:test";
import type { Output } from "../cli/cli-environment.types.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { doctorCommand } from "./diagnostics.handler.ts";

/**
 * `doctor` against real files in a root folder this test makes, with no daemon listening. What it reports
 * for a path that is missing and for a path that cannot be looked at must differ, and each must say so.
 */

/** What `doctor` exits with when a check fails. */
const DOCTOR_FAILED_EXIT = 4;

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

async function runDoctor(input: {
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
  const exitCode = await doctorCommand({
    env: input.env ?? {},
    rootFlag: input.root,
    report: { command: "doctor", isJson: input.isJson, output, looks: PLAIN_LOOKS },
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

describe("doctor, with nothing listening", () => {
  test("a socket and a token that are not there are 'no socket' and 'no host token', and exit 4", async () => {
    const root = await newRoot();

    const run = await runDoctor({ root, isJson: false });

    expect(run.exitCode).toBe(DOCTOR_FAILED_EXIT);
    expect(lineOf(run, "socket")).toStartWith("✗");
    expect(lineOf(run, "socket")).toContain(`no socket at ${root}/seatd.sock; is the daemon running?`);
    expect(lineOf(run, "token")).toContain(`no host token at ${root}/host.token`);
    expect(lineOf(run, "hello")).toStartWith("○");
  });

  test("a token path that is a folder fails the token check with the cause, not as a missing token", async () => {
    const root = await newRoot();
    await Bun.write(`${root}/host.token/inside`, "x");

    const run = await runDoctor({ root, isJson: false });

    expect(run.exitCode).toBe(DOCTOR_FAILED_EXIT);
    const token = lineOf(run, "token");
    expect(token).toStartWith("✗");
    expect(token).toContain(`the host token at ${root}/host.token cannot be read: `);
    expect(token).toContain("EISDIR");
    expect(token).not.toContain("no host token");
  });

  test("a root that is a file fails the socket and the token with the system's cause, not as missing", async () => {
    const root = await newRoot();
    await Bun.write(`${root}/a-file`, "x");

    const run = await runDoctor({ root: `${root}/a-file`, isJson: false });

    expect(run.exitCode).toBe(DOCTOR_FAILED_EXIT);
    const socket = lineOf(run, "socket");
    expect(socket).toContain(`the socket at ${root}/a-file/seatd.sock cannot be checked: `);
    expect(socket).toContain("ENOTDIR");
    expect(socket).not.toContain("is the daemon running");
    expect(lineOf(run, "token")).toContain("ENOTDIR");
  });

  test("the causes ride along under --json in the checks, with the one DOCTOR_FAILED refusal", async () => {
    const root = await newRoot();
    await Bun.write(`${root}/host.token/inside`, "x");

    const run = await runDoctor({ root, isJson: true });

    expect(run.exitCode).toBe(DOCTOR_FAILED_EXIT);
    expect(run.out).toHaveLength(1);
    const reply = JSON.parse(run.out[0] ?? "null");
    expect(reply).toMatchObject({ ok: false, command: "doctor", error: "DOCTOR_FAILED" });
    const token = reply.result.checks.find((entry: { name: string }) => entry.name === "token");
    expect(token.status).toBe("fail");
    expect(token.detail).toContain("EISDIR");
  });
});

describe("doctor harness-profiles.json check", () => {
  test("validates harness-profiles.json in the root when present", async () => {
    const root = await newRoot();
    await Bun.write(`${root}/harness-profiles.json`, JSON.stringify([{ provider: "goose", executable: "" }]));

    const run = await runDoctor({ root, isJson: false });

    expect(run.exitCode).toBe(DOCTOR_FAILED_EXIT);
    expect(lineOf(run, "profiles")).toStartWith("✗");
    expect(lineOf(run, "profiles")).toContain("executable must be a non-empty string");
  });
});

/** The profiles line of a doctor run over `root` holding `profiles` as its file, under `env`. */
async function profilesLineFor(
  profiles: unknown,
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  const root = await newRoot();
  await Bun.write(`${root}/harness-profiles.json`, JSON.stringify(profiles));
  return lineOf(await runDoctor({ root, isJson: false, env }), "profiles");
}

describe("doctor judges the profiles as the daemon reads them", () => {
  test("a patch with no executable and an executable given as an object both pass", async () => {
    const line = await profilesLineFor([
      { provider: "claude", wakeText: "wake up" },
      { provider: "goose", executable: { kind: "bareName", name: "goose" } },
    ]);

    expect(line).toStartWith("✓");
    expect(line).toContain("2 configured profile(s)");
  });

  test("a status pattern that is no regular expression fails, naming the profile", async () => {
    const line = await profilesLineFor([
      { provider: "goose", executable: "goose", status: { waiting: [{ source: "(", flags: "u" }] } },
    ]);

    expect(line).toStartWith("✗");
    expect(line).toContain("profile 1 (goose): status.waiting[0] does not compile");
  });

  test("a file entry may patch a profile $SEATD_HARNESS_PROFILES declares, and fails without it", async () => {
    const patch = [{ provider: "quill", wakeText: "hello" }];
    const declared = JSON.stringify([{ provider: "quill", executable: "quill" }]);

    const withVariable = await profilesLineFor(
      patch,
      Object.fromEntries([["SEATD_HARNESS_PROFILES", declared]]),
    );
    const without = await profilesLineFor(patch);

    expect(withVariable).toStartWith("✓");
    expect(withVariable).toContain("SEATD_HARNESS_PROFILES");
    expect(without).toStartWith("✗");
  });

  test("the variable's two names holding different values fail as the daemon's start does", async () => {
    const env = Object.fromEntries([
      ["SEATD_HARNESS_PROFILES", "[]"],
      ["TORAD_SEATD_HARNESS_PROFILES", JSON.stringify([{ provider: "quill", executable: "quill" }])],
    ]);
    const line = await profilesLineFor([], env);

    expect(line).toStartWith("✗");
    expect(line).toContain("name one setting");
  });
});
