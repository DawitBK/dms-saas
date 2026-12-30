import express from "express";
import multer from "multer";
import request from "supertest";
import { bufferedUploadMiddleware } from "../src/shared/uploadMiddleware.js";

/** The real multer behind the upload wrapper: what every buffered upload route relies on. */
function app(maxBytes: number) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes } });
  const server = express();
  server.post("/u", bufferedUploadMiddleware(upload, "file", { fileTooLargeCode: "ERR-FILE-TOO-LARGE" }), (req, res) => {
    res.json({ name: req.file!.originalname, size: req.file!.size, sameBytes: req.file!.buffer.every((b) => b === 7), title: req.body.title });
  });
  return server;
}

describe("buffered multipart upload", () => {
  const body = Buffer.alloc(300 * 1024, 7);

  it("delivers the file and the text fields", async () => {
    const res = await request(app(1024 * 1024)).post("/u").field("title", "ውል 2026").attach("file", body, "contract.pdf");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: "contract.pdf", size: body.length, sameBytes: true, title: "ውል 2026" });
  });

  it("answers 413 with the endpoint's code for a file over the limit", async () => {
    const res = await request(app(1024)).post("/u").attach("file", body, "big.pdf");
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe("ERR-FILE-TOO-LARGE");
  });

  it("answers 400 for a file in a field the route does not take", async () => {
    const res = await request(app(1024 * 1024)).post("/u").attach("other", body, "x.pdf");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("ERR-UPLOAD-LIMIT_UNEXPECTED_FILE");
  });
});
