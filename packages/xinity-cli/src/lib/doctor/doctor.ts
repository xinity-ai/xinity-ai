import { GATEWAY_DEFAULT_PORT, type Component, ENV_DIR, SECRETS_DIR, INFOSERVER_DEFAULT_PORT, DASHBOARD_DEFAULT_PORT, DEFAULT_OLLAMA_URL, configuredVllmBackend, type VllmBackend } from "../core/component-meta.ts";
import { green, yellow, red, dim } from "picocolors";
import { readManifest, type ComponentEntry } from "../up/manifest.ts";
import { commandExistsOn, readSecrets, type Host } from "../core/host.ts";
import { hostOs } from "../core/platform.ts";
import { isOllamaRunning } from "../infra/ollama-setup.ts";
import { componentFields, categorizeFields, isRequired } from "../config/env-prompt.ts";
import { reachableLocalHost, type EnvField, type GroupMemberHealth, type InterconnectPort } from "common-env";
import { parseEnvString } from "../config/env-file.ts";
import { isServiceActiveOn, serviceManagerOf } from "../up/service-manager.ts";
import { collectRemoteState, createCachedHost } from "../remote/remote-probe.ts";
import {
  type CheckResult,
  checkPostgresAndMigrations, checkRedis, checkServiceHealth, checkHealthEndpoint, probeDaemonHealth, checkSmtp,
  checkInfoserverUrl, checkGatewayUrl, NO_COUPLING, type DaemonCoupling, readServiceDeprecations, serviceBaseUrl,
  fileExistsCheck, serviceActiveCheck, isLocalUrl,
} from "./doctor-probes.ts";

const UNIX_SOCKET_SKIP: CheckResult = { label: "Health endpoint", status: "skip", message: "Listens on a unix socket" };

export type DoctorSpinner = {
  message: (msg: string) => void;
  stop: () => void;
}

export type DoctorRunOptions = {
  /** Prompt for sudo when permission is denied instead of silently skipping. */
  interactive?: boolean;
  spinner?: DoctorSpinner;
  host: Host;
}

export type ComponentReport = {
  component: string;
  installed: boolean;
  version: string | null;
  checks: CheckResult[];
}

export type DoctorReport = {
  timestamp: string;
  components: ComponentReport[];
  // Empty without a reachable daemon on the host
  interconnect: InterconnectPort[];
  groupMembers: GroupMemberHealth[];
  summary: { pass: number; warn: number; fail: number; skip: number };
}

export function buildSummaryLine(summary: DoctorReport["summary"]): string {
  return [
    green(`${summary.pass} passed`),
    summary.warn > 0 ? yellow(`${summary.warn} warnings`) : null,
    summary.fail > 0 ? red(`${summary.fail} failed`) : null,
    summary.skip > 0 ? dim(`${summary.skip} skipped`) : null,
  ]
    .filter(Boolean)
    .join(dim(" · "));
}

function notInstalledReport(component: string, message = "Not installed"): ComponentReport {
  return {
    component,
    installed: false,
    version: null,
    checks: [{ label: "Installed", status: "skip", message }],
  };
}

async function readFileWithElevation(
  path: string,
  description: string,
  opts: DoctorRunOptions,
): Promise<{ content: string | null; permissionDenied: boolean }> {
  const host = opts.host;
  const content = await host.readFile(path);
  if (content !== null) {
    return { content, permissionDenied: false };
  }
  if (opts.interactive) {
    opts.spinner?.stop();
    const result = await host.withElevation(`cat '${path}'`, description);
    if (result.success) {
      return { content: result.output, permissionDenied: false };
    }
  }
  return { content: null, permissionDenied: true };
}

async function checkSystem(host: Host): Promise<ComponentReport> {
  const checks: CheckResult[] = [];

  // Platform: check on the target host, not the local CLI machine
  const unameResult = await host.run(["uname", "-s"]);
  const platform = unameResult.ok ? unameResult.output.trim() : "unknown";
  if (hostOs(platform)) {
    checks.push({ label: "Platform", status: "pass", message: platform });
  } else {
    checks.push({
      label: "Platform",
      status: "warn",
      message: `${platform}, some checks may not apply`,
    });
  }

  const { name, tool } = serviceManagerOf(host);
  if (await commandExistsOn(host, tool)) {
    checks.push({
      label: name,
      status: "pass",
      message: `${tool} found`,
    });
  } else {
    checks.push({
      label: name,
      status: "fail",
      message: `${tool} not found, service checks will be skipped`,
    });
  }

  const manifest = await readManifest(host);
  const components = Object.keys(manifest.components);
  if (components.length > 0) {
    checks.push({
      label: "Manifest",
      status: "pass",
      message: `${components.length} component(s) installed: ${components.join(", ")}`,
    });
  } else {
    checks.push({
      label: "Manifest",
      status: "warn",
      message: "No components installed (manifest empty or missing)",
    });
  }

  return {
    component: "system",
    installed: true,
    version: null,
    checks,
  };
}

async function checkInstallation(
  component: Component,
  entry: ComponentEntry,
  host: Host,
): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const manager = serviceManagerOf(host);
  const hasServiceManager = await commandExistsOn(host, manager.tool);

  checks.push(await fileExistsCheck(host, "Binary", entry.binaryPath));

  const definitionPath = manager.definitionPath(component);
  checks.push(await fileExistsCheck(
    host, manager.definitionKind[0]!.toUpperCase() + manager.definitionKind.slice(1), definitionPath,
    manager.serviceName(component),
    `${manager.definitionKind} not found at ${definitionPath}`,
  ));

  checks.push(await serviceActiveCheck(host, component, hasServiceManager));

  return checks;
}

async function checkConfiguration(
  component: Component,
  opts: DoctorRunOptions,
): Promise<{
  checks: CheckResult[];
  values: Record<string, string>;
  permissionDenied: boolean;
}> {
  const checks: CheckResult[] = [];
  const envPath = `${ENV_DIR}/${component}.env`;

  const host = opts.host;

  if (!(await host.fileExists(envPath))) {
    checks.push({
      label: "Env file",
      status: "fail",
      message: `Not found at ${envPath}`,
    });
    return { checks, values: {}, permissionDenied: false };
  }

  const envRead = await readFileWithElevation(
    envPath,
    `Read ${component} configuration`,
    opts,
  );

  if (envRead.permissionDenied) {
    checks.push({
      label: "Env file",
      status: "skip",
      message: "Permission denied, rerun with sudo for full checks",
    });
    return { checks, values: {}, permissionDenied: true };
  }

  const config = envRead.content ? parseEnvString(envRead.content) : {};
  checks.push({ label: "Env file", status: "pass", message: envPath });

  const fields = componentFields(component);
  const { configFields, secretFields } = categorizeFields(fields);

  let secretsPermDenied = false;
  let secrets: Record<string, string> = {};

  if (secretFields.length > 0) {
    if (opts.interactive) {
      opts.spinner?.stop();
      const sr = await readSecrets(host, SECRETS_DIR, secretFields.map((f) => f.key), `Read ${component} secrets`);
      secrets = sr.secrets;
      secretsPermDenied = sr.permissionDenied;
    } else {
      // Non-interactive: only try unelevated reads
      for (const field of secretFields) {
        const content = await host.readFile(`${SECRETS_DIR}/${field.key}`);
        if (content !== null) secrets[field.key] = content.trim();
      }
      const missing = secretFields.filter((f) => !(f.key in secrets));
      if (missing.length > 0) secretsPermDenied = true;
    }
  }

  // A group's switch may be a secret, so requiredness cannot be judged from the env file alone.
  const values = { ...config, ...secrets };

  checks.push(requiredFieldsPresenceCheck("Config keys", "All required config keys set", configFields, values));

  if (secretsPermDenied) {
    checks.push({ label: "Secrets", status: "skip", message: "Permission denied, rerun with sudo for full checks" });
  } else {
    checks.push(requiredFieldsPresenceCheck("Secrets", "All required secrets set", secretFields, values));
  }

  return { checks, values, permissionDenied: secretsPermDenied };
}

function requiredFieldsPresenceCheck(
  label: string,
  whenSetMessage: string,
  fields: EnvField[],
  values: Record<string, string>,
): CheckResult {
  const missing = fields
    .filter(f => isRequired(f, values) && !values[f.key])
    .map(f => f.key);
  if (missing.length > 0) {
    return { label, status: "fail", message: `Missing required: ${missing.join(", ")}` };
  }
  return { label, status: "pass", message: whenSetMessage };
}

// Keyed by the host a run checks from: the probes tunnel through it, so another host's result for the
// same URL says nothing, and a later run on the same host gets its own fresh wrapper.
const dbCheckCache = new WeakMap<Host, Map<string, CheckResult[]>>();
const infoserverCheckCache = new WeakMap<Host, Map<string, CheckResult>>();
const gatewayCheckCache = new WeakMap<Host, Map<string, CheckResult>>();

function cacheFor<T>(caches: WeakMap<Host, Map<string, T>>, host: Host): Map<string, T> {
  let cache = caches.get(host);
  if (!cache) {
    cache = new Map();
    caches.set(host, cache);
  }
  return cache;
}

async function pushDbChecks(checks: CheckResult[], values: Record<string, string>, host: Host): Promise<void> {
  if (!values.DB_CONNECTION_URL) return;
  const url = values.DB_CONNECTION_URL;

  const cache = cacheFor(dbCheckCache, host);
  let results = cache.get(url);
  if (!results) {
    results = await checkPostgresAndMigrations(url, host);
    cache.set(url, results);
  }
  checks.push(...results);
}

async function pushInfoserverCheck(checks: CheckResult[], values: Record<string, string>, host: Host): Promise<void> {
  if (!values.INFOSERVER_URL) return;
  const url = values.INFOSERVER_URL;

  const cache = cacheFor(infoserverCheckCache, host);
  let result = cache.get(url);
  if (!result) {
    result = await checkHealthEndpoint(host, "Infoserver", url);
    cache.set(url, result);
  }
  checks.push(result);
}

const DEFAULT_GATEWAY_URL = `http://localhost:${GATEWAY_DEFAULT_PORT}`;

async function pushGatewayCheck(checks: CheckResult[], values: Record<string, string>, host: Host): Promise<void> {
  const rawUrl = values.GATEWAY_URL_INTERNAL || values.GATEWAY_URL || DEFAULT_GATEWAY_URL;
  const url = rawUrl.replace(/\/+$/, "");

  const cache = cacheFor(gatewayCheckCache, host);
  let result = cache.get(url);
  if (!result) {
    result = await checkGatewayUrl(host, url);
    cache.set(url, result);
  }
  checks.push(result);
}

async function checkGatewayConnectivity(
  values: Record<string, string>,
  serviceActive: boolean,
  host: Host,
): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  await pushDbChecks(checks, values, host);
  if (values.REDIS_URL) checks.push(await checkRedis(values.REDIS_URL, host));
  await pushInfoserverCheck(checks, values, host);
  if (values.S3_ENDPOINT) checks.push(await checkServiceHealth(host, "S3 endpoint", values.S3_ENDPOINT + "/"));
  if (serviceActive) {
    const baseUrl = serviceBaseUrl("gateway", values);
    checks.push(baseUrl
      ? await checkHealthEndpoint(host, "Health endpoint", baseUrl, baseUrl.startsWith("https:") ? ["-k"] : [])
      : UNIX_SOCKET_SKIP);
  }
  return checks;
}

async function checkDashboardConnectivity(
  values: Record<string, string>,
  serviceActive: boolean,
  host: Host,
  secretsReadable: boolean,
): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  await pushDbChecks(checks, values, host);
  await pushInfoserverCheck(checks, values, host);
  await pushGatewayCheck(checks, values, host);
  if (values.MAIL_URL) checks.push(await checkSmtp(values.MAIL_URL, host));
  if (serviceActive) {
    const probeHealth = (scheme: "https" | "http") => {
      const { baseUrl, curlArgs } = dashboardHealthProbe(values, scheme);
      return checkHealthEndpoint(host, "Health endpoint", baseUrl, curlArgs);
    };
    if (secretsReadable) {
      checks.push(await probeHealth(values.XINITY_TLS_CERT || values.XINITY_TLS_CERT_FILE ? "https" : "http"));
    } else {
      // Without the secrets there is no telling whether a certificate is configured, so both are tried.
      const overHttps = await probeHealth("https");
      checks.push(overHttps.status === "pass" ? overHttps : await probeHealth("http"));
    }
  }
  return checks;
}

/** A socket or our own certificate needs curl told about it, or a healthy dashboard reads as unreachable. */
function dashboardHealthProbe(values: Record<string, string>, scheme: "https" | "http"): { baseUrl: string; curlArgs: string[] } {
  // We are the one serving the certificate, so there is nothing to verify it against.
  const curlArgs = scheme === "https" ? ["-k"] : [];

  if (values.UNIX_SOCKET) {
    return {
      baseUrl: `${scheme}://localhost`,
      curlArgs: [...curlArgs, "--unix-socket", values.UNIX_SOCKET],
    };
  }

  return { baseUrl: `${scheme}://${reachableLocalHost(values.HOST)}:${values.HTTP_PORT || DASHBOARD_DEFAULT_PORT}`, curlArgs };
}

async function checkDaemonConnectivity(
  values: Record<string, string>,
  serviceActive: boolean,
  host: Host,
): Promise<{ checks: CheckResult[]; coupling: DaemonCoupling }> {
  const checks: CheckResult[] = [];
  await pushInfoserverCheck(checks, values, host);
  if (!serviceActive) {
    return { checks, coupling: NO_COUPLING };
  }
  const baseUrl = serviceBaseUrl("daemon", values);
  if (!baseUrl) {
    return { checks: [...checks, UNIX_SOCKET_SKIP], coupling: NO_COUPLING };
  }
  const health = await probeDaemonHealth(host, baseUrl, values.METRICS_AUTH);
  return { checks: [...checks, ...health.checks], coupling: health.coupling };
}

async function checkInfoserverConnectivity(
  values: Record<string, string>,
  serviceActive: boolean,
  discoveredUrls: { url: string; components: string[] }[],
  host: Host,
): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const localPort = values.PORT || INFOSERVER_DEFAULT_PORT;

  for (const { url, components } of discoveredUrls) {
    const compList = components.join(", ");
    checks.push(
      await checkHealthEndpoint(host, `Configured URL (${compList})`, url),
    );

    if (!isLocalUrl(url, localPort)) {
      checks.push({
        label: "URL notice",
        status: "warn",
        message: `While the infoserver is installed locally, ${compList} ${components.length > 1 ? "are" : "is"} configured to use: ${url}`,
      });
    }
  }

  // Local self-check: run via host since the service is on the target machine
  if (serviceActive) {
    checks.push(
      await checkHealthEndpoint(host, "Local health", `http://localhost:${localPort}`),
    );
    checks.push(
      await checkServiceHealth(host, "Local model catalog", `http://localhost:${localPort}/models/v2.json`),
    );
  }

  return checks;
}

async function checkVllmBinary(values: Record<string, string>, host: Host): Promise<CheckResult[]> {
  if (!values.VLLM_PATH) {
    return [];
  }
  return await host.fileExists(values.VLLM_PATH)
    ? [{ label: "vLLM binary", status: "pass", message: values.VLLM_PATH }]
    : [{ label: "vLLM binary", status: "warn", message: `Not found at ${values.VLLM_PATH}` }];
}

async function checkVllmDocker(_values: Record<string, string>, host: Host): Promise<CheckResult[]> {
  if (!await commandExistsOn(host, "docker")) {
    return [{ label: "Docker", status: "warn", message: "Not found, required for vLLM Docker backend" }];
  }
  const checks: CheckResult[] = [{ label: "Docker", status: "pass", message: "Found" }];

  // GPU container runtime (only check for the vendor actually present)
  if (await commandExistsOn(host, "nvidia-smi")) {
    const rtResult = await host.run(["nvidia-container-runtime", "--version"]);
    if (rtResult.ok) {
      const ver = rtResult.output.split("\n")[0]?.trim() ?? "";
      checks.push({ label: "NVIDIA container runtime", status: "pass", message: ver || "Available" });
    } else {
      checks.push({
        label: "NVIDIA container runtime",
        status: "warn",
        message: "nvidia-container-runtime not found",
        detail: "Install nvidia-container-toolkit: https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html",
      });
    }
  }
  return checks;
}

const VLLM_BACKEND_CHECKS: Record<VllmBackend, (values: Record<string, string>, host: Host) => Promise<CheckResult[]>> = {
  systemd: checkVllmBinary,
  docker: checkVllmDocker,
};

async function checkDaemonDrivers(
  values: Record<string, string>,
  host: Host,
): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];

  // Ollama: no config enables it, so the binary's presence is what says it is in play
  const ollamaInstalled = await commandExistsOn(host, "ollama");

  if (ollamaInstalled) {
    checks.push({
      label: "Ollama binary",
      status: "pass",
      message: "Found",
    });

    // On macOS Ollama is an app rather than a service, so only its endpoint says it runs.
    if (host.os === "linux") {
      checks.push(await isOllamaRunning(host)
        ? { label: "Ollama service", status: "pass", message: "Running" }
        : { label: "Ollama service", status: "warn", message: "Not running" });
    }

    // Endpoint reachable: check via host since Ollama runs on the target machine
    const ollamaUrl = values.OLLAMA_URL || DEFAULT_OLLAMA_URL;
    checks.push(
      await checkServiceHealth(host, "Ollama endpoint", `${ollamaUrl}/api/tags`),
    );
  }

  const vllmBackend = configuredVllmBackend(values);
  if (vllmBackend) {
    checks.push(...await VLLM_BACKEND_CHECKS[vllmBackend](values, host));
  }

  // GPU detection (check if any driver that may need a GPU is present)
  if (vllmBackend || ollamaInstalled) {
    const hasNvidiaSmi = await commandExistsOn(host, "nvidia-smi");
    const hasRocmSmi = await commandExistsOn(host, "rocm-smi");

    if (hasNvidiaSmi) {
      const smiResult = await host.run([
        "nvidia-smi",
        "--query-gpu=name",
        "--format=csv,noheader",
      ]);
      if (smiResult.ok) {
        const gpus = smiResult.output
          .split("\n")
          .filter((l) => l.trim())
          .join(", ");
        checks.push({ label: "NVIDIA GPU", status: "pass", message: gpus || "Detected" });
      } else {
        checks.push({
          label: "NVIDIA GPU",
          status: "warn",
          message: "nvidia-smi found but query failed",
          detail: smiResult.output,
        });
      }
    } else if (hasRocmSmi) {
      const smiResult = await host.run(["rocm-smi", "--showproductname"]);
      if (smiResult.ok) {
        const gpuLine = smiResult.output.split("\n").find((l) => /GPU\[/.test(l) || /Card series/.test(l));
        checks.push({ label: "AMD GPU", status: "pass", message: gpuLine?.trim() || "Detected (ROCm)" });
      } else {
        checks.push({ label: "AMD GPU", status: "warn", message: "rocm-smi found but query failed", detail: smiResult.output });
      }
    } else {
      checks.push({
        label: "GPU",
        status: "warn",
        message: "Neither nvidia-smi nor rocm-smi found",
      });
    }
  }

  return checks;
}

async function deprecationChecks(component: Component, values: Record<string, string>, host: Host): Promise<CheckResult[]> {
  const read = await readServiceDeprecations(host, component, values);
  const reports = read.kind === "reported" ? read.reports : [];
  return reports.map((report) => ({
    label: "Deprecation",
    status: "warn",
    message: `${report.id}, removed in ${report.removedIn}`,
    detail: report.message,
  }));
}

async function checkComponent(
  component: Component,
  entry: ComponentEntry,
  opts: DoctorRunOptions & { infoserverUrls?: { url: string; components: string[] }[] },
): Promise<{ report: ComponentReport; values: Record<string, string>; coupling: DaemonCoupling }> {
  const host = opts.host;
  const checks: CheckResult[] = [];
  let coupling = NO_COUPLING;

  checks.push(...(await checkInstallation(component, entry, host)));

  const configResult = await checkConfiguration(component, opts);
  checks.push(...configResult.checks);

  const serviceActive = await isServiceActiveOn(host, component).catch(() => false);

  switch (component) {
    case "gateway":
      checks.push(
        ...(await checkGatewayConnectivity(configResult.values, serviceActive, host)),
      );
      break;
    case "dashboard":
      checks.push(
        ...(await checkDashboardConnectivity(configResult.values, serviceActive, host, !configResult.permissionDenied)),
      );
      break;
    case "daemon": {
      const connectivity = await checkDaemonConnectivity(configResult.values, serviceActive, host);
      checks.push(...connectivity.checks);
      coupling = connectivity.coupling;
      checks.push(...(await checkDaemonDrivers(configResult.values, host)));
      break;
    }
    case "infoserver":
      checks.push(
        ...(await checkInfoserverConnectivity(
          configResult.values,
          serviceActive,
          opts?.infoserverUrls ?? [],
          host,
        )),
      );
      break;
  }

  if (serviceActive && component !== "daemon") {
    checks.push(...(await deprecationChecks(component, configResult.values, host)));
  }

  return {
    report: {
      component,
      installed: true,
      version: entry.version,
      checks,
    },
    values: configResult.values,
    coupling,
  };
}


export async function runDoctor(opts: DoctorRunOptions): Promise<DoctorReport> {
  const components: ComponentReport[] = [];

  // Read before the probe, which needs to know which components to check.
  const manifest = await readManifest(opts.host);

  // Collect all state in a single SSH call to avoid dozens of individual round-trips.
  opts.spinner?.message("Collecting host state…");
  const state = await collectRemoteState(opts.host, manifest);
  const host = createCachedHost(opts.host, state);

  opts.spinner?.message("Checking system…");
  components.push(await checkSystem(host));

  let coupling = NO_COUPLING;
  const discoveredInfoserverUrls = new Map<string, string[]>();
  const remoteInfoserverChecks: CheckResult[] = [];

  for (const comp of ["gateway", "dashboard", "daemon", "infoserver", "tether"] as const) {
    const entry = manifest.components[comp];
    if (!entry) {
      if (comp === "infoserver" && remoteInfoserverChecks.length > 0) {
        components.push({ component: "infoserver", installed: false, version: null, checks: remoteInfoserverChecks });
      } else {
        components.push(notInstalledReport(comp));
      }
      continue;
    }
    opts.spinner?.message(`Checking ${comp}…`);

    const infoserverUrls = comp === "infoserver"
      ? [...discoveredInfoserverUrls.entries()].map(([url, comps]) => ({ url, components: comps }))
      : [];

    const { report, values, coupling: componentCoupling } = await checkComponent(comp, entry, {
      ...opts,
      host,
      infoserverUrls,
    });
    components.push(report);

    if (comp === "daemon") {
      coupling = componentCoupling;
    }

    if (comp !== "infoserver" && values.INFOSERVER_URL) {
      const existing = discoveredInfoserverUrls.get(values.INFOSERVER_URL);
      if (existing) {
        existing.push(comp);
      } else {
        discoveredInfoserverUrls.set(values.INFOSERVER_URL, [comp]);
        remoteInfoserverChecks.push(...await checkInfoserverUrl(values.INFOSERVER_URL, host, comp));
      }
    }
  }

  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const comp of components) {
    for (const check of comp.checks) {
      summary[check.status]++;
    }
  }

  return { timestamp: new Date().toISOString(), components, ...coupling, summary };
}
