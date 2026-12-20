import type { ApiKeyDto } from "$lib/orpc/dtos/api-key.dto";
import type { BadgeVariant } from "$lib/components/ui/badge";
import { humanDateShort } from "$lib/util";

export type KeyBadge = { label: string; variant: BadgeVariant; class: string };

type BadgedKey = Pick<ApiKeyDto, "enabled" | "collectData" | "enforceCollectData" | "expiresAt">;

const ACTIVE: KeyBadge = { label: "Active", variant: "default", class: "bg-success/15 text-success hover:bg-success/15" };
const INACTIVE: KeyBadge = { label: "Inactive", variant: "destructive", class: "bg-destructive/15 text-destructive hover:bg-destructive/15" };
const EXPIRED: KeyBadge = { ...INACTIVE, label: "Expired" };

function neutral(label: string): KeyBadge {
  return { label, variant: "outline", class: "text-muted-foreground" };
}

const LOGGING_BADGES: Record<`${boolean}:${boolean}`, string | null> = {
  "false:true": null,
  "false:false": "No Logging",
  "true:true": "Always Logged",
  "true:false": "Never Logged",
};

function expiryBadge(expiresAt: Date | null, now: number): KeyBadge | null {
  if (!expiresAt) {
    return null;
  }
  return expiresAt.getTime() <= now ? EXPIRED : neutral(`Expires ${humanDateShort(expiresAt)}`);
}

export function keyBadges(key: BadgedKey, now = Date.now()): KeyBadge[] {
  const loggingBadge = LOGGING_BADGES[`${key.enforceCollectData}:${key.collectData}`];
  return [
    key.enabled ? ACTIVE : INACTIVE,
    expiryBadge(key.expiresAt, now),
    loggingBadge ? neutral(loggingBadge) : null,
  ].filter((badge) => badge !== null);
}
