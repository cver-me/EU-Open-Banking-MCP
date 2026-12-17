// ISO calendar-date arithmetic (YYYY-MM-DD), in UTC so results never depend on the runtime's zone.

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function differenceInDays(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from);
}

/** Days since 1970-01-01: dates one day apart are numbers one apart. */
export function dayNumber(date: string): number {
  return Date.parse(`${date}T00:00:00.000Z`) / 86_400_000;
}

/** Today's date in UTC, or the date of `now` (milliseconds since the epoch). */
export function todayIsoDate(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function earlierDate(first: string, second: string): string {
  return first < second ? first : second;
}

export function laterDate(first: string, second: string): string {
  return first > second ? first : second;
}
