import { folderFrom } from "./acp-permission-rule.policy.ts";
import { folderPlacesOf } from "./acp-permission-rules.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { AgySettings } from "./agy-connection.types.ts";

/*
 * The folders a session works in, for deciding what `agy` may touch there, and for starting `agy` in them. Each is
 * bound to its real place once: a link moved later grants nothing.
 */

/** The folders it was launched with, which a relative one names from the folder it was launched in. */
function launchFoldersOf({ launch, cwd }: AcpSessionState["deps"]): readonly string[] {
  return launch.addDirs.map((folder) => folderFrom(cwd, folder));
}

function givenPlacesOf(state: AcpSessionState): readonly string[] {
  state.places.given ??= folderPlacesOf(launchFoldersOf(state.deps), state.deps.realPlaceOf);
  return state.places.given;
}

function workPlacesOf(state: AcpSessionState): readonly string[] {
  state.places.work ??= folderPlacesOf([state.cwd], state.deps.realPlaceOf);
  return state.places.work;
}

/** All the session's folders. */
function sessionPlacesOf(state: AcpSessionState): readonly string[] {
  return [...workPlacesOf(state), ...givenPlacesOf(state), ...(state.places.granted ?? [])];
}

/** The folders of a `permissions` write, which replace those of the one before; the session's own stay as bound. */
function grantPlaces(state: AcpSessionState, folders: readonly string[]): void {
  sessionPlacesOf(state);
  state.places.granted = folderPlacesOf(folders, state.deps.realPlaceOf);
}

/** One more folder for the rest of the session. */
function addPlace(state: AcpSessionState, folder: string): void {
  state.places.given = [...givenPlacesOf(state), ...folderPlacesOf([folder], state.deps.realPlaceOf)];
  state.addedFolders = [...state.addedFolders, folder];
}

function moveWorkPlace(state: AcpSessionState, folder: string): void {
  state.cwd = folder;
  state.places.work = folderPlacesOf([folder], state.deps.realPlaceOf);
}

/** The folders beside the one the session works in, as they were given. */
function givenFoldersOf(state: AcpSessionState): readonly string[] {
  return [...launchFoldersOf(state.deps), ...state.addedFolders];
}

/** What `agy` takes only as it starts, besides the model and the effort. */
function startSettingsOf(state: AcpSessionState): Pick<AgySettings, "cwd" | "folders" | "serversOff"> {
  return { cwd: state.cwd, folders: givenFoldersOf(state), serversOff: [...state.serversOff].sort() };
}

export {
  addPlace,
  givenFoldersOf,
  grantPlaces,
  moveWorkPlace,
  sessionPlacesOf,
  startSettingsOf,
  workPlacesOf,
};
