import type { WebSession } from "../control/web-access.types.ts";

const STORAGE_KEY = "seatd-web-session";
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;

function sessionOf(value: unknown): WebSession {
  if (
    typeof value !== "object" ||
    value === null ||
    !("credential" in value) ||
    typeof value.credential !== "string" ||
    !("role" in value) ||
    typeof value.role !== "string" ||
    !("mode" in value) ||
    (value.mode !== "watch" && value.mode !== "control") ||
    !("expiresAt" in value) ||
    typeof value.expiresAt !== "number"
  ) {
    throw new Error("The server returned an invalid access grant.");
  }
  return { credential: value.credential, role: value.role, mode: value.mode, expiresAt: value.expiresAt };
}

async function responseOf(response: Response): Promise<unknown> {
  const body: unknown = await response.json();
  if (!response.ok) {
    let reason = "Access failed. Open a fresh invitation from this server.";
    if (typeof body === "object" && body !== null && "reason" in body && typeof body.reason === "string") {
      ({ reason } = body);
    }
    throw new Error(reason);
  }
  return body;
}

function storedSession(): WebSession | undefined {
  const stored = sessionStorage.getItem(STORAGE_KEY);
  if (stored === null) {
    return undefined;
  }
  try {
    return sessionOf(JSON.parse(stored));
  } catch {
    sessionStorage.removeItem(STORAGE_KEY);
    return undefined;
  }
}

/** Remove invitation data from history before doing any network work. */
export function takeInvitation(): string | undefined {
  const code = new URLSearchParams(location.hash.slice(1)).get("code") ?? undefined;
  if (location.hash !== "") {
    history.replaceState(null, "", location.pathname + location.search);
  }
  return code;
}

export async function pairWithCode(code: string, signal?: AbortSignal): Promise<WebSession> {
  const body = await responseOf(
    await fetch("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
      signal: signal ?? null,
    }),
  );
  signal?.throwIfAborted();
  const session = sessionOf(body);
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  return session;
}

export async function restoreWebSession(signal?: AbortSignal): Promise<WebSession | undefined> {
  const session = storedSession();
  if (session === undefined) {
    return undefined;
  }
  const response = await fetch("/api/session", {
    headers: { authorization: `Bearer ${session.credential}` },
    signal: signal ?? null,
  });
  signal?.throwIfAborted();
  if (response.status === HTTP_UNAUTHORIZED || response.status === HTTP_FORBIDDEN) {
    sessionStorage.removeItem(STORAGE_KEY);
    return undefined;
  }
  const grant = await responseOf(response);
  if (typeof grant !== "object" || grant === null) {
    throw new Error("Invalid access grant.");
  }
  return sessionOf({ ...session, ...grant });
}

export async function signOut(session: WebSession): Promise<void> {
  sessionStorage.removeItem(STORAGE_KEY);
  await responseOf(
    await fetch("/api/session", {
      method: "DELETE",
      headers: { authorization: `Bearer ${session.credential}` },
    }),
  );
}
