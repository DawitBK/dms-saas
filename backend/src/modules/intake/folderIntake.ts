// Watched-folder intake: files a person or a scanner drops into a folder become documents.
//
// The folder layout, for a source watching <root>/<tenant>/<name>:
//   <name>/                    drop files here
//   <name>/processed/<date>/   what was filed (moved, never deleted)
//   <name>/duplicates/         a second copy of something already filed
//   <name>/rejected/           what could not be filed, each with "<file>.reason.txt" saying why
//
// A file is picked up only when it is finished: older than INTAKE_STABLE_SECONDS and not locked by whoever is still writing it. Hidden files,
// Office lock files and partial-download names are never read. Sub-folders other than the three above are left alone, and a symbolic link is
// never followed, so a folder cannot be used to read something outside it.
//
// Identity of a file is its content (sha-256): a scanner that re-sends a page under a new name does not file it twice, and a poll that
// died after filing but before moving the file just finishes the move next time (fileIntakeFile returns the existing document).

import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../../config/env.js";
import { logger } from "../../core/logger.js";
import { businessDate } from "../../shared/businessTime.js";
import { INTAKE_SUBFOLDERS, isIgnoredFileName, mimeForFileName } from "./intakeConfig.js";
import {
  fileIntakeFile, newPollResult, rejectIntakeFile, sha256Hex, tally,
  type FileOutcome, type IntakeSource, type IntakeTarget, type PollResult,
} from "./intakeFiling.js";

export type FolderPollOptions = {
  now?: Date;
  stableSeconds?: number;
  batch?: number;
  maxFileBytes?: number;
};

/** True when `child` is `parent` or inside it (both already resolved through realpath). */
function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** A name that does not exist yet in `dir`: "scan.pdf", then "scan (2).pdf", "scan (3).pdf"... */
async function freeName(dir: string, name: string): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    const candidate = i === 1 ? name : `${stem} (${i})${ext}`;
    try {
      await fs.access(path.join(dir, candidate));
    } catch {
      return candidate;
    }
  }
  return `${stem}-${Date.now()}${ext}`;
}

/** Move a file; copy and delete when the destination is on another drive. */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await fs.copyFile(from, to);
    await fs.unlink(from);
  }
}

async function put(dir: string, subfolder: string, fileName: string, from: string, reason?: string): Promise<void> {
  const destDir = path.join(dir, subfolder);
  await fs.mkdir(destDir, { recursive: true });
  const name = await freeName(destDir, fileName);
  await moveFile(from, path.join(destDir, name));
  if (reason) await fs.writeFile(path.join(destDir, `${name}.reason.txt`), `${reason}\r\n`, "utf8");
}

/** Move the original according to the outcome. A failure here is logged and not fatal: the ledger already holds the truth. */
async function settle(dir: string, fileName: string, from: string, outcome: FileOutcome, day: string): Promise<void> {
  try {
    if (outcome.status === "FILED") await put(dir, path.join(INTAKE_SUBFOLDERS.processed, day), fileName, from);
    else if (outcome.status === "DUPLICATE") await put(dir, INTAKE_SUBFOLDERS.duplicates, fileName, from, outcome.reason);
    else if (outcome.status === "REJECTED") await put(dir, INTAKE_SUBFOLDERS.rejected, fileName, from, outcome.reason);
    // RETRY and SKIPPED stay where they are.
  } catch (err) {
    logger.warn({ err, fileName }, "intake: filed an item but could not move the original; the next poll finishes the move");
  }
}

/** Errors reading a file another program still holds (a scanner mid-write, an antivirus scan) are "not ready yet", not failures. */
const BUSY_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN", "ETXTBSY"]);

/**
 * One pass over one watched folder. `base` is the organisation's own intake directory (<root>/<tenant>); `dir` must resolve inside it.
 */
export async function pollFolderSource(
  source: IntakeSource,
  target: IntakeTarget,
  dir: string,
  base: string,
  options: FolderPollOptions = {},
): Promise<PollResult> {
  const result = newPollResult();
  const now = options.now ?? new Date();
  const stableMs = (options.stableSeconds ?? config.INTAKE_STABLE_SECONDS) * 1000;
  const batch = options.batch ?? config.INTAKE_BATCH;
  const maxBytes = (options.maxFileBytes ?? config.INTAKE_MAX_FILE_MB * 1024 * 1024);
  const day = businessDate(now);

  await fs.mkdir(dir, { recursive: true });
  const realBase = await fs.realpath(base);
  const realDir = await fs.realpath(dir);
  if (!isInside(realBase, realDir)) {
    result.stopped = "The watched folder resolves outside the organisation's intake directory (a link?) and is not read";
    return result;
  }

  const entries = await fs.readdir(realDir, { withFileTypes: true });
  const candidates: Array<{ name: string; full: string; size: number; mtimeMs: number }> = [];
  for (const entry of entries) {
    // Dirent comes from lstat: a symbolic link is neither a file nor a directory here, so it is skipped with the sub-folders.
    if (!entry.isFile() || isIgnoredFileName(entry.name)) continue;
    const full = path.join(realDir, entry.name);
    try {
      const st = await fs.stat(full);
      candidates.push({ name: entry.name, full, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // vanished between readdir and stat (a person moved it): nothing to do
    }
  }
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

  let handled = 0;
  for (const c of candidates) {
    if (handled >= batch) break;
    // Not finished: modified within the stable window (or in the future, a clock difference with a network share).
    if (now.getTime() - c.mtimeMs < stableMs) continue;
    if (c.size === 0) {
      handled++;
      const outcome = await rejectIntakeFile(source, { originKey: `empty:${c.name}:${c.mtimeMs}`, name: c.name, size: 0 }, "The file is empty");
      tally(result, c.name, outcome);
      await settle(realDir, c.name, c.full, outcome, day);
      continue;
    }
    const mimeType = mimeForFileName(c.name);
    if (!mimeType) {
      handled++;
      const outcome = await rejectIntakeFile(
        source,
        { originKey: `unsupported:${c.name}:${c.size}:${c.mtimeMs}`, name: c.name, size: c.size },
        `${path.extname(c.name) || "This"} files are not accepted. Accepted: PDF, Word, Excel, PowerPoint, OpenDocument text, TIFF, PNG, JPEG, e-mail (.eml), text, XML and CSV.`,
      );
      tally(result, c.name, outcome);
      await settle(realDir, c.name, c.full, outcome, day);
      continue;
    }
    if (c.size > maxBytes) {
      handled++;
      const outcome = await rejectIntakeFile(
        source,
        { originKey: `toolarge:${c.name}:${c.size}:${c.mtimeMs}`, name: c.name, size: c.size },
        `The file is ${(c.size / 1048576).toFixed(1)} MB; intake accepts files up to ${Math.floor(maxBytes / 1048576)} MB`,
      );
      tally(result, c.name, outcome);
      await settle(realDir, c.name, c.full, outcome, day);
      continue;
    }

    let buffer: Buffer;
    try {
      buffer = await fs.readFile(c.full);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT") continue; // moved away meanwhile
      if (BUSY_CODES.has(code)) continue; // still held by the program writing it: try next poll
      throw err; // a real read failure is a source-level problem
    }
    // Changed while being read (it was still being written): not finished after all.
    const after = await fs.stat(c.full).catch(() => null);
    if (!after || after.size !== buffer.length || after.mtimeMs !== c.mtimeMs) continue;

    handled++;
    const outcome = await fileIntakeFile(
      source,
      target,
      { originKey: `sha256:${sha256Hex(buffer)}`, name: c.name, buffer, mimeType },
      "BY_CONTENT",
    );
    tally(result, c.name, outcome);
    await settle(realDir, c.name, c.full, outcome, day);
    if (outcome.status === "RETRY" && outcome.sourceLevel) break; // the cause is not this file: stop and report it
  }
  return result;
}
