import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  latestReleaseUrl,
  releaseFile,
} from "../../apps/cli/src/adapters/release-feed/release-feed.adapter.ts";
import { releaseFileUrl, tagOfUrl } from "../../apps/cli/src/upgrade/release-assets.policy.ts";
import { RUNNING_BUN_ENV, runToEnd, withTree } from "../_temp-tree.ts";
import worker from "./worker.ts";

/*
 * A release as it travels: publish.ts puts it in the bucket, the Worker serves it, and `seatd upgrade`'s own reader
 * downloads it. Only Cloudflare is a stand-in: R2's S3 API and its Worker binding, over one map per test.
 */

const REPOSITORY = Bun.fileURLToPath(new URL("../..", import.meta.url));
const ARCHIVE = "seatd-linux-x86_64.tar.gz";
const CHECKSUMS = "sha256sums.txt";
const S3_PATH = /^\/s3-(?<name>\w+)\/seatd-releases\/(?<key>.+)$/u;
const DIGEST_LENGTH = 64;
const REFUSED = 1;
const FOUND = 302;
const NOT_FOUND = 404;
const FORBIDDEN = 403;
const METHOD_NOT_ALLOWED = 405;

/** Each test's bucket, by the name its server's paths start with, with the keys in the order they were written. */
const buckets = new Map<string, Map<string, Uint8Array<ArrayBuffer>>>();
/** The key whose upload R2 refuses, by bucket name. */
const refusedKeys = new Map<string, string>();
let server: Bun.Server<undefined>;

function objectsOf(name: string): Map<string, Uint8Array<ArrayBuffer>> {
  const objects = buckets.get(name) ?? new Map<string, Uint8Array<ArrayBuffer>>();
  buckets.set(name, objects);
  return objects;
}

/** R2's S3 API: `/s3-<name>/seatd-releases/<key>`. */
async function s3(request: Request, options: { name: string; key: string }): Promise<Response> {
  const objects = objectsOf(options.name);
  if (request.method === "PUT") {
    if (refusedKeys.get(options.name) === options.key) {
      return new Response(null, { status: FORBIDDEN });
    }
    objects.set(options.key, await request.bytes());
    return new Response(null, { headers: { etag: '"written"' } });
  }
  const bytes = objects.get(options.key);
  if (bytes === undefined) {
    return new Response(null, { status: NOT_FOUND });
  }
  return new Response(bytes);
}

/** The Worker's binding to the same objects. */
function bindingOf(name: string): Parameters<typeof worker.fetch>[1] {
  const objects = objectsOf(name);
  const found = (key: string): { size: number; httpEtag: string; body: ReadableStream } | null => {
    const bytes = objects.get(key);
    if (bytes === undefined) {
      return null;
    }
    return { size: bytes.length, httpEtag: `"${key}"`, body: new Blob([bytes]).stream() };
  };
  return {
    releases: {
      get: (key: string) => Promise.resolve(found(key)),
      head: (key: string) => Promise.resolve(found(key)),
    },
  };
}

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request: Request) => {
      const { name = "", key = "" } = S3_PATH.exec(new URL(request.url).pathname)?.groups ?? {};
      return s3(request, { name, key });
    },
  });
});

afterAll(async () => {
  await server.stop(true);
});

/** Publishes a release of `version` whose one archive holds `content`, with `sums` in place of its own checksums. */
async function publish(
  name: string,
  release: { version: string; content: string; sums?: string },
): Promise<{ readonly exit: number; readonly stderr: string }> {
  const digest = new Bun.CryptoHasher("sha256").update(release.content).digest("hex");
  const files = { [ARCHIVE]: release.content, [CHECKSUMS]: release.sums ?? `${digest}  ${ARCHIVE}\n` };
  return await withTree(files, (tree) =>
    runToEnd(["bun", "scripts/downloads/publish.ts", release.version, tree], {
      cwd: REPOSITORY,
      env: {
        ...RUNNING_BUN_ENV,
        ...Object.fromEntries([
          ["R2_ENDPOINT", `${server.url.origin}/s3-${name}`],
          ["R2_ACCESS_KEY_ID", "test"],
          ["R2_SECRET_ACCESS_KEY", "test"],
        ]),
      },
    }),
  );
}

/** What `use` finds at the releases base of a Worker serving the bucket. */
async function atWorker<T>(name: string, use: (base: string) => Promise<T>): Promise<T> {
  const served = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request: Request) => worker.fetch(request, bindingOf(name)),
  });
  try {
    return await use(`${served.url.origin}/releases`);
  } finally {
    await served.stop(true);
  }
}

/** The latest release as `seatd upgrade` finds and downloads it. */
async function upgradeFinds(name: string): Promise<{ tag: string | undefined; content: string }> {
  return await atWorker(name, async (base) => {
    const latest = await latestReleaseUrl(base);
    if (!latest.ok) {
      throw new Error(latest.error);
    }
    const tag = tagOfUrl(latest.value);
    const url = releaseFileUrl(base, { version: tag?.slice(1) ?? "", file: ARCHIVE });
    const file = await releaseFile(url, { isSmall: false });
    if (!file.ok) {
      throw new Error(file.error);
    }
    return { tag, content: new TextDecoder().decode(file.value) };
  });
}

test("a published release is the one seatd upgrade finds, and the pointer to it is written last", async () => {
  expect(await publish("first", { version: "1.2.3", content: "build" })).toMatchObject({
    exit: 0,
    stderr: "",
  });
  expect([...objectsOf("first").keys()]).toEqual([`v1.2.3/${ARCHIVE}`, `v1.2.3/${CHECKSUMS}`, "latest"]);
  expect(await upgradeFinds("first")).toEqual({ tag: "v1.2.3", content: "build" });
});

test("latest moves to a newer release, and stays for an older one and a prerelease", async () => {
  for (const version of ["1.9.0", "1.10.0", "1.9.1", "2.0.0-rc.1"]) {
    expect(await publish("order", { version, content: version })).toMatchObject({ exit: 0 });
  }
  expect(await upgradeFinds("order")).toEqual({ tag: "v1.10.0", content: "1.10.0" });
});

test("a published version is never replaced, and publishing it again finishes a run cut short", async () => {
  refusedKeys.set("again", "latest");
  expect(await publish("again", { version: "1.2.3", content: "build" })).toMatchObject({ exit: REFUSED });
  refusedKeys.delete("again");
  expect(await publish("again", { version: "1.2.3", content: "other" })).toMatchObject({
    exit: REFUSED,
    stderr:
      "v1.2.3 was not published: Error: v1.2.3 is already published with other files; a fix is a new version\n",
  });
  expect(await publish("again", { version: "1.2.3", content: "build" })).toMatchObject({ exit: 0 });
  expect(await upgradeFinds("again")).toEqual({ tag: "v1.2.3", content: "build" });
});

test("an archive that does not match its checksum is not uploaded", async () => {
  const sums = `${"0".repeat(DIGEST_LENGTH)}  ${ARCHIVE}\n`;
  expect(await publish("wrong", { version: "1.2.3", content: "build", sums })).toMatchObject({
    exit: REFUSED,
    stderr: `v1.2.3 was not published: Error: ${ARCHIVE} does not match ${CHECKSUMS}\n`,
  });
  expect(objectsOf("wrong").size).toBe(0);
});

test("the Worker answers the paths of GitHub's releases page", async () => {
  await publish("paths", { version: "1.2.3", content: "build" });
  await atWorker("paths", async (base) => {
    const at = async (path: string, method = "GET"): Promise<[number, string | null]> => {
      const response = await fetch(`${base}${path}`, { method, redirect: "manual" });
      return [response.status, response.headers.get("location")];
    };
    expect(await at(`/latest/download/${ARCHIVE}`)).toEqual([FOUND, `${base}/download/v1.2.3/${ARCHIVE}`]);
    expect(await at("/tag/v1.2.3")).toEqual([
      FOUND,
      "https://github.com/torad-labs/seatd/releases/tag/v1.2.3",
    ]);
    expect(await at("")).toEqual([FOUND, "https://torad.ai/seatd"]);
    expect(await at(`/download/v1.2.4/${ARCHIVE}`)).toEqual([NOT_FOUND, null]);
    expect(await at("/latest", "POST")).toEqual([METHOD_NOT_ALLOWED, null]);
    const head = await fetch(`${base}/download/v1.2.3/${ARCHIVE}`, { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe(String("build".length));
  });
  await atWorker("empty", async (base) => {
    expect((await fetch(`${base}/latest`)).status).toBe(NOT_FOUND);
  });
});
