export type BrowserNavigation =
  | { readonly kind: "default" }
  | { readonly kind: "seat"; readonly seat: string }
  | { readonly kind: "workspace"; readonly workspaceId: string }
  | { readonly kind: "invalid"; readonly reason: string };

/** A public initial target takes precedence over local preferences and automatic roster selection. */
export function readBrowserNavigation(search: string): BrowserNavigation {
  const query = new URLSearchParams(search);
  const seats = query.getAll("seat");
  const workspaces = query.getAll("workspace");
  if (seats.length + workspaces.length > 1) {
    return { kind: "invalid", reason: "Choose one initial target: ?seat=NAME or ?workspace=ID." };
  }
  const [seat] = seats;
  const [workspaceId] = workspaces;
  if (seat === "" || workspaceId === "") {
    return {
      kind: "invalid",
      reason: "The requested initial target is empty. Supply a seat name or workspace ID.",
    };
  }
  if (seat !== undefined) {
    return { kind: "seat", seat };
  }
  if (workspaceId !== undefined) {
    return { kind: "workspace", workspaceId };
  }
  return { kind: "default" };
}
