export const EGRESS_MODES = ["off", "allowlist", "any"] as const;
export type EgressMode = (typeof EGRESS_MODES)[number];

export type EgressPolicy =
  | { mode: "off" }
  | { mode: "allowlist"; origins: string[] }
  | { mode: "any" };

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

const EGRESS_CHECKS: { [M in EgressMode]: (policy: Extract<EgressPolicy, { mode: M }>, origin: string) => boolean } = {
  off: () => false,
  allowlist: (policy, origin) => policy.origins.some((allowed) => originOf(allowed) === origin),
  any: () => true,
};

/** Whether the policy lets requests leave the instance for this URL. Allowlist entries match by exact origin. */
export function egressAllowed(policy: EgressPolicy, url: string): boolean {
  const origin = originOf(url);
  if (origin === undefined || origin === "null") {
    return false;
  }
  return (EGRESS_CHECKS[policy.mode] as (policy: EgressPolicy, origin: string) => boolean)(policy, origin);
}
