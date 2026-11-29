/**
 * One file read for the seat list: its text, nothing there (no such file, a folder in its place, or a path
 * through something that is no folder), or a file that is there and could not be read.
 */
export type FileRead =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" };

/** A seat's folder as the list finds it: a folder, nothing there or no folder, or one it may not look at. */
export type FolderRead = "folder" | "absent" | "unreadable";

/** What the seat list reads of a seat's folder: the folder itself, and the git files in and above it. */
export interface GitFilesPort {
  folder(path: string): Promise<FolderRead>;
  read(path: string): Promise<FileRead>;
}
