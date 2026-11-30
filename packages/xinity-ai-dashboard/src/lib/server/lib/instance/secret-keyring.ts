import { createSecretKeyring, type SecretKeyring } from "common-env";
import { config } from "$lib/server/config";

let keyring: SecretKeyring | undefined;

/** Built on first use: at module scope this would run during the CLI's build-time router import. */
export function secretKeyring(): SecretKeyring {
  keyring ??= createSecretKeyring({ current: config.secretKey, previous: config.previousSecretKey });
  return keyring;
}
