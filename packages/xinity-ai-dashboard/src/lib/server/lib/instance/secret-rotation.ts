import { createSecretKeyring, type SecretKeyring } from "common-env";
import { config } from "$lib/server/config";
import { rootLogger } from "$lib/server/logging";
import { resealDynamicConfig } from "../../../../routes/(authenticated)/instance-settings/configuration/dynamic-config";
import { resealCredentials } from "$lib/server/lib/deployments/external-credentials";

const log = rootLogger.child({ name: "secret-rotation" });

/** `unreadable` names the stored values no configured key could open. */
export type ResealOutcome = { resealed: number; unreadable: string[] };

type SealedSource = { name: string; reseal: (ring: SecretKeyring) => Promise<ResealOutcome> };

const SEALED_SOURCES: SealedSource[] = [
  { name: "dynamic configuration", reseal: resealDynamicConfig },
  { name: "external deployment credentials", reseal: resealCredentials },
];

/** Moves every stored secret onto XINITY_SECRET_KEY, so XINITY_SECRET_KEY_PREVIOUS can be removed afterwards. */
export async function resealUnderCurrentKey(): Promise<void> {
  if (config.previousSecretKey === undefined) {
    return;
  }
  const ring = createSecretKeyring({ current: config.secretKey, previous: config.previousSecretKey });

  for (const source of SEALED_SOURCES) {
    try {
      const { resealed, unreadable } = await source.reseal(ring);
      if (resealed > 0) {
        log.info({ source: source.name, resealed }, "Re-sealed stored secrets under the current XINITY_SECRET_KEY");
      }
      if (unreadable.length > 0) {
        log.error({ source: source.name, unreadable }, "Stored secrets sealed with neither XINITY_SECRET_KEY nor XINITY_SECRET_KEY_PREVIOUS stay as they are");
      }
    } catch (err) {
      log.error({ err, source: source.name }, "Failed to re-seal stored secrets, retrying on the next start");
    }
  }
}
