import { expect, test } from "bun:test";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { type Cleanups, isolated, newRoot, TOKEN } from "./_attach-run-fixtures.ts";
import { program, run, SEARCH } from "./_fleet-review.ts";

const NOTE = "a\nfile";
const SHORT_ID_LENGTH = 12;
const digestLength = 64;
const DIGEST = /^[0-9a-f]{64}$/u;
interface Fixture {
  readonly root: string;
  readonly repo: string;
  readonly commit: string;
}

function git(repo: string, words: readonly string[]): string {
  const child = Bun.spawnSync(
    ["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...words],
    {
      cwd: repo,
      env: Object.fromEntries([
        ["PATH", SEARCH],
        ["GIT_CONFIG_NOSYSTEM", "1"],
        ["GIT_CONFIG_GLOBAL", "/dev/null"],
      ]),
    },
  );
  if (child.exitCode !== 0) {
    throw new Error(child.stderr.toString());
  }
  return child.stdout.toString().trim();
}

async function fixture(cleanups: Cleanups): Promise<Fixture> {
  const root = await newRoot(cleanups);
  const repo = `${root}/repo`;
  await Bun.write(`${repo}/${NOTE}`, "original");
  git(repo, ["init", "--quiet"]);
  git(repo, ["add", "--", NOTE]);
  git(repo, ["commit", "-qm", "initial"]);
  return { root, repo, commit: git(repo, ["rev-parse", "HEAD"]) };
}

test(
  "inspection reports exact paths and dirt without executing Git's configured monitor or verifying",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    const monitor = await program(world.root, "touch ../ran");
    git(world.repo, ["config", "core.fsmonitor", `'${monitor}'`]);
    await Bun.write(`${world.repo}/untracked`, "");
    const result = await run(world);
    expect(result.code).toBe(EXIT_CODE.ok);
    expect(result.verified).toBeUndefined();
    expect(result.out.map((line) => JSON.parse(line))).toMatchObject([
      {
        ok: true,
        command: "fleet",
        result: { commit: world.commit, files: [NOTE], head: world.commit, isClean: false },
      },
    ]);
    const artifact = world.commit.slice(0, SHORT_ID_LENGTH).toUpperCase();
    const display = await run(world, { isJson: false, artifact });
    expect(display.out.join(" ")).toContain(world.commit);
    expect(display.out.join(" ")).toContain("dirty");
    expect(display.out).toContain(`  ${JSON.stringify(NOTE)}`);
    expect(await Bun.file(`${world.root}/ran`).exists()).toBe(false);
  }),
);

test(
  "a repository clean filter cannot run as part of an inspection",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    git(world.repo, ["config", "filter.review.clean", "touch ../ran; cat"]);
    await Bun.write(`${world.repo}/.gitattributes`, "* filter=review\n");
    await Bun.write(`${world.repo}/${NOTE}`, "modified");
    const result = await run(world);
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(result.out.join(" ")).toContain("clean filters");
    expect(await Bun.file(`${world.root}/ran`).exists()).toBe(false);
  }),
);

test(
  "the manager's check runs without authority and saves evidence after the inspection socket expires",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    const check = await program(
      world.root,
      [
        'test "$#" -eq 0',
        "test -d .git",
        "if env | grep -qE '^(SEATD_|TORAD_|GIT_DIR=)'; then exit 1; fi",
        "echo private-output",
        "echo private-error >&2",
      ].join("\n"),
    );
    const result = await run(world, { check });
    expect(result.code).toBe(EXIT_CODE.ok);
    const { digest } = JSON.parse(result.out.join("")).result.check;
    expect(result.evidence?.program).toMatch(DIGEST);
    expect(JSON.stringify(result.evidence)).not.toContain(world.root);
    expect(digest).toMatch(DIGEST);
    expect(result.verified).toBe(`git:${world.commit} exit:0 sha256:${digest}`);
    expect(result.out.map((line) => JSON.parse(line))).toMatchObject([
      {
        ok: true,
        result: {
          isClean: true,
          check: { program: check, exitCode: 0 },
          task: { state: "verified", verifier: result.verified, check: { commit: world.commit, digest } },
        },
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("private-");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  }),
);

test(
  "noncommits, revision expressions, mismatched HEAD and a dirty tree never launch the program",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    const check = await program(world.root, "touch ../ran");
    const tree = git(world.repo, ["rev-parse", "HEAD^{tree}"]);
    git(world.repo, ["commit", "--allow-empty", "-qm", "later"]);
    const head = git(world.repo, ["rev-parse", "HEAD"]);
    const mismatch = await run(world, { check });
    expect(mismatch.code).toBe(EXIT_CODE.refused);
    expect(mismatch.verified).toBeUndefined();
    for (const artifact of [tree, "HEAD", "--help"]) {
      const result = await run(world, { artifact });
      expect(result.code).toBe(EXIT_CODE.refused);
      expect(result.verified).toBeUndefined();
    }
    await Bun.write(`${world.repo}/${NOTE}`, "different contents");
    const dirty = await run(world, { artifact: head, check });
    expect(dirty.code).toBe(EXIT_CODE.refused);
    expect(dirty.verified).toBeUndefined();
    expect(await Bun.file(`${world.root}/ran`).exists()).toBe(false);
  }),
);

test(
  "a failed program or a successful program that leaves changes cannot verify the task",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    const failed = await run(world, { check: await program(world.root, "exit 1") });
    expect(failed.code).toBe(EXIT_CODE.refused);
    expect(failed.verified).toBeUndefined();
    const changed = await run(world, { check: await program(world.root, "touch leftover") });
    expect(changed.code).toBe(EXIT_CODE.refused);
    expect(changed.verified).toBeUndefined();
    expect(await Bun.file(`${world.repo}/leftover`).exists()).toBe(true);
  }),
);

test(
  "a clean but moved HEAD is reported without verification or undoing the change",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    const check = await program(
      world.root,
      "git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm moved --allow-empty",
    );
    const result = await run(world, { check });
    const head = git(world.repo, ["rev-parse", "HEAD"]);
    expect(head).not.toBe(world.commit);
    expect(result.out.map((line) => JSON.parse(line))).toMatchObject([
      { ok: false, result: { head, isClean: true } },
    ]);
    expect(result.verified).toBeUndefined();
  }),
);

test(
  "a stale verification refusal wins over a successful local check",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    const result = await run(world, { check: "true", reply: "refused" });
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(result.out.map((line) => JSON.parse(line))).toMatchObject([
      { ok: false, error: "BACKEND_DENIED", result: { check: { exitCode: 0 } } },
    ]);
    expect(result.verified).toBeUndefined();
  }),
);

test(
  "a manual label that looks like check evidence cannot suppress an independent check",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    const check = await program(world.root, "touch ../ran");
    const verifier = `git:${world.commit} exit:0 sha256:${"f".repeat(digestLength)}`;
    const result = await run(world, { check, verifier });
    expect(result.code).toBe(EXIT_CODE.ok);
    expect(await Bun.file(`${world.root}/ran`).exists()).toBe(true);
    const review = JSON.parse(result.out.join("")).result;
    expect(review.task).toMatchObject({
      state: "verified",
      verifier,
      check: { commit: world.commit, digest: review.check.digest },
    });
    expect(result.verified).not.toBe(verifier);
  }),
);

test(
  "a successful check needs the same structured evidence in its acknowledgement",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    expect((await run(world, { check: "true", reply: "attested" })).code).toBe(EXIT_CODE.ok);
    for (const reply of ["manual", "mismatched", "unbound", "wrong-program"] as const) {
      const result = await run(world, { check: "true", reply });
      expect(result.code).toBe(EXIT_CODE.refused);
    }
  }),
);

test(
  "a lost verification reply returns saved evidence without executing the check again",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    const body = "mkdir ../ran";
    const original = await program(world.root, body);
    const check = `${world.root}/check`;
    expect(await Bun.spawn(["ln", "-s", original, check]).exited).toBe(0);
    const verifier = "original manual attestation";
    const first = await run(world, { check, verifier });
    expect(first.code).toBe(EXIT_CODE.ok);
    const { evidence } = first;
    if (evidence === undefined) {
      throw new Error("missing check evidence");
    }
    const result = await run(world, { check: "./check", verifier, evidence });
    expect(result.code).toBe(EXIT_CODE.ok);
    expect(JSON.parse(result.out.join("")).result.task).toMatchObject({ verifier, check: evidence });
    expect(result.verified).toBeUndefined();
    const alternate = await program(`${world.root}/alternate`, body);
    expect(await Bun.spawn(["ln", "-sf", alternate, check]).exited).toBe(0);
    const redirected = await run(world, { check, verifier, evidence });
    expect(redirected.out.join("")).toContain("different program");
    expect(await Bun.spawn(["ln", "-sf", original, check]).exited).toBe(0);
    await program(world.root, "exit 1");
    const replaced = await run(world, { check, verifier, evidence });
    expect(replaced.code).toBe(EXIT_CODE.refused);
    expect(replaced.out.join("")).toContain("different program");
  }),
);

test(
  "a checked abbreviation resolving to a different full commit cannot certify this checkout",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    const artifact = world.commit.slice(0, SHORT_ID_LENGTH);
    const evidence = { commit: artifact.padEnd(world.commit.length, "0"), digest: "f".repeat(digestLength) };
    const check = await program(world.root, "touch ../ran");
    const result = await run(world, { artifact, check, verifier: "manual", evidence });
    expect(result.code).toBe(EXIT_CODE.refused);
    expect(await Bun.file(`${world.root}/ran`).exists()).toBe(false);
  }),
);

test(
  "a new check cannot inherit an earlier program's success or unknown legacy evidence",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    const { evidence, verified: verifier } = await run(world, { check: "true" });
    if (evidence === undefined || verifier === undefined) {
      throw new Error("missing check evidence");
    }
    const other = await run(world, { check: "false", verifier, evidence });
    expect(other.code).toBe(EXIT_CODE.refused);
    expect(other.out.join("")).toContain("different program");
    const legacy = { commit: evidence.commit, digest: evidence.digest };
    const unknown = await run(world, { check: "true", verifier, evidence: legacy });
    expect(unknown.code).toBe(EXIT_CODE.refused);
    expect(unknown.out.join("")).toContain("unknown program");
    expect((await run(world, { verifier, evidence: legacy })).code).toBe(EXIT_CODE.ok);
  }),
);

test(
  "relative checks select the manager's program, not the worker's, and follow physical parent paths",
  isolated(async (cleanups) => {
    const world = await fixture(cleanups);
    await program(world.root, "test -d .git");
    await program(world.repo, "exit 1");
    git(world.repo, ["add", "--", "check; literal"]);
    git(world.repo, ["commit", "-qm", "worker program"]);
    const commit = git(world.repo, ["rev-parse", "HEAD"]);
    const link = `${world.root}/point`;
    expect(await Bun.spawn(["ln", "-s", `${world.repo}/.git`, link]).exited).toBe(0);
    for (const check of ["./check; literal", "point/../../check; literal"]) {
      const result = await run({ ...world, commit }, { repo: "point/..", check });
      expect(result.evidence?.commit).toBe(commit);
    }
  }),
);
