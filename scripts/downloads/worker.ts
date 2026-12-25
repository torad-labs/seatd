// seatd.torad.ai: the Cloudflare Worker seatd's releases are downloaded from, in front of the R2 bucket that publish.ts
// fills. Its paths are those of GitHub's releases page, which `seatd upgrade` reads from any base:
//
//   /releases/latest                      302 to the newest release's tag
//   /releases/latest/download/<file>      302 to that file of the newest release
//   /releases/download/v<version>/<file>  the file; a published version never changes, so it is cached for a year
//   /releases/tag/v<version>              302 to the release's notes on GitHub
//
// Anything else is sent to seatd's page. The Worker reads the bucket and never writes it.

import { LATEST_KEY } from "./latest-key.ts";

const NOTES = "https://github.com/torad-labs/seatd/releases/tag/";
const PAGE = "https://torad.ai/seatd";
const LATEST = "/releases/latest";
const TAG = /^\/releases\/tag\/(?<tag>v[\w.-]+)$/u;
const LATEST_FILE = /^\/releases\/latest\/download\/(?<file>[\w.-]+)$/u;
const FILE = /^\/releases\/download\/(?<key>v[\w.-]+\/[\w.-]+)$/u;
const FOUND = 302;
const NOT_FOUND = 404;
const METHOD_NOT_ALLOWED = 405;

interface StoredObject {
  readonly size: number;
  readonly httpEtag: string;
}

/** What the Worker uses of an R2 bucket. */
interface Bucket {
  get(key: string): Promise<(StoredObject & { readonly body: ReadableStream }) | null>;
  head(key: string): Promise<StoredObject | null>;
}

interface Bindings {
  readonly releases: Bucket;
}

function redirect(location: string): Response {
  return new Response(null, { status: FOUND, headers: { location, "cache-control": "no-store" } });
}

function notFound(): Response {
  return new Response("not found\n", { status: NOT_FOUND, headers: { "cache-control": "no-store" } });
}

/** Where the newest release's tag leads by `locationOf`; not found while nothing is published. */
async function toLatest(bucket: Bucket, locationOf: (tag: string) => string): Promise<Response> {
  const latest = await bucket.get(LATEST_KEY);
  if (latest === null) {
    return notFound();
  }
  return redirect(locationOf(await new Response(latest.body).text()));
}

function headersOf(object: StoredObject, key: string): Headers {
  let type = "application/gzip";
  if (key.endsWith(".txt")) {
    type = "text/plain; charset=utf-8";
  }
  return new Headers({
    "content-type": type,
    "content-length": String(object.size),
    "cache-control": "public, max-age=31536000, immutable, no-transform",
    etag: object.httpEtag,
  });
}

async function fileAnswer(request: Request, options: { bucket: Bucket; key: string }): Promise<Response> {
  const { bucket, key } = options;
  if (request.method === "HEAD") {
    const described = await bucket.head(key);
    if (described === null) {
      return notFound();
    }
    return new Response(null, { headers: headersOf(described, key) });
  }
  const found = await bucket.get(key);
  if (found === null) {
    return notFound();
  }
  return new Response(found.body, { headers: headersOf(found, key) });
}

async function answer(request: Request, { releases }: Bindings): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("method not allowed\n", {
      status: METHOD_NOT_ALLOWED,
      headers: { allow: "GET, HEAD" },
    });
  }
  const { origin, pathname } = new URL(request.url);
  if (pathname === LATEST) {
    return await toLatest(releases, (newest) => `${origin}/releases/tag/${newest}`);
  }
  const latestFile = LATEST_FILE.exec(pathname)?.groups?.file;
  if (latestFile !== undefined) {
    return await toLatest(releases, (newest) => `${origin}/releases/download/${newest}/${latestFile}`);
  }
  const key = FILE.exec(pathname)?.groups?.key;
  if (key !== undefined) {
    return await fileAnswer(request, { bucket: releases, key });
  }
  const tag = TAG.exec(pathname)?.groups?.tag;
  if (tag !== undefined) {
    return redirect(`${NOTES}${tag}`);
  }
  return redirect(PAGE);
}

// Cloudflare starts a Worker by its module's default export, and refuses one that exports plain values beside it.
export default { fetch: answer };
