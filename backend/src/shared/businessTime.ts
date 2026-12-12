// The business zone (env BUSINESS_TIMEZONE, default Etc/GMT-3) is the zone every date printed or compared as "today" is read in.
//
// Why it exists: `new Date().toISOString().slice(0, 10)` is the UTC date. Example City is UTC+3, so for the three hours after local midnight
// (00:00-03:00) it names YESTERDAY: a letter approved at 01:30 on the 9th printed "Date: ...-08", the overdue test and the dashboard's
// default range ended a day early. A calendar date typed by a person (a due date, a received date) is already a plain YYYY-MM-DD and must
// NOT go through these helpers; only an INSTANT (now, an approval time, a stamp time) is converted.
import { config } from "../config/env.js";

type Parts = { year: string; month: string; day: string; hour: string; minute: string };

const formatters = new Map<string, Intl.DateTimeFormat>();

function partsOf(date: Date, timeZone: string): Parts {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, formatter);
  }
  const out: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) out[part.type] = part.value;
  return out as unknown as Parts;
}

/** True when the name is a zone this runtime knows (an IANA name such as Etc/GMT-3). */
export function isValidTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The calendar date of an instant in the business zone, YYYY-MM-DD. */
export function businessDate(date: Date = new Date(), timeZone: string = config.BUSINESS_TIMEZONE): string {
  const p = partsOf(date, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** The hour of an instant on the business clock, 0-23. */
export function businessHour(date: Date = new Date(), timeZone: string = config.BUSINESS_TIMEZONE): number {
  return Number(partsOf(date, timeZone).hour);
}

/** The weekday of an instant in the business zone, ISO numbering: 1 = Monday ... 7 = Sunday. */
export function businessIsoWeekday(date: Date = new Date(), timeZone: string = config.BUSINESS_TIMEZONE): number {
  const [y, m, d] = businessDate(date, timeZone).split("-").map(Number);
  const js = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday ... 6 = Saturday, of the business-zone calendar date
  return js === 0 ? 7 : js;
}

/** The same date as YYYYMMDD (used inside generated names). */
export function businessDateKey(date: Date = new Date(), timeZone: string = config.BUSINESS_TIMEZONE): string {
  return businessDate(date, timeZone).replaceAll("-", "");
}

/** Date and wall-clock time of an instant in the business zone, "YYYY-MM-DD HH:mm". */
export function businessDateTime(date: Date = new Date(), timeZone: string = config.BUSINESS_TIMEZONE): string {
  const p = partsOf(date, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
