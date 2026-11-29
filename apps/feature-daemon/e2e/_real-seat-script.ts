/**
 * The shell script a real seat runs as its `claude`: it turns echo off, makes the ready file, then answers
 * each line written to it with the next of three fixed chunks. Stdout stays unmapped (`-onlcr`), so a chunk
 * ends in the CR LF it prints itself.
 */
export function realSeatScript(seatReadyPath: string): string {
  return `#!/bin/sh
stty -echo -onlcr
: > '${seatReadyPath}'
count=0
while IFS= read -r line; do
  count=$((count+1))
  if [ "$count" -eq 1 ]; then
    printf 'first chunk\\r\\n'
  elif [ "$count" -eq 2 ]; then
    printf 'second chunk\\r\\n'
  else
    printf 'later chunk\\r\\n'
  fi
done
`;
}
