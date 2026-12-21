/** Bun macro: include the authoring API in compiled CLIs as well as in source builds. */
export function authorSource(name: string): Promise<string> {
  return Bun.file(`${import.meta.dir}/${name}`).text();
}
