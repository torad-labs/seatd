import { folderPlacesOf } from "./acp-permission-rules.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/* The folders a session works in, for deciding what `agy` may touch there. */

/** The working directory and the folders the session was started with, bound to their real places the first time. */
function launchPlacesOf(state: AcpSessionState): readonly string[] {
  const { cwd, launch, realPlaceOf } = state.deps;
  state.launchPlaces ??= folderPlacesOf([cwd, ...launch.addDirs], realPlaceOf);
  return state.launchPlaces;
}

/** The session's folders: those it was started with, and those of Desktop's last `permissions` write. */
function sessionPlacesOf(state: AcpSessionState): readonly string[] {
  return state.permissionPlaces ?? launchPlacesOf(state);
}

export { launchPlacesOf, sessionPlacesOf };
