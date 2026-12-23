# Legacy Kotlin pointers

Task reference for `CLAUDE.md`, "Building and tests". Read it when a comment cites a `.kt` file and you need the original
behavior. The pointers are historical context, not requirements: the PTY server contract in `CLAUDE.md` supersedes the
Kotlin daemon wherever they differ.

The Kotlin daemon this was ported from is in this repository's private history at commit `7bbbbca` and is not part of a
public export. With that history, read it with `git show 7bbbbca:legacy/<path>`.

- A bare `.kt` pointer, such as `server/Dispatch.kt:345`, is relative to
  `legacy/src/jsMain/kotlin/ai/torad/fleet/seatd/`.
- A pointer to a test is relative to `legacy/src/jsTest/kotlin/ai/torad/fleet/seatd/`.
- A pointer that gives only a file's name means the one file of that name under either root, when the name is unique. Where
  it is not (`attach/AttachTest.kt` and `events/AttachTest.kt`), the pointer gives the relative path.
- A `.kt` pointer that names no file in `legacy/` refers to the earlier host code the port replaced.
