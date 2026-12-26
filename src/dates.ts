/**
 * Days as people say them. A model handed a bare timestamp guesses its weekday,
 * so every slot it sees and every booking it reads back names the day, and what
 * it tells a prospect is checked against the calendar before it is sent.
 * Times are UTC, as the calendar's are.
 */
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export const weekdayOf = (iso: string): string => WEEKDAYS[new Date(iso).getUTCDay()] ?? "";

/** "Thursday 7 January, 14:00 UTC"; empty for what is not a time. */
export function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${d.toISOString().slice(11, 16)} UTC`;
}

/** A slot with its day beside it. */
export function withDay(slot: string): string {
  const label = dayLabel(slot);
  return label ? `${slot} (${label})` : slot;
}

/** The slot alone, however much of the line it was read from came with it. */
export const bareSlot = (text: string): string => text.replace(/\s*\([^()]*\)\s*$/, "").trim();

const DAY = `(${WEEKDAYS.join("|")})`;
const MONTH = `(${MONTHS.map((m) => `${m.slice(0, 3)}(?:${m.slice(3)})?`).join("|")})`;
const DAY_FIRST = new RegExp(`\\b${DAY},?\\s+(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b`, "gi");
const MONTH_FIRST = new RegExp(`\\b${DAY},?\\s+${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, "gi");

/** What a text says about days that the calendar does not bear out: a weekday beside another day's date, or a call booked for a day the text never names. */
export function wrongDays(text: string, nowIso: string, bookedSlot?: string): string[] {
  const out: string[] = [];
  const now = Date.parse(nowIso);
  const check = (said: string, day: string, date: number, month: string): void => {
    const m = MONTHS.findIndex((x) => x.slice(0, 3).toLowerCase() === month.slice(0, 3).toLowerCase());
    const year = new Date(now).getUTCFullYear();
    // the year is the one that puts the date nearest to today
    const when = [year - 1, year, year + 1].map((y) => Date.UTC(y, m, date)).sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0]!;
    const real = WEEKDAYS[new Date(when).getUTCDay()]!;
    if (real.toLowerCase() !== day.toLowerCase()) out.push(`"${said}" is a ${real}`);
  };
  for (const x of text.matchAll(DAY_FIRST)) check(x[0], x[1]!, Number(x[2]), x[3]!);
  for (const x of text.matchAll(MONTH_FIRST)) check(x[0], x[1]!, Number(x[3]), x[2]!);
  if (bookedSlot && dayLabel(bookedSlot)) {
    const named = [...text.matchAll(new RegExp(`\\b${DAY}\\b`, "gi"))].map((x) => x[1]!.toLowerCase());
    const real = weekdayOf(bookedSlot);
    if (named.length > 0 && !named.includes(real.toLowerCase())) out.push(`the call is booked for ${dayLabel(bookedSlot)}, and the text names only another day`);
  }
  return out;
}
