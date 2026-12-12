// The business zone, not UTC, decides which calendar day an instant belongs to (found 2026-12-08 while applying the GMS timezone fix on every
// system: a letter approved at 01:30 Addis time printed the previous day's date, because the date was cut from the UTC ISO string).
import { describe, expect, it } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";
import { businessDate, businessDateKey, businessDateTime, isValidTimeZone } from "../src/shared/businessTime.js";

const ADDIS = "Etc/GMT-3"; // UTC+3, no daylight saving

describe("business date helpers", () => {
  it("names the Addis day for an instant that is still the previous day in UTC", () => {
    const afterMidnightInAddis = new Date("2026-12-08T22:30:00.000Z"); // 01:30 on the 9th in Addis
    expect(afterMidnightInAddis.toISOString().slice(0, 10)).toBe("2026-12-08"); // what the old code printed
    expect(businessDate(afterMidnightInAddis, ADDIS)).toBe("2026-12-09");
    expect(businessDateKey(afterMidnightInAddis, ADDIS)).toBe("20261209");
    expect(businessDateTime(afterMidnightInAddis, ADDIS)).toBe("2026-12-09 01:30");
  });

  it("agrees with UTC during the other twenty-one hours, and at the edges", () => {
    expect(businessDate(new Date("2026-12-08T12:00:00.000Z"), ADDIS)).toBe("2026-12-08");
    expect(businessDate(new Date("2026-12-08T20:59:59.000Z"), ADDIS)).toBe("2026-12-08");
    expect(businessDate(new Date("2026-12-08T21:00:00.000Z"), ADDIS)).toBe("2026-12-09");
  });

  it("is zone-driven: the same instant is a different day elsewhere, and midnight shows as 00, not 24", () => {
    const instant = new Date("2026-12-08T22:30:00.000Z");
    expect(businessDate(instant, "UTC")).toBe("2026-12-08");
    expect(businessDate(instant, "America/Los_Angeles")).toBe("2026-12-08");
    expect(businessDateTime(new Date("2026-12-08T21:00:00.000Z"), ADDIS)).toBe("2026-12-09 00:00");
  });

  it("uses BUSINESS_TIMEZONE from the configuration when no zone is given", () => {
    expect(businessDate(new Date("2026-12-08T22:30:00.000Z"))).toBe("2026-12-09"); // tests/setup-env.cjs leaves the Addis default
  });

  it("recognises real zone names only", () => {
    expect(isValidTimeZone("Etc/GMT-3")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });
});

describe("no user-visible date is cut from the UTC string any more", () => {
  const read = (file: string) => fs.readFileSync(path.join(__dirname, "../src", file), "utf8");
  it("the letter PDF, dispatch mail, overdue test, dashboard range, bundle and form names use the business date", () => {
    expect(read("modules/letters/letterPdf.ts")).not.toMatch(/(approvedAt|stampedAt)\.toISOString\(\)/);
    const letters = read("modules/letters/letters.service.ts");
    expect(letters).not.toMatch(/dateStr:\s*new Date\(\)\.toISOString/);
    expect(letters).not.toMatch(/\[Op\.lt\]:\s*new Date\(\)\.toISOString/);
    expect(read("modules/reports/dashboard.service.ts")).not.toMatch(/\?\?\s*new Date\(\)\.toISOString/);
    expect(read("modules/documents/documents.service.ts")).not.toMatch(/date\.toISOString\(\)\.slice\(0, 10\)\.replaceAll/);
    expect(read("modules/bundles/bundles.service.ts")).not.toMatch(/new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/);
    expect(read("modules/forms/forms.service.ts")).not.toMatch(/new Date\(\)\.toISOString\(\)\.slice\(0, 19\)/);
  });
  it("an invalid BUSINESS_TIMEZONE is refused when the configuration is read", () => {
    expect(read("config/env.ts")).toMatch(/BUSINESS_TIMEZONE: z\.string\(\)\.default\("Africa\/Addis_Ababa"\)\.refine/);
  });
});
