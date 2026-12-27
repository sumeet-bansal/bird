import { existsSync, linkSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { z } from "zod";
import { writeFileDurable } from "../store/files.js";

/**
 * The one-writer lock: a file naming the process that holds it. A lock whose holder is dead is
 * reclaimed; a holder that can't be identified keeps it, since reclaiming from a live writer
 * loses data.
 */

const LockSchema = z.object({ pid: z.number().int().positive(), token: z.string() });

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and belongs to someone else.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function readHolder(file: string): z.output<typeof LockSchema> | undefined {
  try {
    const parsed = LockSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Clears a dead holder's lock by moving it aside, then checking that it is the one moved: another
 * run may have reclaimed the file and locked it anew since it was read. Returns whether the dead
 * lock is gone; a live one is put back.
 */
function takeAside(file: string, aside: string, deadToken: string): boolean {
  try {
    renameSync(file, aside);
  } catch {
    // Another run reclaimed it first.
    return !existsSync(file);
  }
  try {
    const isDead = readHolder(aside)?.token === deadToken;
    if (!isDead) {
      linkSync(aside, file);
    }
    return isDead;
  } finally {
    unlinkSync(aside);
  }
}

export class WriterLock {
  private constructor(
    private readonly file: string,
    private readonly token: string,
  ) {}

  /** Takes the lock, or returns undefined when a live or unidentifiable holder has it. */
  static acquire(file: string): WriterLock | undefined {
    const token = crypto.randomUUID();
    const content = `${JSON.stringify({ pid: process.pid, token })}\n`;
    for (const attempt of [1, 2]) {
      try {
        writeFileDurable(file, content, { exclusive: true });
        return new WriterLock(file, token);
      } catch (error) {
        if (!existsSync(file)) {
          throw error;
        }
      }
      const holder = readHolder(file);
      if (attempt === 2 || !holder || isAlive(holder.pid)) {
        return undefined;
      }
      if (!takeAside(file, `${file}.${token}`, holder.token)) {
        return undefined;
      }
    }
    return undefined;
  }

  /** Whether this process still holds the lock. A run that lost it writes nothing further. */
  isHeld(): boolean {
    return readHolder(this.file)?.token === this.token;
  }

  release(): void {
    if (this.isHeld()) {
      unlinkSync(this.file);
    }
  }
}
