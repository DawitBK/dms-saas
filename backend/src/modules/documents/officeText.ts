// Reads the text of Word (.docx) and Excel (.xlsx) files for `document_versions.extracted_text`.
//
// Both are ZIP files with XML inside, and both come from outside, so every step is bounded:
//  - a part is unpacked only when it is needed, and never past the size limits below, whatever size the ZIP claims (zip bombs);
//  - an XML document type is refused, so there are no entities to expand; nesting and attribute counts are limited;
//  - parsing gives the event loop back regularly and stops at a time limit;
//  - only text is read: macros and formulas are never run, and links to other files or sites are never followed.
// A file that cannot be read throws OfficeTextError. It never returns part of a file as if it were all of it: text cut at the length limit
// ends with CUT_NOTE.

import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { SaxesParser, type SaxesTagPlain } from "saxes";

export type OfficeKind = "docx" | "xlsx";

export const OFFICE_MIME: Record<OfficeKind, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export type OfficeTextProblem = "broken" | "too_large" | "too_slow" | "encrypted";

export class OfficeTextError extends Error {
  constructor(
    readonly problem: OfficeTextProblem,
    message: string,
  ) {
    super(message);
    this.name = "OfficeTextError";
  }
}

export const OFFICE_LIMITS = {
  entries: 10_000, // files inside the ZIP
  partBytes: 64 * 1024 * 1024, // one part, unpacked
  totalBytes: 192 * 1024 * 1024, // all parts read, unpacked
  textChars: 1_000_000, // extracted text
  depth: 1_000, // XML nesting
  attributes: 1_000, // on one XML element
  ms: 60_000, // the whole file
};
export type OfficeLimits = typeof OFFICE_LIMITS;

export const CUT_NOTE = "[The rest of this file was not read: its text is too long.]";

/**
 * Which reader a file needs, or null. `sniffed` is what the bytes say; the declared type or the name only decides when the bytes say no more
 * than "a ZIP file" (some programs write the parts in an order the byte check does not recognise).
 */
export function officeKindOf(sniffed: string | undefined, declaredMime: string | null, filename: string | null): OfficeKind | null {
  if (sniffed === OFFICE_MIME.docx) return "docx";
  if (sniffed === OFFICE_MIME.xlsx) return "xlsx";
  if (sniffed !== undefined && sniffed !== "application/zip") return null;
  if (declaredMime === OFFICE_MIME.docx || /\.docx$/i.test(filename ?? "")) return "docx";
  if (declaredMime === OFFICE_MIME.xlsx || /\.xlsx$/i.test(filename ?? "")) return "xlsx";
  return null;
}

// ─── ZIP ────────────────────────────────────────────────────────────────────

const inflateRaw = promisify<zlib.InputType, zlib.ZlibOptions, Buffer>(zlib.inflateRaw);

type ZipEntry = { flags: number; method: number; crc: number; packed: number; size: number; offset: number };

const broken = (message: string) => new OfficeTextError("broken", message);

class OfficePackage {
  private readonly entries = new Map<string, ZipEntry>();
  private unpacked = 0;

  constructor(
    private readonly file: Buffer,
    private readonly limits: OfficeLimits,
  ) {
    const end = this.findEndRecord();
    const count = file.readUInt16LE(end + 10);
    const start = file.readUInt32LE(end + 16);
    if (count === 0xffff || start === 0xffffffff) throw new OfficeTextError("too_large", "ZIP64 files are not read");
    if (count > limits.entries) throw new OfficeTextError("too_large", `more than ${limits.entries} files inside`);

    let at = start;
    for (let i = 0; i < count; i++) {
      if (at + 46 > end || file.readUInt32LE(at) !== 0x02014b50) throw broken("the ZIP directory is damaged");
      const nameLength = file.readUInt16LE(at + 28);
      const next = at + 46 + nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
      if (next > end) throw broken("the ZIP directory is damaged");
      const name = partKey(file.toString("utf8", at + 46, at + 46 + nameLength));
      // Two parts with one name: which one a program shows is a guess, so neither is trusted.
      if (this.entries.has(name)) throw broken("a part is in the file twice");
      this.entries.set(name, {
        flags: file.readUInt16LE(at + 8),
        method: file.readUInt16LE(at + 10),
        crc: file.readUInt32LE(at + 16),
        packed: file.readUInt32LE(at + 20),
        size: file.readUInt32LE(at + 24),
        offset: file.readUInt32LE(at + 42),
      });
      at = next;
    }
  }

  private findEndRecord(): number {
    const { file } = this;
    for (let at = file.length - 22; at >= 0 && at >= file.length - 22 - 0xffff; at--) {
      if (file.readUInt32LE(at) === 0x06054b50 && at + 22 + file.readUInt16LE(at + 20) <= file.length) return at;
    }
    throw broken("not a complete ZIP file");
  }

  has(part: string): boolean {
    return this.entries.has(partKey(part));
  }

  async read(part: string): Promise<Buffer> {
    const { file, limits } = this;
    const entry = this.entries.get(partKey(part));
    if (!entry) throw broken(`a part is missing: ${part}`);
    if (entry.flags & 1) throw new OfficeTextError("encrypted", "the file is protected with a password");
    if (entry.size > limits.partBytes || this.unpacked + entry.size > limits.totalBytes) {
      throw new OfficeTextError("too_large", `${part} is too large to read`);
    }
    if (entry.offset + 30 > file.length || file.readUInt32LE(entry.offset) !== 0x04034b50) throw broken(`damaged part: ${part}`);
    const start = entry.offset + 30 + file.readUInt16LE(entry.offset + 26) + file.readUInt16LE(entry.offset + 28);
    if (start + entry.packed > file.length) throw broken(`damaged part: ${part}`);
    const packed = file.subarray(start, start + entry.packed);

    let data: Buffer;
    if (entry.method === 0) data = packed;
    else if (entry.method === 8) {
      try {
        // The directory may lie about the size, so the unpacking itself stops there too.
        data = await inflateRaw(packed, { maxOutputLength: Math.max(entry.size, 1) });
      } catch {
        throw broken(`damaged part: ${part}`);
      }
    } else throw broken(`unknown compression: ${part}`);
    if (data.length !== entry.size || zlib.crc32(data) !== entry.crc) throw broken(`damaged part: ${part}`);
    this.unpacked += data.length;
    return data;
  }
}

/** Part names compare without case; a leading slash and Windows separators appear in files from some programs. */
function partKey(name: string): string {
  return name.replaceAll("\\", "/").replace(/^\//, "").toLowerCase();
}

// ─── XML ────────────────────────────────────────────────────────────────────

const localName = (name: string) => name.slice(name.indexOf(":") + 1);

/** An attribute by its name without the prefix: files differ in the prefix they use, and in whether they use one. */
function attr(tag: SaxesTagPlain, name: string): string | undefined {
  for (const key in tag.attributes) if (localName(key) === name) return tag.attributes[key];
  return undefined;
}

type XmlHandlers = {
  open(name: string, tag: SaxesTagPlain): void;
  close(name: string): void;
  text?(value: string): void;
};

/** Thrown by a handler to stop reading early (enough text); never leaves this file. */
class Enough extends Error {}

function decoderFor(xml: Buffer): TextDecoder {
  const [a, b] = xml;
  const encoding = (a === 0xff && b === 0xfe) || (a === 0x3c && b === 0) ? "utf-16le" : (a === 0xfe && b === 0xff) || (a === 0 && b === 0x3c) ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding, { fatal: true });
}

async function readXml(xml: Buffer, handlers: XmlHandlers, limits: OfficeLimits, deadline: number): Promise<void> {
  const parser = new SaxesParser({ xmlns: false, position: false });
  let depth = 0;
  let attributes = 0;
  parser.on("doctype", () => {
    throw broken("a document type is not allowed");
  });
  parser.on("opentagstart", () => {
    attributes = 0;
    if (++depth > limits.depth) throw broken("nested too deeply");
  });
  parser.on("attribute", () => {
    if (++attributes > limits.attributes) throw broken("too many attributes");
  });
  parser.on("opentag", (tag) => handlers.open(localName(tag.name), tag));
  parser.on("closetag", (tag) => {
    depth--;
    handlers.close(localName(tag.name));
  });
  if (handlers.text) {
    parser.on("text", (value) => handlers.text!(value));
    parser.on("cdata", (value) => handlers.text!(value));
  }

  const decoder = decoderFor(xml);
  const CHUNK = 64 * 1024;
  try {
    for (let at = 0; at < xml.length; at += CHUNK) {
      if (Date.now() > deadline) throw new OfficeTextError("too_slow", "reading the file took too long");
      parser.write(decoder.decode(xml.subarray(at, at + CHUNK), { stream: true }));
      // Let the worker renew its job lock and answer while a large file is read.
      if (at % (CHUNK * 8) === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    parser.write(decoder.decode());
    parser.close();
  } catch (error) {
    if (error instanceof Enough || error instanceof OfficeTextError) throw error;
    throw broken("the XML inside is damaged");
  }
}

type Relation = { type: string; target: string };

/** The parts a part points to. Links to anything outside the file are left out, so nothing can follow them. */
async function relationsOf(pkg: OfficePackage, part: string, limits: OfficeLimits, deadline: number): Promise<Map<string, Relation>> {
  const relations = new Map<string, Relation>();
  const folder = path.posix.dirname(part);
  const relsPart = path.posix.join(folder, "_rels", `${path.posix.basename(part)}.rels`);
  if (!pkg.has(relsPart)) return relations;
  await readXml(
    await pkg.read(relsPart),
    {
      open(name, tag) {
        const target = attr(tag, "Target");
        if (name !== "Relationship" || !target || attr(tag, "TargetMode")?.toLowerCase() === "external") return;
        relations.set(attr(tag, "Id") ?? "", {
          // The last word of the type is the same in both editions of the standard.
          type: (attr(tag, "Type") ?? "").split("/").pop()!,
          target: target.startsWith("/") ? target.slice(1) : path.posix.join(folder, target),
        });
      },
      close() {},
    },
    limits,
    deadline,
  );
  return relations;
}

// ─── Word ───────────────────────────────────────────────────────────────────

// Not text a reader sees: layout, deleted or moved-away text, field codes, and the second copy of a text box kept for old programs.
const WORD_SKIP = new Set(["pPr", "del", "delText", "moveFrom", "instrText", "Fallback"]);

/** Lines without the spaces at their ends, and without rows of empty lines. */
function tidy(text: string): string {
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (line !== "" || (lines.length > 0 && lines[lines.length - 1] !== "")) lines.push(line);
  }
  return lines.join("\n").trim();
}

/** One Word part. A table row becomes one line with " | " between its cells. */
async function wordPart(xml: Buffer, budget: { left: number }, limits: OfficeLimits, deadline: number): Promise<string> {
  const outputs: string[][] = [[]]; // the page, and inside it every table cell that is open
  const rows: string[][] = [];
  let depth = 0;
  let skipFrom = 0;
  let inText = 0;

  const add = (value: string) => {
    outputs[outputs.length - 1].push(value.slice(0, budget.left));
    budget.left -= value.length;
    if (budget.left <= 0) throw new Enough();
  };
  const closeCell = () => {
    const text = outputs.pop()!.join("").split("\n").map((line) => line.trim()).filter(Boolean).join(" ");
    const row = rows[rows.length - 1];
    if (row) row.push(text);
    else outputs[outputs.length - 1].push(text, "\n");
  };
  const closeRow = () => {
    const cells = rows.pop() ?? [];
    if (cells.some(Boolean)) outputs[outputs.length - 1].push(cells.join(" | "), "\n");
  };

  try {
    await readXml(
      xml,
      {
        open(name) {
          depth++;
          if (skipFrom) return;
          if (WORD_SKIP.has(name)) skipFrom = depth;
          else if (name === "t") inText = depth;
          else if (name === "tab") add("\t");
          else if (name === "br" || name === "cr") add("\n");
          else if (name === "noBreakHyphen") add("-");
          else if (name === "tr") rows.push([]);
          else if (name === "tc") outputs.push([]);
        },
        close(name) {
          const here = depth--;
          if (skipFrom) {
            if (skipFrom === here) skipFrom = 0;
          } else if (inText === here) inText = 0;
          else if (name === "p") add("\n");
          else if (name === "tc") closeCell();
          else if (name === "tr") closeRow();
        },
        text(value) {
          if (inText && !skipFrom) add(value);
        },
      },
      limits,
      deadline,
    );
  } catch (error) {
    if (!(error instanceof Enough)) throw error;
    while (outputs.length > 1) {
      closeCell();
      closeRow();
    }
  }
  return tidy(outputs[0].join(""));
}

const WORD_EXTRA_PARTS = new Map([
  ["header", "Header"],
  ["footer", "Footer"],
  ["footnotes", "Footnotes"],
  ["endnotes", "Endnotes"],
  ["comments", "Comments"],
]);

async function readDocx(pkg: OfficePackage, main: string, limits: OfficeLimits, deadline: number): Promise<{ text: string; cut: boolean }> {
  const budget = { left: limits.textChars };
  const sections = [await wordPart(await pkg.read(main), budget, limits, deadline)];
  for (const { type, target } of (await relationsOf(pkg, main, limits, deadline)).values()) {
    const label = WORD_EXTRA_PARTS.get(type);
    if (!label || budget.left <= 0) continue;
    const text = await wordPart(await pkg.read(target), budget, limits, deadline);
    const section = `${label}:\n${text}`;
    if (text && !sections.includes(section)) sections.push(section); // the same header is often stored once per section
  }
  return { text: sections.filter(Boolean).join("\n\n"), cut: budget.left <= 0 };
}

// ─── Excel ──────────────────────────────────────────────────────────────────

type NumberStyle = { date: boolean; time: boolean; elapsed: boolean; percent: boolean };

const styleOfCode = (code: string): NumberStyle | null => {
  const elapsed = /\[h+\]/i.test(code);
  // Only the letters that format the value: not quoted text, escaped characters, colours or locales.
  const letters = code.split(";")[0].replace(/"[^"]*"|\\.|\[[^\]]*\]|[_*]./g, "");
  const time = /[hs]/i.test(letters) || elapsed;
  const date = /[yd]/i.test(letters) || (/m/i.test(letters) && !time);
  const percent = letters.includes("%");
  return time || date || percent ? { date, time, elapsed, percent } : null;
};

/** The formats Excel numbers itself, which a file uses without writing them down. */
function builtInStyle(id: number): NumberStyle | null {
  if (id === 9 || id === 10) return styleOfCode("0%");
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 58)) return styleOfCode("yyyy-mm-dd");
  if ((id >= 18 && id <= 21) || (id >= 32 && id <= 35) || id === 45 || id === 47) return styleOfCode("hh:mm:ss");
  if (id === 22) return styleOfCode("yyyy-mm-dd hh:mm");
  if (id === 46) return styleOfCode("[h]:mm:ss");
  return null;
}

async function readStyles(xml: Buffer, limits: OfficeLimits, deadline: number): Promise<(NumberStyle | null)[]> {
  const custom = new Map<number, NumberStyle | null>();
  const formats: number[] = [];
  let within = "";
  await readXml(
    xml,
    {
      open(name, tag) {
        if (name === "numFmts" || name === "cellXfs") within = name;
        else if (name === "numFmt" && within === "numFmts") {
          custom.set(Number(attr(tag, "numFmtId")), styleOfCode((attr(tag, "formatCode") ?? "").slice(0, 255)));
        } else if (name === "xf" && within === "cellXfs") formats.push(Number(attr(tag, "numFmtId") ?? 0));
      },
      close(name) {
        if (name === within) within = "";
      },
    },
    limits,
    deadline,
  );
  return formats.map((id) => (custom.has(id) ? custom.get(id)! : builtInStyle(id)));
}

const two = (n: number) => String(n).padStart(2, "0");

/** A number the way the sheet shows its kind: a date as 2026-12-29, a share as 15%, anything else as the number itself. */
function numberText(raw: string, style: NumberStyle | null | undefined, from1904: boolean): string {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value)) return raw;
  const plain = /^-?\d{1,15}$/.test(raw) ? raw : String(Number(value.toPrecision(15)));
  if (!style) return plain;
  if (style.date || style.time) {
    if (value < 0 || value > 2_958_465) return plain;
    if (style.elapsed) {
      const minutes = Math.round(value * 1440);
      return `${Math.floor(minutes / 60)}:${two(minutes % 60)}`;
    }
    // Day 1 is 1 January 1900 and Excel counts a 29 February 1900 that never was; some files count from 1904 instead.
    const days = from1904 ? value + 1462 : value < 60 ? value + 1 : value;
    const iso = new Date(Date.UTC(1899, 11, 30) + Math.round(days * 86_400) * 1000).toISOString();
    const clock = iso.slice(17, 19) === "00" ? iso.slice(11, 16) : iso.slice(11, 19);
    return [style.date ? iso.slice(0, 10) : "", style.time ? clock : ""].filter(Boolean).join(" ");
  }
  return `${Number((value * 100).toPrecision(12))}%`;
}

/** Cell text on one line. Excel writes a line break inside a cell as _x000D_ or as a real one. */
const cellLine = (value: string) => value.replace(/_x000[9AD]_|[\r\n\t]/gi, " ").trim();

async function readSharedStrings(xml: Buffer, limits: OfficeLimits, deadline: number): Promise<string[]> {
  const strings: string[] = [];
  let current: string[] = [];
  let inText = false;
  let inReading = false; // pronunciation written above East Asian text
  await readXml(
    xml,
    {
      open(name) {
        if (name === "si") current = [];
        else if (name === "rPh") inReading = true;
        else if (name === "t") inText = !inReading;
      },
      close(name) {
        if (name === "si") strings.push(cellLine(current.join("")));
        else if (name === "rPh") inReading = false;
        else if (name === "t") inText = false;
      },
      text(value) {
        if (inText) current.push(value);
      },
    },
    limits,
    deadline,
  );
  return strings;
}

/** "C12" is column 3. */
function columnOf(reference: string | undefined): number {
  let column = 0;
  for (const letter of (reference ?? "").slice(0, 3)) {
    const n = letter.charCodeAt(0) - 64;
    if (n < 1 || n > 26) break;
    column = column * 26 + n;
  }
  return column;
}

const MAX_GAP = 20; // empty cells kept between two filled ones, so columns stay in line without a far cell costing thousands of bars

type Workbook = { strings: string[]; styles: (NumberStyle | null)[]; from1904: boolean };

/** One sheet, a line per row with " | " between the cells. Returns "" for a sheet with nothing in it. */
async function sheetText(xml: Buffer, book: Workbook, budget: { left: number }, limits: OfficeLimits, deadline: number): Promise<string> {
  const out: string[] = [];
  let column = 0;
  let last = 0; // the last filled column of this row
  let type = "";
  let style = 0;
  let value: string[] = [];
  let formula: string[] = [];
  let reading: "value" | "formula" | null = null;
  let inReading = false;

  const add = (text: string) => {
    out.push(text.slice(0, budget.left));
    budget.left -= text.length;
    if (budget.left <= 0) throw new Enough();
  };
  const cellText = (): string => {
    const raw = value.join("");
    // A formula saved without its result shows as the formula. With type "str" the result is there: an empty text.
    if (raw === "") return type !== "str" && formula.length > 0 ? `=${cellLine(formula.join(""))}` : "";
    if (type === "s") {
      const shared = book.strings[Number(raw)];
      if (shared === undefined) throw broken("a cell points to text that is not in the file");
      return shared;
    }
    if (type === "b") return raw.trim() === "1" ? "TRUE" : "FALSE";
    if (type === "" || type === "n") return numberText(raw, book.styles[style], book.from1904);
    return cellLine(raw);
  };

  try {
    await readXml(
      xml,
      {
        open(name, tag) {
          if (name === "row") column = last = 0;
          else if (name === "c") {
            column = columnOf(attr(tag, "r")) || column + 1;
            type = attr(tag, "t") ?? "";
            style = Number(attr(tag, "s") ?? 0);
            value = [];
            formula = [];
          } else if (name === "rPh") inReading = true;
          else if (name === "v" || (name === "t" && !inReading)) reading = "value";
          else if (name === "f") reading = "formula";
        },
        close(name) {
          if (name === "v" || name === "t" || name === "f") reading = null;
          else if (name === "rPh") inReading = false;
          else if (name === "c") {
            const text = cellText();
            if (text === "") return;
            const gap = column - last - (last === 0 ? 1 : 0);
            add(" | ".repeat(gap > MAX_GAP ? 1 : Math.max(gap, 0)) + text);
            last = column;
          } else if (name === "row" && last > 0) add("\n");
        },
        text(text) {
          if (reading === "value") value.push(text);
          else if (reading === "formula") formula.push(text);
        },
      },
      limits,
      deadline,
    );
  } catch (error) {
    if (!(error instanceof Enough)) throw error;
  }
  return out.join("").trimEnd();
}

async function readXlsx(pkg: OfficePackage, main: string, limits: OfficeLimits, deadline: number): Promise<{ text: string; cut: boolean }> {
  const relations = await relationsOf(pkg, main, limits, deadline);
  const sheets: { name: string; id: string }[] = [];
  const book: Workbook = { strings: [], styles: [], from1904: false };
  await readXml(
    await pkg.read(main),
    {
      open(name, tag) {
        if (name === "sheet") sheets.push({ name: cellLine(attr(tag, "name") ?? ""), id: attr(tag, "id") ?? "" });
        else if (name === "workbookPr") book.from1904 = ["1", "true"].includes(attr(tag, "date1904") ?? "");
      },
      close() {},
    },
    limits,
    deadline,
  );
  for (const { type, target } of relations.values()) {
    if (type === "sharedStrings") book.strings = await readSharedStrings(await pkg.read(target), limits, deadline);
    else if (type === "styles") book.styles = await readStyles(await pkg.read(target), limits, deadline);
  }

  const budget = { left: limits.textChars };
  const parts: string[] = [];
  for (const sheet of sheets) {
    const relation = relations.get(sheet.id);
    if (!relation) throw broken("a sheet is missing");
    if (relation.type !== "worksheet") continue; // a sheet that is only a chart
    if (budget.left <= 0) break;
    const text = await sheetText(await pkg.read(relation.target), book, budget, limits, deadline);
    if (text) parts.push(`Sheet: ${sheet.name}\n${text}`);
  }
  return { text: parts.join("\n\n"), cut: budget.left <= 0 };
}

// ─── Entry point ────────────────────────────────────────────────────────────

/** The text of a Word or Excel file; "" when the file is sound but holds none. Throws OfficeTextError when it cannot be read. */
export async function extractOfficeText(file: Buffer, kind: OfficeKind, overrides: Partial<OfficeLimits> = {}): Promise<{ text: string; cut: boolean }> {
  const limits = { ...OFFICE_LIMITS, ...overrides };
  const deadline = Date.now() + limits.ms;
  const pkg = new OfficePackage(file, limits);
  let main = kind === "docx" ? "word/document.xml" : "xl/workbook.xml";
  for (const { type, target } of (await relationsOf(pkg, "", limits, deadline)).values()) if (type === "officeDocument") main = target;
  const { text, cut } = kind === "docx" ? await readDocx(pkg, main, limits, deadline) : await readXlsx(pkg, main, limits, deadline);
  return { text: cut ? `${text}\n${CUT_NOTE}` : text, cut };
}
