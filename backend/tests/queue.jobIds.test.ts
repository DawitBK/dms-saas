/**
 * BullMQ refuses a job id with ":" in it ("Custom Id cannot contain :"). The queues are stand-ins in the other tests, so an id like
 * `<version>:summarize` passed them all and then failed the text reading of every uploaded file once an AI provider was configured.
 */
import fs from "node:fs";
import path from "node:path";

const JOB_ID = /jobId:\s*(`[^`]*`|"[^"\n]*"|'[^'\n]*')/g;

const sources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sources(full) : full.endsWith(".ts") ? [full] : [];
  });

describe("queue job ids written in the code", () => {
  it("hold no colon", () => {
    const ids = sources(path.join(__dirname, "..", "src")).flatMap((file) =>
      [...fs.readFileSync(file, "utf8").matchAll(JOB_ID)].map((m) => ({ file: path.basename(file), id: m[1]! })),
    );
    expect(ids.length).toBeGreaterThan(3);
    expect(ids.filter(({ id }) => id.replace(/\$\{[^}]*\}/g, "").includes(":"))).toEqual([]);
  });
});
