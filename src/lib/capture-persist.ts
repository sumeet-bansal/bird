import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { CapturedResponse } from "./twitter-client-page-request.js";

/** The synchronous filesystem operations a publish performs; tests pass a recording wrapper. */
export type PersistFs = Pick<
  typeof nodeFs,
  | "closeSync"
  | "existsSync"
  | "fsyncSync"
  | "linkSync"
  | "openSync"
  | "unlinkSync"
  | "writeFileSync"
>;

const defaultPersistFs: PersistFs = {
  closeSync: nodeFs.closeSync,
  existsSync: nodeFs.existsSync,
  fsyncSync: nodeFs.fsyncSync,
  linkSync: nodeFs.linkSync,
  openSync: nodeFs.openSync,
  unlinkSync: nodeFs.unlinkSync,
  writeFileSync: nodeFs.writeFileSync,
};

function fsyncDirectory(fs: PersistFs, dirPath: string): void {
  const fd = fs.openSync(dirPath, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function collectAbsentDirectories(fs: PersistFs, dirPath: string): string[] {
  const absent: string[] = [];
  let current = dirPath;
  while (!fs.existsSync(current)) {
    absent.push(current);
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return absent;
}

function fsyncNewDirectoryEntries(fs: PersistFs, createdDirs: string[]): void {
  for (const created of createdDirs) {
    fsyncDirectory(fs, path.dirname(created));
  }
}

export function captureFilename(attemptId: string): string {
  return `capture-${attemptId}.json`;
}

function isAlreadyExists(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code: string }).code === "EEXIST",
  );
}

export async function persistCapturedResponse(
  captureDir: string,
  response: CapturedResponse,
  fs: PersistFs = defaultPersistFs,
): Promise<string> {
  const resolvedDir = path.resolve(captureDir);
  const createdDirs = collectAbsentDirectories(fs, resolvedDir);
  await mkdir(resolvedDir, { recursive: true });
  fsyncNewDirectoryEntries(fs, createdDirs);
  const filename = captureFilename(response.attemptId);
  const dest = path.join(resolvedDir, filename);
  const tmp = path.join(resolvedDir, `.capture-${response.attemptId}.${randomUUID()}.tmp`);
  const body = JSON.stringify(response);

  try {
    fs.writeFileSync(tmp, body);
    const fd = fs.openSync(tmp, "r+");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(tmp, dest);
    } catch (error) {
      if (isAlreadyExists(error)) {
        throw new Error(`Capture file already exists: ${filename}`, { cause: error });
      }
      throw error;
    }
    fsyncDirectory(fs, resolvedDir);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // tmp may not exist if write failed before create
    }
    throw error;
  }

  try {
    fs.unlinkSync(tmp);
  } catch {
    // dest is already installed; leftover tmp is harmless
  }

  return filename;
}
