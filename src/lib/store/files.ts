import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

/**
 * Writes a whole file so that a reader sees the old content or the new, never part of either, and
 * the new content is on disk before this returns: a temporary file beside the target, flushed,
 * then renamed over it. `exclusive` fails with `EEXIST` when the target already exists.
 */
export function writeFileDurable(
  file: string,
  data: string | Uint8Array,
  options: { exclusive?: boolean } = {},
): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (options.exclusive) {
    // Unlike a rename, a link fails when the target exists.
    try {
      linkSync(tmp, file);
    } finally {
      unlinkSync(tmp);
    }
    return;
  }
  try {
    renameSync(tmp, file);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}

/** Whether a file system call failed because nothing is there, not because it can't be reached. */
export function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Pretty-printed JSON with a trailing newline, the form of the state, halt and account files. */
export function writeJsonDurable(file: string, value: unknown): void {
  writeFileDurable(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Appends one record to a JSON Lines file. The line goes out in a single `O_APPEND` write, which
 * the system places whole at the file's end, so many processes can append at once. Throws when it
 * can't be written whole.
 */
export function appendJsonLine(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const line = Buffer.from(`${JSON.stringify(value)}\n`);
  const fd = openSync(file, "a");
  try {
    const written = writeSync(fd, line);
    if (written !== line.length) {
      throw new Error(`only ${written} of ${line.length} bytes were written`);
    }
  } finally {
    closeSync(fd);
  }
}
