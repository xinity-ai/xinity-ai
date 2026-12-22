/**
 * Lifecycle for CLI-managed Docker Compose stacks, layered on `docker-stack.ts`.
 *
 * The split is deliberate: `docker-stack.ts` holds probes and path helpers and
 * stays free of user-facing output, this module owns everything that prints. A
 * service module is then left with only its own policy, meaning its compose
 * file body, its prompts, and how it treats a stack that already exists.
 */
import { log, spinner as clackSpinner, text } from "../core/clack.ts";
import { cyan, dim } from "picocolors";
import { type Host, waitForReady } from "../core/host.ts";
import { pass, fail, info, warn, promptOrUndefined } from "../core/output.ts";
import { heredoc } from "../up/service.ts";
import {
  resolveComposeCmd, composeArgs, composeName, stackDir,
  dockerDaemonReady, tcpPortInUse, type ComposeCmd,
} from "./docker-stack.ts";

export type ComposeStack = {
  name: string;
  displayName: string;
  containerName: string;
  image: string;
  containerPort?: number;
  defaultPort: number;
  volumeName?: string;
}

export function stackPaths(stack: ComposeStack): { dir: string; composePath: string } {
  const dir = stackDir(stack.name);
  return { dir, composePath: `${dir}/docker-compose.yml` };
}

export async function requireCompose(
  host: Host,
  stack: ComposeStack,
  opts: { requiredTo: string; fallbackHint: string },
): Promise<ComposeCmd | undefined> {
  const compose = await resolveComposeCmd(host);
  if (!compose) {
    warn("Docker", `Docker with Compose is required to ${opts.requiredTo}, and was not found.`);
    log.info(
      dim(`  This environment is not supported for CLI-managed ${stack.displayName}.\n`) +
      dim("  Install Docker (https://docs.docker.com/engine/install/) and re-run,\n") +
      dim(`  ${opts.fallbackHint}`),
    );
    return undefined;
  }
  if (compose.docker === "docker" && !(await dockerDaemonReady(host))) {
    warn("Docker", "The Docker CLI is installed but the daemon is not reachable.");
    log.info(
      dim("  Start Docker (e.g. `systemctl start docker`) or ensure your user can\n") +
      dim("  access the Docker socket (docker group), then re-run."),
    );
    return undefined;
  }
  pass("Docker", `Using ${cyan(composeName(compose))}`);
  return compose;
}

export type ExistingStack = {
  volumeExists: boolean;
  composeFile: string | null;
}

export async function readStackFile(host: Host, path: string): Promise<string | null> {
  const plain = await host.readFile(path);
  if (plain !== null) return plain;
  // Stack files holding secrets are root-only, so a plain read fails on them.
  if (!(await host.fileExists(path))) return null;
  const elevated = await host.withElevation(`cat ${path}`, `Read ${path}`);
  return elevated.success ? elevated.output : null;
}

export async function inspectStack(host: Host, stack: ComposeStack): Promise<ExistingStack> {
  const volume = stack.volumeName
    ? await host.run(["docker", "volume", "inspect", stack.volumeName])
    : undefined;
  return {
    volumeExists: volume?.ok ?? false,
    composeFile: await readStackFile(host, stackPaths(stack).composePath),
  };
}

const PORT_MAPPING = /^\s*-\s*["']?(?:([\d.]+|\[[^\]]*\]):)?(\d+):(\d+)(?:\/\w+)?["']?\s*$/gm;
const LISTEN_ADDRESS = /--web\.listen-address=([^\s'"]+)/;

export function composeDrift(stack: ComposeStack, composeFile: string): string[] {
  const findings: string[] = [];

  const image = composeFile.match(/^\s+image:\s*["']?([^\s"']+)/m)?.[1];
  if (image && image !== stack.image) {
    findings.push(`Runs ${image}, this CLI sets up ${stack.image}`);
  }

  for (const [, hostIp, hostPort] of composeFile.matchAll(PORT_MAPPING)) {
    if (hostIp !== "127.0.0.1") {
      findings.push(`Publishes port ${hostPort} on ${hostIp ?? "every interface"}, not only on 127.0.0.1`);
    }
  }

  const listen = composeFile.match(LISTEN_ADDRESS)?.[1];
  if (listen && !listen.startsWith("127.0.0.1:")) {
    findings.push(`Listens on ${listen}, not only on 127.0.0.1`);
  }

  return findings;
}

export async function secretFileDrift(host: Host, paths: string[]): Promise<string[]> {
  const findings: string[] = [];
  for (const path of paths) {
    const stat = await host.run(["stat", "-c", "%a", path]);
    const mode = stat.ok ? parseInt(stat.output.trim(), 8) : NaN;
    if (!Number.isNaN(mode) && (mode & 0o077) !== 0) {
      findings.push(`${path} is readable by other users (mode ${mode.toString(8)}), the default is 600`);
    }
  }
  return findings;
}

export function reportReuse(stack: ComposeStack, findings: string[]): void {
  const { dir } = stackPaths(stack);
  info(stack.displayName, `Reusing the existing stack in ${dir} as it is.`);
  for (const finding of findings) {
    warn(stack.displayName, finding);
  }
  if (findings.length > 0) {
    log.info(dim(`  Nothing was changed. Edit the files in ${dir} if this is not intended.`));
  }
}

export function localEndpoint(port: number): string {
  return `http://127.0.0.1:${port}`;
}

export async function promptPublishedPort(host: Host, stack: ComposeStack): Promise<number | undefined> {
  const portStr = await promptOrUndefined(text({
    message: "Port to publish on localhost",
    placeholder: String(stack.defaultPort),
    defaultValue: String(stack.defaultPort),
  }));
  if (portStr === undefined) return undefined;
  const port = Number(portStr) || stack.defaultPort;

  // Best-effort and non-fatal: a clash is most often a native instance the user
  // could supply directly instead of provisioning one.
  if (await tcpPortInUse(host, port)) {
    warn("Port", `Something is already listening on localhost:${port}. Starting the container will fail if it is still bound.`);
  }
  return port;
}

export function parsePublishedPort(composeContent: string, stack: ComposeStack): number {
  if (stack.containerPort === undefined) {
    return stack.defaultPort;
  }
  const match = composeContent.match(new RegExp(`127\\.0\\.0\\.1:(\\d+):${stack.containerPort}`));
  return match ? Number(match[1]) : stack.defaultPort;
}

export function buildWriteFileCommand(
  stack: ComposeStack,
  path: string,
  content: string,
  mode?: string,
  owner?: string,
): string {
  const steps = [owner && `chown ${owner} ${path}`, mode && `chmod ${mode} ${path}`].filter(Boolean);
  const restrict = steps.length > 0 ? `touch ${path} && ${steps.join(" && ")} && ` : "";
  const tag = `XINITY_${stack.name.toUpperCase()}_EOF`;
  return `${restrict}cat > ${path} ${heredoc(tag, content)}`;
}

export async function writeStackFile(
  host: Host,
  stack: ComposeStack,
  path: string,
  content: string,
  label: string,
  mode?: string,
  owner?: string,
): Promise<boolean> {
  const result = await host.withElevation(
    buildWriteFileCommand(stack, path, content, mode, owner),
    `Write ${label}`,
  );
  if (!result.success) {
    fail("Config", `Failed to write ${label}`);
    return false;
  }
  return true;
}

const READY_TIMEOUT_SECONDS = 30;
const DIAGNOSTIC_LOG_LINES = 30;

function showCommandOutput(output: string): void {
  if (output) {
    log.message(dim(output));
  }
}

async function showContainerState(host: Host, compose: ComposeCmd, stack: ComposeStack): Promise<void> {
  const base = composeBaseCommand(compose, stack);
  const state = await host.withElevation(
    `${base} ps --all; ${base} logs --tail ${DIAGNOSTIC_LOG_LINES}`,
    `Collect ${stack.displayName} container state`,
  );
  showCommandOutput(state.output);
}

export function composeUpCommand(compose: ComposeCmd, stack: ComposeStack): string {
  return composeArgs(compose, stackPaths(stack).composePath, "up", "-d").join(" ");
}

export function composeBaseCommand(compose: ComposeCmd, stack: ComposeStack): string {
  return composeArgs(compose, stackPaths(stack).composePath).join(" ");
}

export function execCommand(compose: ComposeCmd, stack: ComposeStack, ...command: string[]): string {
  return composeArgs(compose, stackPaths(stack).composePath, "exec", "-T", stack.name, ...command).join(" ");
}

export async function startStack(
  host: Host,
  compose: ComposeCmd,
  stack: ComposeStack,
  opts: { reachableAt: string; ready: () => Promise<boolean> },
): Promise<boolean> {
  const up = await host.withElevation(
    composeUpCommand(compose, stack),
    `Start ${stack.displayName} container`,
  );
  if (!up.success) {
    fail("Start", `Failed to start the ${stack.displayName} container`);
    showCommandOutput(up.output);
    return false;
  }

  const spinner = clackSpinner();
  spinner.start(`Waiting for ${stack.displayName} to become ready…`);
  if (!(await waitForReady(opts.ready))) {
    spinner.stop("Timed out");
    fail("Health", `${stack.displayName} container did not become ready within ${READY_TIMEOUT_SECONDS} seconds`);
    await showContainerState(host, compose, stack);
    return false;
  }
  spinner.stop(`${stack.displayName} is ready`);
  pass("Health", `${stack.displayName} reachable at ${opts.reachableAt}`);
  return true;
}
