const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_TERMINAL_RETENTION_DAYS = 7;

export function terminalRetentionMilliseconds(value) {
  const days = Number(value);
  const valid = Number.isInteger(days) && days >= 1 && days <= 365;
  return (valid ? days : DEFAULT_TERMINAL_RETENTION_DAYS) * DAY_MS;
}
