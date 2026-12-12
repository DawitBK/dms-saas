// S4-07: MIME byte-sniffing + blocked extension allowlist
// Uses file-type package to sniff actual MIME from file bytes
// Do not trust the Content-Type header — validate file contents

import { fileTypeFromBuffer } from "file-type";
import { AppError } from "../../core/AppError.js";

// Blocked extensions — return HTTP 415 with MIME_NOT_ALLOWED
const BLOCKED_EXTENSIONS = new Set([
  ".exe",
  ".bat",
  ".cmd",
  ".com",
  ".ps1",
  ".sh",
  ".bash",
  ".vbs",
  ".js", // standalone upload
  ".msi",
  ".dll",
  ".so",
  ".dmg",
]);

// Per-cabinet allowlist (configurable — default allow list)
const DEFAULT_ALLOWED_MIMES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/tiff",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain",
  "text/csv",
  "application/xml", // what the byte check calls an XML file with a declaration; documentValidation.ts already accepts it by name
  "application/zip",
  "application/x-zip-compressed",
]);

/**
 * The extension rule alone (no bytes needed). A resumable upload is checked with this when it STARTS, so a forbidden file is refused before
 * hundreds of megabytes are sent; `validateUploadedFile` repeats it with the byte check once the file is complete.
 */
export function assertExtensionAllowed(filename: string): string {
  const ext = filename.toLowerCase().match(/\.[^.]+$/)?.[0] ?? "";
  if (BLOCKED_EXTENSIONS.has(ext)) {
    throw new AppError(
      415,
      "MIME_NOT_ALLOWED",
      `File extension ${ext} is not permitted for security reasons`
    );
  }
  return ext;
}

const hasBinaryNul = (head: Buffer) => head.includes(0);

/** An RFC 5322 message starts with header lines ("Name: value"); text with no such first line, or a binary file renamed .eml, does not. */
export function looksLikeMailMessage(buffer: Buffer): boolean {
  const head = buffer.subarray(0, 1024);
  if (hasBinaryNul(head)) return false;
  return /^[\x21-\x39\x3B-\x7E]+:[ \t]?[^\r\n]*\r?\n/.test(head.toString("latin1"));
}

/** XML starts with "<" (after a byte-order mark and white space): a declaration, a comment or the root element. */
export function looksLikeXml(buffer: Buffer): boolean {
  const head = buffer.subarray(0, 1024);
  if (hasBinaryNul(head)) return false;
  return /^(?:\xEF\xBB\xBF)?\s*</.test(head.toString("latin1"));
}

/**
 * Validate uploaded file using byte-sniffing and extension blocking.
 * Throws AppError on violation.
 */
export async function validateUploadedFile(
  buffer: Buffer,
  filename: string,
  cabinetId?: string
): Promise<void> {
  // Check blocked extensions first
  const ext = assertExtensionAllowed(filename);

  // Sniff actual MIME from file bytes
  const detected = await fileTypeFromBuffer(buffer);
  
  // Get the allowlist for this cabinet (future: fetch from cabinet config)
  const allowedMimes = getCabinetAllowlist(cabinetId);
  
  if (!detected) {
    // Some text files may not have a detectable MIME signature
    // Allow plain text if the extension is .txt or .csv
    if (ext === ".txt" || ext === ".csv") {
      return;
    }
    // A saved e-mail (.eml) has no signature either, and neither does XML that does not start with the declaration. Both are formats documents
    // accept (documentValidation.ts), so they are allowed when the first bytes look like what the extension says.
    if ((ext === ".eml" && looksLikeMailMessage(buffer)) || (ext === ".xml" && looksLikeXml(buffer))) {
      return;
    }
    throw new AppError(
      415,
      "MIME_NOT_ALLOWED",
      "Unable to detect file type. Supported formats: PDF, Word, Excel, images, text, CSV, ZIP"
    );
  }

  if (!allowedMimes.has(detected.mime)) {
    throw new AppError(
      415,
      "MIME_NOT_ALLOWED",
      `File type '${detected.mime}' is not permitted. Supported formats: PDF, Word, Excel, images, text, CSV, ZIP`
    );
  }
}

/**
 * Get the MIME allowlist for a specific cabinet.
 * In Phase 1, returns the default allowlist.
 * Phase 2/3 will fetch cabinet-specific configuration.
 */
function getCabinetAllowlist(_cabinetId?: string): Set<string> {
  // Future: fetch from cabinet config table
  // For now, return default allowlist
  return DEFAULT_ALLOWED_MIMES;
}
