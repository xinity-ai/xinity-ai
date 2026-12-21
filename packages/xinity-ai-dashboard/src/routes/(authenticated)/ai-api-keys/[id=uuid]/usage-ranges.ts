export type UsageRange = { days: number; label: string };

export const DEFAULT_USAGE_RANGE: UsageRange = { days: 30, label: "30 days" };

export const USAGE_RANGES: UsageRange[] = [
  { days: 7, label: "7 days" },
  DEFAULT_USAGE_RANGE,
  { days: 90, label: "90 days" },
  { days: 365, label: "1 year" },
];
