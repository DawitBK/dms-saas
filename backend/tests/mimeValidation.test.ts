// The upload byte check (validateUploadedFile). Most suites mock it; this one runs it, with only the signature sniffer replaced so each case says
// what the sniffer found. Added with mailbox intake, which files a saved e-mail (.eml) and found that neither .eml nor XML could be filed at all.

const mockDetect = jest.fn();
jest.mock("file-type", () => ({ fileTypeFromBuffer: mockDetect }));

import { looksLikeMailMessage, looksLikeXml, validateUploadedFile } from "../src/modules/documents/mimeValidation.js";

const message = (headers = "Received: from mail.example.test\r\nFrom: Acme <billing@acme.test>\r\nSubject: Invoice\r\n") => Buffer.from(`${headers}\r\nHello`);

beforeEach(() => {
  jest.clearAllMocks();
  mockDetect.mockResolvedValue(undefined);
});

const refusal = async (buffer: Buffer, name: string) => validateUploadedFile(buffer, name).then(() => null, (e: { code?: string; statusCode?: number }) => e);

describe("looksLikeMailMessage", () => {
  it("recognises a message by its header lines", () => {
    expect(looksLikeMailMessage(message())).toBe(true);
    expect(looksLikeMailMessage(Buffer.from("MIME-Version: 1.0\nContent-Type: text/plain\n\nhi"))).toBe(true);
  });
  it("refuses text with no header on its first line, an empty file, and binary content", () => {
    expect(looksLikeMailMessage(Buffer.from("Dear all,\r\nthe meeting moves.\r\n"))).toBe(false);
    expect(looksLikeMailMessage(Buffer.alloc(0))).toBe(false);
    expect(looksLikeMailMessage(Buffer.concat([Buffer.from("Subject: x\r\n"), Buffer.from([0, 1, 2, 3])]))).toBe(false);
  });
});

describe("looksLikeXml", () => {
  it("accepts XML with or without a declaration, with a byte-order mark or leading white space", () => {
    expect(looksLikeXml(Buffer.from("<root><a/></root>"))).toBe(true);
    expect(looksLikeXml(Buffer.from("  \r\n<?xml version=\"1.0\"?><a/>"))).toBe(true);
    expect(looksLikeXml(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("<a/>")]))).toBe(true);
  });
  it("refuses text that does not start with a tag, an empty file and binary content", () => {
    expect(looksLikeXml(Buffer.from("hello <a/>"))).toBe(false);
    expect(looksLikeXml(Buffer.alloc(0))).toBe(false);
    expect(looksLikeXml(Buffer.concat([Buffer.from("<"), Buffer.from([0, 0, 1])]))).toBe(false);
  });
});

describe("validateUploadedFile: formats with no byte signature", () => {
  it("accepts a saved e-mail that looks like one, and refuses a binary file renamed .eml", async () => {
    expect(await refusal(message(), "invoice.eml")).toBeNull();
    expect(await refusal(Buffer.from([0x4d, 0x5a, 0, 1, 2]), "invoice.eml")).toMatchObject({ code: "MIME_NOT_ALLOWED", statusCode: 415 });
    expect(await refusal(Buffer.from("just some words\r\n"), "invoice.eml")).toMatchObject({ code: "MIME_NOT_ALLOWED" });
  });
  it("accepts XML that has no declaration, and refuses non-XML named .xml", async () => {
    expect(await refusal(Buffer.from("<invoice><total>10</total></invoice>"), "invoice.xml")).toBeNull();
    expect(await refusal(Buffer.from("not xml at all"), "invoice.xml")).toMatchObject({ code: "MIME_NOT_ALLOWED" });
  });
  it("still accepts .txt and .csv, and still refuses an unknown extension it cannot recognise", async () => {
    expect(await refusal(Buffer.from("plain words"), "notes.txt")).toBeNull();
    expect(await refusal(Buffer.from("a,b\n1,2"), "table.csv")).toBeNull();
    expect(await refusal(Buffer.from("<a/>"), "thing.dat")).toMatchObject({ code: "MIME_NOT_ALLOWED" });
  });
  it("the e-mail and XML exceptions are for their own extensions only", async () => {
    expect(await refusal(message(), "invoice.dat")).toMatchObject({ code: "MIME_NOT_ALLOWED" });
    expect(await refusal(Buffer.from("<a/>"), "invoice.eml")).toMatchObject({ code: "MIME_NOT_ALLOWED" });
  });
});

describe("validateUploadedFile: formats the sniffer recognises", () => {
  it("accepts XML the sniffer calls application/xml (a file that starts with the declaration)", async () => {
    mockDetect.mockResolvedValue({ ext: "xml", mime: "application/xml" });
    expect(await refusal(Buffer.from("<?xml version=\"1.0\"?><a/>"), "invoice.xml")).toBeNull();
  });
  it("refuses a recognised type that is not on the list, and a blocked extension whatever the bytes", async () => {
    mockDetect.mockResolvedValue({ ext: "exe", mime: "application/x-msdownload" });
    expect(await refusal(Buffer.from("MZ"), "report.pdf")).toMatchObject({ code: "MIME_NOT_ALLOWED" });
    mockDetect.mockResolvedValue({ ext: "pdf", mime: "application/pdf" });
    expect(await refusal(Buffer.from("%PDF-1.4"), "setup.exe")).toMatchObject({ code: "MIME_NOT_ALLOWED" });
    expect(await refusal(Buffer.from("%PDF-1.4"), "report.pdf")).toBeNull();
  });
});
