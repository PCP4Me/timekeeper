/** Billing math. Money is integer cents, time is integer minutes. */

/** Round minutes up to the billing increment (1 = exact, 6 = tenth, 15 = quarter hour). */
export function roundUpMinutes(minutes: number, increment: number): number {
  if (increment <= 1) return minutes;
  return Math.ceil(minutes / increment) * increment;
}

/** Hours to two decimals as a number. */
export function hours(minutes: number): number {
  return Math.round((minutes / 60) * 100) / 100;
}

/** Amount in cents for minutes at an hourly rate in cents. */
export function amountCents(minutes: number, rateCents: number): number {
  return Math.round((minutes * rateCents) / 60);
}

export function dollars(cents: number): string {
  return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

/**
 * Client-facing amount for billed minutes. Like MinuteDock, the QuickBooks line carries the
 * exact hours (e.g. 0.4166667) so amount = quantity x rate to the cent.
 */
export function billAmountCents(billedMinutes: number, rateCents: number): number {
  return amountCents(billedMinutes, rateCents);
}

/** Quantity for a QuickBooks line: hours to 7 decimals, the precision QuickBooks keeps. */
export function qboQty(minutes: number): number {
  return Math.round((minutes / 60) * 1e7) / 1e7;
}
