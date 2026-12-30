// Word and Excel text extraction. Every file here is made up in the test: real ones by the `docx` and `exceljs` libraries, hostile ones by the
// small ZIP writer below, which can also write a ZIP that lies about itself.
import zlib from "node:zlib";
import { Document, Footer, Header, Packer, Paragraph, Table, TableCell, TableRow, TextRun } from "docx";
import ExcelJS from "exceljs";
import { CUT_NOTE, extractOfficeText, OFFICE_MIME, officeKindOf } from "../src/modules/documents/officeText.js";

type Part = { name: string; data: string | Buffer; claimedSize?: number; flags?: number; store?: boolean };

function zip(parts: Part[], comment = ""): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name);
    const data = Buffer.from(part.data as string);
    const packed = part.store ? data : zlib.deflateRawSync(data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(part.flags ?? 0, 2);
    common.writeUInt16LE(part.store ? 0 : 8, 4);
    common.writeUInt32LE(zlib.crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(part.claimedSize ?? data.length, 18);
    common.writeUInt16LE(name.length, 22);
    files.push(Buffer.from("PK\x03\x04", "latin1"), common, name, packed);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from("PK\x01\x02\x14\x00", "latin1"), common, tail, name);
    offset += 30 + name.length + packed.length;
  }
  const listing = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(listing.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...files, listing, end, Buffer.from(comment)]);
}

const rels = (...items: [id: string, type: string, target: string, mode?: string][]) =>
  `<Relationships>${items.map(([id, type, target, mode]) => `<Relationship Id="${id}" Type="http://x/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ""}/>`).join("")}</Relationships>`;
const wordXml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="w" xmlns:mc="mc"><w:body>${body}</w:body></w:document>`;
const para = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const word = (body: string, more: Part[] = []) => zip([{ name: "word/document.xml", data: wordXml(body) }, ...more]);
const book = (sheet: string, more: Part[] = [], extraRels: [string, string, string][] = [], workbookPr = "") =>
  zip([
    { name: "xl/workbook.xml", data: `<workbook xmlns:r="r">${workbookPr}<sheets><sheet name="Stock" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: rels(["rId1", "worksheet", "worksheets/sheet1.xml"], ...extraRels) },
    { name: "xl/worksheets/sheet1.xml", data: `<worksheet><sheetData>${sheet}</sheetData></worksheet>` },
    ...more,
  ]);
const problem = (name: string) => expect.objectContaining({ name: "OfficeTextError", problem: name });

const AMHARIC = "የሰነድ አስተዳደር ሥርዓት፡ ውል ቁጥር ፲፪።";

describe("Word", () => {
  it("reads paragraphs, tables, headers and footers, and keeps Amharic exactly", async () => {
    const cell = (text: string) => new TableCell({ children: [new Paragraph(text)] });
    const file = await Packer.toBuffer(
      new Document({
        sections: [
          {
            headers: { default: new Header({ children: [new Paragraph("Sample Company")] }) },
            footers: { default: new Footer({ children: [new Paragraph("Page footer")] }) },
            children: [
              new Paragraph({ children: [new TextRun("Con"), new TextRun({ text: "tract", bold: true }), new TextRun(" terms & notes")] }),
              new Paragraph(AMHARIC),
              new Table({ rows: [new TableRow({ children: [cell("Item"), cell("Price")] }), new TableRow({ children: [cell("ስንዴ"), cell("1,200")] })] }),
              new Paragraph("After the table"),
            ],
          },
        ],
      }),
    );
    const { text, cut } = await extractOfficeText(file, "docx");
    expect(cut).toBe(false);
    expect(text).toBe(
      ["Contract terms & notes", AMHARIC, "Item | Price", "ስንዴ | 1,200", "After the table", "", "Header:", "Sample Company", "", "Footer:", "Page footer"].join("\n"),
    );
  });

  it("leaves out deleted text, field codes, layout tabs and the second copy of a text box", async () => {
    const { text } = await extractOfficeText(
      word(
        `${para("First")}<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t>Kept</w:t><w:tab/><w:t>words</w:t></w:r>` +
          `<w:del><w:r><w:delText>removed</w:delText></w:r></w:del><w:moveFrom><w:r><w:t>moved away</w:t></w:r></w:moveFrom><w:r><w:instrText>PAGE</w:instrText></w:r></w:p>` +
          `<mc:AlternateContent><mc:Choice>${para("box")}</mc:Choice><mc:Fallback>${para("box")}</mc:Fallback></mc:AlternateContent>`,
      ),
      "docx",
    );
    expect(text).toBe("First\nKept\twords\nbox");
  });

  it("puts a table inside a cell on the line of its row", async () => {
    const inner = `<w:tbl><w:tr><w:tc>${para("a")}</w:tc><w:tc>${para("b")}</w:tc></w:tr></w:tbl>`;
    const { text } = await extractOfficeText(word(`<w:tbl><w:tr><w:tc>${para("x")}${inner}</w:tc><w:tc>${para("y")}${para("z")}</w:tc></w:tr></w:tbl>${para("end")}`), "docx");
    expect(text).toBe("x a | b | y z\nend");
  });

  it("reads UTF-16 parts, a main part under another name, and a ZIP with a comment", async () => {
    const xml = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(wordXml(para(AMHARIC)).replace("UTF-8", "UTF-16"), "utf16le")]);
    const file = zip([{ name: "_rels/.rels", data: rels(["r1", "officeDocument", "/Word/Other.xml"]) }, { name: "word\\other.xml", data: xml }], "a comment ".repeat(30));
    expect((await extractOfficeText(file, "docx")).text).toBe(AMHARIC);
  });

  it("returns an empty text for a sound document without any", async () => {
    const { text } = await extractOfficeText(await Packer.toBuffer(new Document({ sections: [{ children: [] }] })), "docx");
    expect(text).toBe("");
  });

  it("does not follow a link to something outside the file", async () => {
    const file = word(para("inside"), [
      { name: "word/_rels/document.xml.rels", data: rels(["r1", "header", "http://127.0.0.1:9/header.xml", "External"], ["r2", "attachedTemplate", "file:///etc/passwd", "External"]) },
    ]);
    expect((await extractOfficeText(file, "docx")).text).toBe("inside");
  });

  it("cuts very long text and says so", async () => {
    const long = await extractOfficeText(word(para("word ".repeat(100)).repeat(10)), "docx", { textChars: 1200 });
    expect(long.cut).toBe(true);
    expect(long.text.endsWith(`\n${CUT_NOTE}`)).toBe(true);
    expect(long.text.length).toBeLessThanOrEqual(1200 + CUT_NOTE.length + 1);
    const inTable = await extractOfficeText(word(`<w:tbl><w:tr><w:tc>${para("first")}</w:tc><w:tc>${para("long ".repeat(100))}</w:tc></w:tr></w:tbl>`), "docx", { textChars: 50 });
    expect(inTable.text).toMatch(/^first \| long long/);
    expect(inTable.cut).toBe(true);
  });
});

describe("Excel", () => {
  it("reads every sheet with its name, a line per row, and keeps Amharic exactly", async () => {
    const wb = new ExcelJS.Workbook();
    const stock = wb.addWorksheet("Stock");
    stock.addRow(["Item", "Qty", "Received", "Share", "Total", "Checked"]);
    stock.addRow([AMHARIC, 12.5, new Date(Date.UTC(2026, 11, 29)), 0.15, { formula: "B2*2", result: 25 }, true]);
    stock.getCell("C2").numFmt = "dd/mm/yyyy";
    stock.getCell("D2").numFmt = "0%";
    stock.addRow([]);
    stock.addRow([null, null, "third column"]);
    wb.addWorksheet("Empty");
    wb.addWorksheet("ዋጋ").addRow(["two\nlines", { richText: [{ text: "ri" }, { text: "ch", font: { bold: true } }] }]);
    const { text, cut } = await extractOfficeText(Buffer.from(await wb.xlsx.writeBuffer()), "xlsx");
    expect(cut).toBe(false);
    expect(text).toBe(
      ["Sheet: Stock", "Item | Qty | Received | Share | Total | Checked", `${AMHARIC} | 12.5 | 2026-12-29 | 15% | 25 | TRUE`, " |  | third column", "", "Sheet: ዋጋ", "two lines | rich"].join("\n"),
    );
  });

  it("returns an empty text for a workbook without any cell filled", async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("One");
    expect((await extractOfficeText(Buffer.from(await wb.xlsx.writeBuffer()), "xlsx")).text).toBe("");
  });

  it("reads inline text, errors, results and formulas saved without a result", async () => {
    const { text } = await extractOfficeText(
      book(
        `<row><c t="inlineStr"><is><t>in</t><t>line</t><rPh><t>sound</t></rPh></is></c><c t="str"><f>A1</f><v>text</v></c><c t="e"><v>#REF!</v></c>` +
          `<c><f>SUM(A1:A9)</f></c><c><f>B1*2</f><v/></c><c t="str"><f>IF(1,"")</f><v></v></c><c><v>1.1000000000000001</v></c><c><v>123456789012345</v></c></row>`,
      ),
      "xlsx",
    );
    expect(text).toBe("Sheet: Stock\ninline | text | #REF! | =SUM(A1:A9) | =B1*2 |  | 1.1 | 123456789012345");
  });

  it("reads dates, times and lengths of time, also in a workbook that counts from 1904", async () => {
    const styles: Part = {
      name: "xl/styles.xml",
      data:
        `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="[$-409]d\\-mmm\\-yy;@"/><numFmt numFmtId="165" formatCode="0.00&quot; days&quot;"/><numFmt numFmtId="166" formatCode="[h]:mm"/></numFmts>` +
        `<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="166"/><xf numFmtId="22"/><xf numFmtId="20"/></cellXfs></styleSheet>`,
    };
    const cells = `<row><c s="1"><v>46385</v></c><c s="2"><v>3.5</v></c><c s="3"><v>1.5</v></c><c s="4"><v>46385.604166666664</v></c><c s="5"><v>0.25</v></c><c s="0"><v>46385</v></c><c s="1"><v>1</v></c></row>`;
    const file = (pr: string) => book(cells, [styles], [["rId2", "styles", "styles.xml"]], pr);
    expect((await extractOfficeText(file(""), "xlsx")).text).toBe("Sheet: Stock\n2026-12-29 | 3.5 | 36:00 | 2026-12-29 14:30 | 06:00 | 46385 | 1900-01-01");
    expect((await extractOfficeText(file(`<workbookPr date1904="1"/>`), "xlsx")).text).toContain("2030-12-30 |");
  });

  it("does not turn a cell far to the right into thousands of separators", async () => {
    const { text } = await extractOfficeText(book(`<row><c r="A1"><v>1</v></c><c r="XFD1"><v>2</v></c></row>`), "xlsx");
    expect(text).toBe("Sheet: Stock\n1 | 2");
  });

  it("one long text used by many cells stops at the text limit", async () => {
    const strings: Part = { name: "xl/sharedStrings.xml", data: `<sst><si><t>${"x".repeat(30_000)}</t></si></sst>` };
    const file = book(`<row>${`<c t="s"><v>0</v></c>`.repeat(16_000)}</row>`.repeat(20), [strings], [["rId2", "sharedStrings", "sharedStrings.xml"]]);
    expect(file.length).toBeLessThan(50_000);
    const { text, cut } = await extractOfficeText(file, "xlsx");
    expect(cut).toBe(true);
    expect(text.length).toBeLessThan(1_000_200);
  });

  it("refuses a workbook whose cell or sheet points to something that is not there", async () => {
    await expect(extractOfficeText(book(`<row><c t="s"><v>7</v></c></row>`), "xlsx")).rejects.toEqual(problem("broken"));
    const noSheet = zip([{ name: "xl/workbook.xml", data: `<workbook><sheets><sheet name="A" r:id="rId9"/></sheets></workbook>` }]);
    await expect(extractOfficeText(noSheet, "xlsx")).rejects.toEqual(problem("broken"));
  });
});

describe("files that cannot be read", () => {
  it("an empty file, a cut-off file, changed bytes, a plain ZIP and other bytes are broken", async () => {
    const good = word(para("text ".repeat(500)));
    const changed = Buffer.from(good);
    changed[60] ^= 0xff;
    const stored = word("");
    const swapped = zip([{ name: "word/document.xml", data: wordXml(para("stored")), store: true }]);
    swapped[swapped.indexOf("stored")] = 0x53;
    for (const bad of [Buffer.alloc(0), good.subarray(0, good.length - 30), good.subarray(200), changed, swapped, zip([{ name: "readme.txt", data: "hi" }]), Buffer.from("not a zip at all, only text")]) {
      await expect(extractOfficeText(bad, "docx")).rejects.toEqual(problem("broken"));
    }
    expect((await extractOfficeText(stored, "docx")).text).toBe("");
  });

  it("damaged XML gives no text at all, not the first half of it", async () => {
    const file = zip([{ name: "word/document.xml", data: `<w:document><w:body>${para("first")}<w:p>` }]);
    await expect(extractOfficeText(file, "docx")).rejects.toEqual(problem("broken"));
    const badBytes = zip([{ name: "word/document.xml", data: Buffer.concat([Buffer.from("<w:t>"), Buffer.from([0xc3, 0x28]), Buffer.from("</w:t>")]) }]);
    await expect(extractOfficeText(badBytes, "docx")).rejects.toEqual(problem("broken"));
  });

  it("a ZIP bomb is refused by the size it claims, and one that lies about its size is stopped while unpacking", async () => {
    const huge = Buffer.alloc(70 * 1024 * 1024, 0x20);
    await expect(extractOfficeText(zip([{ name: "word/document.xml", data: huge }]), "docx")).rejects.toEqual(problem("too_large"));
    const before = process.memoryUsage().arrayBuffers;
    await expect(extractOfficeText(zip([{ name: "word/document.xml", data: huge, claimedSize: 100 }]), "docx")).rejects.toEqual(problem("broken"));
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(huge.length / 2);
  });

  it("many parts that are each small enough still stop at the total", async () => {
    const parts = Array.from({ length: 5 }, (_, i) => ({ name: `word/header${i}.xml`, data: wordXml(para("x".repeat(1000))) }));
    const file = word(para("body"), [...parts, { name: "word/_rels/document.xml.rels", data: rels(...parts.map((p, i): [string, string, string] => [`r${i}`, "header", p.name.slice(5)])) }]);
    await expect(extractOfficeText(file, "docx", { totalBytes: 4000 })).rejects.toEqual(problem("too_large"));
  });

  it("refuses entity tricks, endless nesting, endless attributes, too many parts and parts with one name", async () => {
    const entities = `<!DOCTYPE a [<!ENTITY x "xxxx"><!ENTITY y "&x;&x;">]><w:document><w:t>&y;</w:t></w:document>`;
    await expect(extractOfficeText(zip([{ name: "word/document.xml", data: entities }]), "docx")).rejects.toEqual(problem("broken"));
    await expect(extractOfficeText(zip([{ name: "word/document.xml", data: `<!DOCTYPE a>${wordXml(para("x"))}`.replace(/(<!DOCTYPE a>)(<\?xml.*?\?>)/, "$2$1") }]), "docx")).rejects.toThrow("document type");
    await expect(extractOfficeText(word("<a>".repeat(200_000)), "docx")).rejects.toThrow("nested too deeply");
    await expect(extractOfficeText(word(`<a ${Array.from({ length: 2000 }, (_, i) => `b${i}=""`).join(" ")}/>`), "docx")).rejects.toThrow("too many attributes");
    await expect(extractOfficeText(word("", [{ name: "a", data: "" }, { name: "b", data: "" }]), "docx", { entries: 2 })).rejects.toEqual(problem("too_large"));
    await expect(extractOfficeText(word(para("one"), [{ name: "WORD/document.xml", data: wordXml(para("two")) }]), "docx")).rejects.toThrow("twice");
  });

  it("a password-protected part and a file that takes too long are named as such", async () => {
    await expect(extractOfficeText(zip([{ name: "word/document.xml", data: wordXml(""), flags: 1 }]), "docx")).rejects.toEqual(problem("encrypted"));
    await expect(extractOfficeText(word(para("x")), "docx", { ms: -1 })).rejects.toEqual(problem("too_slow"));
  });
});

describe("which files are read this way", () => {
  it("trusts the bytes first, and the declared type or name only for an unnamed ZIP", () => {
    expect(officeKindOf(OFFICE_MIME.xlsx, OFFICE_MIME.docx, "a.docx")).toBe("xlsx");
    expect(officeKindOf("application/zip", OFFICE_MIME.docx, "a")).toBe("docx");
    expect(officeKindOf("application/zip", "application/octet-stream", "Prices.XLSX")).toBe("xlsx");
    expect(officeKindOf("application/zip", "application/zip", "files.zip")).toBeNull();
    expect(officeKindOf("application/x-cfb", OFFICE_MIME.docx, "locked.docx")).toBeNull();
    expect(officeKindOf("application/vnd.openxmlformats-officedocument.presentationml.presentation", null, "a.pptx")).toBeNull();
  });
});
