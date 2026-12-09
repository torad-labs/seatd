import { err, ok, type Result } from "@seatd/protocol/protocol-result";

/*
 * The published releases, read over HTTP(S): which version is the latest, and a release's files. Anything the server
 * answers other than what was asked for is a reason, never an exception, so `seatd upgrade` refuses with it and
 * replaces nothing. Nothing here carries a credential: releases are public downloads.
 */

/** How long a small answer (the latest version, the checksums) may take. */
const SMALL_ANSWER_TIMEOUT_MS = 30_000;
/**
 * How long the archive may take in all: room for a slow link, and an end for one that stalls, so a
 * run never holds the folder's lock forever. A download cut off by it replaces nothing.
 */
const ARCHIVE_TIMEOUT_MS = 900_000;
const FIRST_REDIRECT = 300;
const LAST_REDIRECT = 399;

function causeOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** The response to `url`, or why none came. */
async function answerOf(url: string, init: RequestInit): Promise<Result<Response, string>> {
  try {
    return ok(await fetch(url, init));
  } catch (error: unknown) {
    return err(`${url} did not answer: ${causeOf(error)}`);
  }
}

/** Where `<base>/latest` redirects, which names the latest release's tag; or why it did not redirect. */
async function latestReleaseUrl(base: string): Promise<Result<string, string>> {
  const url = `${base}/latest`;
  const answer = await answerOf(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(SMALL_ANSWER_TIMEOUT_MS),
  });
  if (!answer.ok) {
    return answer;
  }
  const response = answer.value;
  await response.body?.cancel();
  const location = response.headers.get("location");
  if (response.status < FIRST_REDIRECT || response.status > LAST_REDIRECT || location === null) {
    return err(`${url} answered ${response.status} rather than a redirect to the latest release`);
  }
  return ok(new URL(location, url).href);
}

/** A whole file's bytes, or why they did not come. A small file is given half a minute; the archive a quarter hour. */
async function releaseFile(
  url: string,
  options: { readonly isSmall: boolean },
): Promise<Result<Uint8Array, string>> {
  let timeout = ARCHIVE_TIMEOUT_MS;
  if (options.isSmall) {
    timeout = SMALL_ANSWER_TIMEOUT_MS;
  }
  const answer = await answerOf(url, { signal: AbortSignal.timeout(timeout) });
  if (!answer.ok) {
    return answer;
  }
  const response = answer.value;
  if (!response.ok) {
    await response.body?.cancel();
    return err(`${url} answered ${response.status}`);
  }
  try {
    return ok(await response.bytes());
  } catch (error: unknown) {
    return err(`${url} stopped before its end: ${causeOf(error)}`);
  }
}

export { latestReleaseUrl, releaseFile };
