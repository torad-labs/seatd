import { ProgramClientError } from "@seatd/client/program-exchange";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { consoleRead } from "./adapters/sqlite/console.sqlite.ts";
import { consoleReader } from "./adapters/sqlite/console-reader.sqlite.ts";
import { consoleAccess, consoleAction, perform } from "./control/console-access.adapter.ts";

const BAD_REQUEST = 400;
const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const CONFLICT = 409;
const UNSUPPORTED_MEDIA_TYPE = 415;
const SERVICE_UNAVAILABLE = 503;
const HOST = "127.0.0.1";
const MAX_BODY = 65_536;
const SECRET_BYTES = 32;
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};
const assets = new Map([
  ["/", "console.html"],
  ["/console.html", "console.html"],
  ["/console.js", "console.js"],
  ["/console-view.js", "console-view.js"],
  ["/console.css", "console.css"],
]);

function failure(status: number, error: string): Response {
  return Response.json({ error }, { headers, status });
}

async function post(request: Request, args: readonly string[]): Promise<Response> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return failure(UNSUPPORTED_MEDIA_TYPE, "Send application/json.");
  }
  let body: JsonValue;
  try {
    body = await request.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return failure(BAD_REQUEST, "Invalid JSON.");
  }
  const action = consoleAction(body);
  if (!action) {
    return failure(BAD_REQUEST, "Invalid program action.");
  }
  const access = await consoleAccess(args);
  try {
    return Response.json(await perform(access, action), { headers });
  } catch (error) {
    if (!(error instanceof ProgramClientError) || error.code !== "refused") {
      throw error;
    }
    return failure(CONFLICT, "The program declined this action for the current run or role.");
  }
}

async function route(
  request: Request,
  host: string,
  bearer: string,
  args: readonly string[],
): Promise<Response> {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  const expected = `http://${host}`;
  if (
    request.headers.get("host") !== host ||
    ((request.method === "POST" || origin !== null) && origin !== expected)
  ) {
    return failure(FORBIDDEN, "Invalid host or origin.");
  }
  const asset = assets.get(url.pathname);
  if (request.method === "GET" && asset !== undefined) {
    return new Response(Bun.file(`${import.meta.dir}/${asset}`), { headers });
  }
  if (request.headers.get("authorization") !== `Bearer ${bearer}`) {
    return failure(UNAUTHORIZED, "Open the private URL printed by the console.");
  }
  if (request.method === "GET" && url.pathname === "/api") {
    const { root } = await consoleAccess(args);
    using db = consoleReader(root);
    return Response.json(consoleRead(db, url.searchParams), { headers });
  }
  if (request.method === "POST" && url.pathname === "/action") {
    return post(request, args);
  }
  return failure(NOT_FOUND, "Unknown console route.");
}

interface ConsoleSession extends AsyncDisposable {
  readonly url: URL;
}

async function startConsole(args: readonly string[]): Promise<ConsoleSession> {
  const access = await consoleAccess(args);
  // Exercise the host-only program channel and its peer check before exposing any journal data.
  await access.host.inventory();
  using _db = consoleReader(access.root);
  const pinned = [access.root, ...args.slice(1)];
  const bearer = crypto.getRandomValues(new Uint8Array(SECRET_BYTES)).toHex();
  const server = Bun.serve({
    hostname: HOST,
    port: 0,
    development: false,
    maxRequestBodySize: MAX_BODY,
    fetch(request: Request, listener: Bun.Server<undefined>): Promise<Response> {
      return route(request, `${HOST}:${listener.port}`, bearer, pinned);
    },
    error(): Response {
      return failure(SERVICE_UNAVAILABLE, "The console could not reach the program or read its journal.");
    },
  });
  return {
    url: new URL(`http://${HOST}:${server.port}/#${bearer}`),
    [Symbol.asyncDispose]: async (): Promise<void> => {
      await server.stop(true);
    },
  };
}

if (Bun.main === import.meta.path) {
  try {
    await using session = await startConsole(Bun.argv.slice(2));
    const stopping = Promise.withResolvers<void>();
    process.once("SIGTERM", stopping.resolve);
    process.once("SIGINT", stopping.resolve);
    await Bun.stdout.write(`${session.url.href}\n`);
    await stopping.promise;
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    await Bun.stderr.write(
      "Usage: bun run apps/programs/src/console.ts /absolute/ROOT [ROLE]\nThe console requires a running daemon, a private root and owner credentials.\n",
    );
    process.exitCode = 1;
  }
}

export { startConsole };
