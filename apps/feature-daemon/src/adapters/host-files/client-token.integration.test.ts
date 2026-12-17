import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { IdSource, TokenBytes } from "#kernel/id-source.port.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { type ClientPrincipal, parseRoleName } from "#kernel/principal.ts";
import { createClientTokenRepository } from "./client-token.adapter.ts";

/** A seat or host token is 32 random bytes, so 64 hex characters. */
const TOKEN_LENGTH = 64;
/** The sibling a write creates is named by 16 random bytes, which `knownIds` makes `cdcd...`. */
const TEMP_NAME_BYTES = 16;
const SEAT_TOKEN = "f".repeat(TOKEN_LENGTH);
const HOST_TOKEN = "a".repeat(TOKEN_LENGTH);
const GYM_TOKEN = "b".repeat(TOKEN_LENGTH);
const RUNNER_TOKEN = "c".repeat(TOKEN_LENGTH);
const KNOWN_TEMP_NAME = "cd".repeat(TEMP_NAME_BYTES);

const OWNER_ONLY_FILE_MODE = 0o600;
const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const READABLE_DIRECTORY_MODE = 0o755;
/** A folder its owner may enter and write in, but not list or open. */
const WRITE_ONLY_DIRECTORY_MODE = 0o300;
const READABLE_FILE_MODE = 0o644;
/** A mode keeps its permission bits in its low nine bits, and its file type above them. */
const PERMISSION_BITS_MODULUS = 0o1000;

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path is not absolute: ${raw}`);
  }
  return parsed.value;
}

/** A source whose tokens are known, so a test can name the sibling file a write will use. */
const knownIds: IdSource = {
  uuid: () => crypto.randomUUID(),
  token: (bytes: TokenBytes) => "cd".repeat(bytes),
};

/** A repository at `root` with known ids, whose log no test reads. */
function repositoryAt(root: string): ReturnType<typeof createClientTokenRepository> {
  return createClientTokenRepository({ root: absolute(root), ids: knownIds, logger: createMemoryLogger() });
}

const host: ClientPrincipal = { kind: "host" };

function roleOf(raw: string): ClientPrincipal {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`test role name ${raw} is not valid`);
  }
  return { kind: "role", role: parsed.value };
}

function permissionsOf(path: string): number {
  return statSync(path).mode % PERMISSION_BITS_MODULUS;
}

/** Tests in this file run concurrently, so each works in a folder of its own and removes it. */
function withTempDirectory(run: (directory: string) => void): void {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "seatd-client-token-")));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("client token repository, where each token lands", () => {
  test("writes the host's token to host.token at 0600", () => {
    withTempDirectory((directory) => {
      const root = join(directory, "root");
      const repository = repositoryAt(root);

      expect(repository.write(host, SEAT_TOKEN)).toEqual({ ok: true, value: undefined });

      const path = join(root, "host.token");
      expect(readFileSync(path, "utf8")).toBe(SEAT_TOKEN);
      expect(permissionsOf(path)).toBe(OWNER_ONLY_FILE_MODE);
    });
  });

  test("writes each role's token to a file named for the role, at 0600, beside the host's", () => {
    withTempDirectory((directory) => {
      const repository = repositoryAt(directory);

      expect(repository.write(host, HOST_TOKEN).ok).toBe(true);
      expect(repository.write(roleOf("gym"), GYM_TOKEN).ok).toBe(true);
      expect(repository.write(roleOf("eval-runner-2"), RUNNER_TOKEN).ok).toBe(true);

      expect(readdirSync(directory).sort()).toEqual(["eval-runner-2.token", "gym.token", "host.token"]);
      expect(readFileSync(join(directory, "gym.token"), "utf8")).toBe(GYM_TOKEN);
      expect(readFileSync(join(directory, "eval-runner-2.token"), "utf8")).toBe(RUNNER_TOKEN);
      expect(readFileSync(join(directory, "host.token"), "utf8")).toBe(HOST_TOKEN);
      expect(permissionsOf(join(directory, "gym.token"))).toBe(OWNER_ONLY_FILE_MODE);
      expect(permissionsOf(join(directory, "eval-runner-2.token"))).toBe(OWNER_ONLY_FILE_MODE);
    });
  });
});

describe("client token repository, the root folder and the old file", () => {
  test("creates a missing root folder, and every folder above it, with the root at 0700", () => {
    withTempDirectory((directory) => {
      const root = join(directory, "fleet", ".torad");
      const repository = repositoryAt(root);

      expect(repository.write(host, SEAT_TOKEN).ok).toBe(true);

      expect(permissionsOf(root)).toBe(OWNER_ONLY_DIRECTORY_MODE);
    });
  });

  test("tightens a root an older boot left at 0755", () => {
    withTempDirectory((directory) => {
      const root = join(directory, "root");
      mkdirSync(root, { mode: READABLE_DIRECTORY_MODE });
      chmodSync(root, READABLE_DIRECTORY_MODE);
      const repository = repositoryAt(root);

      expect(repository.write(host, SEAT_TOKEN).ok).toBe(true);

      expect(permissionsOf(root)).toBe(OWNER_ONLY_DIRECTORY_MODE);
    });
  });

  test("a root its owner may not list is tightened, the token written, and nothing said of it", () => {
    withTempDirectory((directory) => {
      const root = join(directory, "root");
      mkdirSync(root, { mode: WRITE_ONLY_DIRECTORY_MODE });
      chmodSync(root, WRITE_ONLY_DIRECTORY_MODE);
      const logger = createMemoryLogger();
      const repository = createClientTokenRepository({ root: absolute(root), ids: knownIds, logger });

      expect(repository.write(host, SEAT_TOKEN)).toEqual({ ok: true, value: undefined });

      expect(readFileSync(join(root, "host.token"), "utf8")).toBe(SEAT_TOKEN);
      expect(permissionsOf(root)).toBe(OWNER_ONLY_DIRECTORY_MODE);
      expect(logger.lines()).toEqual([]);
    });
  });
});

describe("client token repository, a rewrite", () => {
  test("a rewrite replaces the old token and returns the file to 0600", () => {
    withTempDirectory((directory) => {
      const path = join(directory, "host.token");
      writeFileSync(path, "old-token", { mode: READABLE_FILE_MODE });
      chmodSync(path, READABLE_FILE_MODE);
      const repository = repositoryAt(directory);

      expect(repository.write(host, SEAT_TOKEN).ok).toBe(true);

      expect(readFileSync(path, "utf8")).toBe(SEAT_TOKEN);
      expect(permissionsOf(path)).toBe(OWNER_ONLY_FILE_MODE);
    });
  });

  test("leaves nothing in the root but the token", () => {
    withTempDirectory((directory) => {
      const path = join(directory, "host.token");
      const repository = repositoryAt(directory);

      expect(repository.write(host, "first").ok).toBe(true);
      expect(repository.write(host, "second").ok).toBe(true);

      expect(readdirSync(directory)).toEqual(["host.token"]);
      expect(readFileSync(path, "utf8")).toBe("second");
    });
  });
});

describe("client token repository, when a step fails", () => {
  test("fails with a reason, and does not throw, when the root cannot be made", () => {
    withTempDirectory((directory) => {
      const blocker = join(directory, "plain-file");
      writeFileSync(blocker, "x");
      const path = join(blocker, "host.token");
      const repository = repositoryAt(blocker);

      const result = repository.write(host, SEAT_TOKEN);

      expect(result).toMatchObject({ ok: false, error: { step: "prepareRoot", path } });
    });
  });

  test("never truncates or removes a file it did not create", () => {
    withTempDirectory((directory) => {
      const path = join(directory, "host.token");
      const foreign = `${path}.${KNOWN_TEMP_NAME}.tmp`;
      writeFileSync(foreign, "somebody else's file");
      const repository = repositoryAt(directory);

      const result = repository.write(host, SEAT_TOKEN);

      expect(result).toMatchObject({ ok: false, error: { step: "writeTemp", path } });
      expect(readFileSync(foreign, "utf8")).toBe("somebody else's file");
      expect(readdirSync(directory)).toEqual([`host.token.${KNOWN_TEMP_NAME}.tmp`]);
    });
  });

  test("removes its own file when the rename fails", () => {
    withTempDirectory((directory) => {
      const path = join(directory, "host.token");
      mkdirSync(path);
      const repository = repositoryAt(directory);

      const result = repository.write(host, SEAT_TOKEN);

      expect(result).toMatchObject({ ok: false, error: { step: "rename", path } });
      expect(readdirSync(directory)).toEqual(["host.token"]);
    });
  });
});
