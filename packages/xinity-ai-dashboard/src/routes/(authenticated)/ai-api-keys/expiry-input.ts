export const PAST_EXPIRY = "An expiry must lie in the future";

export function toDateTimeLocal(date: Date): string {
  const offsetMs = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

export function futureExpiry(dateTimeLocal: string): Date | null {
  const expiresAt = new Date(dateTimeLocal);
  return expiresAt.getTime() > Date.now() ? expiresAt : null;
}
