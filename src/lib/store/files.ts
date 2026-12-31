import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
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

const NEWLINE = "\n".charCodeAt(0);

/** Whether a file's last line has no newline: a write to it was cut short. */
function endsMidLine(fd: number): boolean {
  const { size } = fstatSync(fd);
  const last = Buffer.alloc(1);
  return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== NEWLINE;
}

/**
 * Appends one record to a JSON Lines file. The line goes out in a single `O_APPEND` write, which
 * lands at the file's end and never inside another process's line, so many can append at once. A
 * write can still be cut short, by a full disk or a crash: this throws when it sees its own was,
 * and starts on a new line when the last one was, so a fragment costs no record but its own. Two
 * writers can both do so and leave an empty line, which readers skip.
 */
export function appendJsonLine(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(file, "a+");
  try {
    const line = Buffer.from(`${endsMidLine(fd) ? "\n" : ""}${JSON.stringify(value)}\n`);
    const written = writeSync(fd, line);
    if (written !== line.length) {
      throw new Error(`only ${written} of ${line.length} bytes were written`);
    }
  } finally {
    closeSync(fd);
  }
}
