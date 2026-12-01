/**
 * The monthly try-on allowance follows the calendar month in Bangladesh. Bangladesh is UTC+6 all year (no daylight
 * saving), so a month starts at 18:00 UTC on the last day of the month before.
 */
const BANGLADESH_OFFSET_MS = 6 * 60 * 60 * 1000;

/** The month a moment belongs to, as "YYYY-MM". These strings sort in time order. */
export function billingMonth(timestamp: number = Date.now()): string {
  return new Date(timestamp + BANGLADESH_OFFSET_MS).toISOString().slice(0, 7);
}
