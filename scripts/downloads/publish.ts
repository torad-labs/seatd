// Puts a built release in the bucket seatd.torad.ai serves (worker.ts):
//   R2_ENDPOINT=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… bun scripts/downloads/publish.ts <version> <folder>
// <folder> holds the release's archives and the sha256sums.txt that names them. The archives go up first, then the
// checksums, then `latest`, so nobody is sent to half a release. A version whose checksums are up is published: the
// same release again uploads nothing and only finishes the last step, and a different one is refused, as a version
// names one build (CONTRIBUTING.md, "Versions and releases").
import { LATEST_KEY } from "./latest-key.ts";

const ARGUMENT_OFFSET = 2;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 64;
const BUCKET = "seatd-releases";
const CHECKSUMS = "sha256sums.txt";
const LINE = /^(?<digest>[0-9a-f]{64}) [ *](?<name>[\w.-]+)$/u;

interface Release {
  readonly version: string;
  readonly folder: string;
}

/** The archives `sums` names, each read from `folder` and matching its checksum. */
async function archivesOf(sums: string, folder: string): Promise<{ name: string; bytes: Uint8Array }[]> {
  return await Promise.all(
    sums
      .trimEnd()
      .split("\n")
      .map(async (line) => {
        const { digest, name } = LINE.exec(line)?.groups ?? {};
        if (digest === undefined || name === undefined) {
          throw new Error(`${CHECKSUMS} has a line that names no file: ${line}`);
        }
        const bytes = await Bun.file(`${folder}/${name}`).bytes();
        if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== digest) {
          throw new Error(`${name} does not match ${CHECKSUMS}`);
        }
        return { name, bytes };
      }),
  );
}

async function textOf(bucket: Bun.S3Client, key: string): Promise<string | undefined> {
  if (await bucket.exists(key)) {
    return await bucket.file(key).text();
  }
  return undefined;
}

async function publish({ version, folder }: Release): Promise<void> {
  const tag = `v${version}`;
  const sums = await Bun.file(`${folder}/${CHECKSUMS}`).text();
  const archives = await archivesOf(sums, folder);
  const bucket = new Bun.S3Client({
    endpoint: Bun.env.R2_ENDPOINT ?? "",
    accessKeyId: Bun.env.R2_ACCESS_KEY_ID ?? "",
    secretAccessKey: Bun.env.R2_SECRET_ACCESS_KEY ?? "",
    bucket: BUCKET,
    region: "auto",
  });
  const published = await textOf(bucket, `${tag}/${CHECKSUMS}`);
  if (published === undefined) {
    await Promise.all(archives.map(({ name, bytes }) => bucket.write(`${tag}/${name}`, bytes)));
    await bucket.write(`${tag}/${CHECKSUMS}`, sums);
  } else if (published !== sums) {
    throw new Error(`${tag} is already published with other files; a fix is a new version`);
  }
  const latest = await textOf(bucket, LATEST_KEY);
  const isNewest = latest === undefined || Bun.semver.order(version, latest.slice(1)) > 0;
  if (isNewest && !version.includes("-")) {
    await bucket.write(LATEST_KEY, tag);
  }
}

const [toPublish, from] = Bun.argv.slice(ARGUMENT_OFFSET);
if (toPublish === undefined || from === undefined) {
  console.error("usage: bun scripts/downloads/publish.ts <version> <folder>");
  process.exit(EXIT_USAGE);
}
try {
  await publish({ version: toPublish, folder: from });
  console.log(`https://seatd.torad.ai/releases/download/v${toPublish}/ is published`);
} catch (error: unknown) {
  console.error(`v${toPublish} was not published: ${String(error)}`);
  process.exit(EXIT_REFUSED);
}
