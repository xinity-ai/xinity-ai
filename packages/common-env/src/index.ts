/**
 * Zod `.meta()` marker for env vars that should be treated as secrets.
 * Used by the CLI to decide which values go into LoadCredential files
 * vs. the plain EnvironmentFile.
 *
 * Usage: `DB_CONNECTION_URL: z.url().meta(secret())`
 */
export function secret() {
  return { secret: true as const };
}

/**
 * Zod `.meta()` marker for env vars that are expert/advanced settings.
 * Fields without this marker are considered essential. Used by the CLI
 * and dashboard to separate basic setup from advanced tuning.
 *
 * Usage: `BACKEND_TIMEOUT_MS: z.coerce.number().meta(expert())`
 */
export function expert() {
  return { expert: true as const };
}

/**
 * Zod `.meta()` marker for env vars that should be forwarded to the client
 * via SvelteKit layout data. These fields are read on the server and passed
 * through as layout data, then made available via `getClientEnv()` in
 * Svelte components. Values must be safe to expose to the browser.
 *
 * Usage: `GATEWAY_URL: z.url().meta(clientPublic())`
 */
export function clientPublic() {
  return { public: true as const };
}

/** Zod `.meta()` marker for a risk the operator must weigh. Config surfaces show the text next to the key. */
export function warning(text: string) {
  return { warning: text };
}

/** POSIX-safe single-quote shell escape. Strings made of only `[A-Za-z0-9@%+=:,./_-]` are returned as-is. */
export function quoteShellArg(s: string): string {
  if (/^[A-Za-z0-9@%+=:,./_-]+$/.test(s)) {
    return s;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Join an argv array into a single shell-safe command string. */
export function quoteShellArgv(argv: string[]): string {
  return argv.map(quoteShellArg).join(" ");
}

export * from "./config/leaf-types";
export * from "./config/group";
export * from "./config/declaration";
export * from "./config/activation";
export * from "./config/resolve";
export * from "./config/delegation";
export * from "./config/dynamic-config";
export * from "./config/db-config-feed";
export * from "./config/derivation";
export * from "./config/shared-groups";
export * from "./config/analyze";
export * from "./deployment-settings";
export * from "./deployment-types";
export * from "./rollout-advance";
export * from "./external-deployment";
export * from "./egress-policy";
export * from "./metrics-auth";
export * from "./health";
export * from "./deprecations";
export * from "./metrics-format";
export * from "./process-metrics";
export * from "./http-metrics";
export * from "./serve";
export * from "./service-url";
export * from "./tether-protocol";
export * from "./content-hash";
export * from "./pino-like";
export * from "./secret-keyring";
export * from "./service-auth";
export * from "./node-identity";
export * from "./tensor-parallel";
export * from "./deployment-footprint";
export * from "./node-coupling";
export * from "./node-mesh";
