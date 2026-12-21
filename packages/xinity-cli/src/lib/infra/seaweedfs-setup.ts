/**
 * `xinity up infra-seaweedfs`: a single-node SeaweedFS giving the multimodal
 * image store an S3-compatible endpoint. Docker only, by the same rule as PostgreSQL.
 *
 * Only the S3 port is published, on 127.0.0.1. Master, volume and filer stay
 * inside the container, and S3 refuses every request not signed with the
 * generated identity.
 */
import { confirm, log, note, password, text } from "../core/clack.ts";
import { bold, cyan } from "picocolors";
import { type Host, httpOk } from "../core/host.ts";
import { pass, info, warn, promptOrUndefined, reportDryRunCommands } from "../core/output.ts";
import { randomToken } from "../core/secrets.ts";
import type { ComposeCmd } from "./docker-stack.ts";
import {
  type ComposeStack,
  stackPaths, requireCompose, inspectStack, parsePublishedPort, promptPublishedPort,
  buildWriteFileCommand, writeStackFile, readStackFile, startStack, composeUpCommand,
  composeBaseCommand, execCommand, localEndpoint, composeDrift, secretFileDrift, reportReuse,
} from "./compose-service.ts";

// ─── Constants ───────────────────────────────────────────────────────────────

const VOLUME_NAME = "xinity-seaweedfs-data";

// Image pinned to match the dev compose.yaml.
const SEAWEEDFS: ComposeStack = {
  name: "seaweedfs",
  displayName: "SeaweedFS",
  containerName: "xinity-ai-seaweedfs",
  image: "chrislusf/seaweedfs:3.75",
  containerPort: 8333,
  defaultPort: 8333,
  volumeName: VOLUME_NAME,
};

const { dir: STACK_DIR, composePath: COMPOSE_PATH } = stackPaths(SEAWEEDFS);
const CONFIG_DIR = `${STACK_DIR}/config`;
const S3_CONFIG_PATH = `${CONFIG_DIR}/s3.json`;
const CONTAINER_S3_CONFIG = "/etc/seaweedfs/s3.json";

const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const BUCKET_LINE = /^# S3 bucket: (\S+)$/m;

type S3Keys = { accessKeyId: string; secretAccessKey: string };

export type SeaweedFSCredentials = S3Keys & {
  endpoint: string;
  bucket: string;
}

// ─── Config generation ───────────────────────────────────────────────────────

export function buildS3Config(accessKey: string, secretKey: string): string {
  return JSON.stringify(
    {
      identities: [
        {
          name: "xinity",
          credentials: [{ accessKey, secretKey }],
          actions: ["Admin", "Read", "Write"],
        },
      ],
    },
    null,
    2,
  );
}

export function parseS3Keys(s3Config: string): S3Keys | undefined {
  try {
    const credential = JSON.parse(s3Config)?.identities?.[0]?.credentials?.[0];
    return credential?.accessKey && credential?.secretKey
      ? { accessKeyId: credential.accessKey, secretAccessKey: credential.secretKey }
      : undefined;
  } catch {
    return undefined;
  }
}

export function buildComposeFile(port: number, bucket: string): string {
  const s3Port = SEAWEEDFS.containerPort;
  return [
    "# Written once by `xinity up infra-seaweedfs`, yours from here on. The data lives",
    "# in the named volume below and the S3 keys in config/s3.json. Edit and",
    "# `docker compose up -d` to apply, or `docker compose down` to stop (add -v",
    "# to also delete the data).",
    "#",
    `# S3 bucket: ${bucket}`,
    "services:",
    `  ${SEAWEEDFS.name}:`,
    `    image: ${SEAWEEDFS.image}`,
    `    container_name: ${SEAWEEDFS.containerName}`,
    "    restart: unless-stopped",
    `    command: ["server", "-s3", "-s3.config=${CONTAINER_S3_CONFIG}", "-s3.port=${s3Port}"]`,
    "    ports:",
    `      - "127.0.0.1:${port}:${s3Port}"`,
    "    volumes:",
    `      - ${VOLUME_NAME}:/data`,
    `      - ${S3_CONFIG_PATH}:${CONTAINER_S3_CONFIG}:ro`,
    "    healthcheck:",
    `      test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:${s3Port}/healthz"]`,
    "      interval: 10s",
    "      timeout: 5s",
    "      retries: 5",
    "",
    "volumes:",
    `  ${VOLUME_NAME}:`,
    "",
  ].join("\n");
}

export function parseBucket(composeFile: string): string | undefined {
  return composeFile.match(BUCKET_LINE)?.[1];
}

function bucketCreateCommand(compose: ComposeCmd, bucket: string): string {
  return `echo "s3.bucket.create -name ${bucket}" | ${execCommand(compose, SEAWEEDFS, "weed", "shell")}`;
}

// ─── Plan ────────────────────────────────────────────────────────────────────

export type SeaweedfsPlan = {
  compose: ComposeCmd;
  endpoint: string;
  bucket?: string;
  keys?: S3Keys;
  files?: { s3Config: string; composeFile: string };
}

async function promptOrGenerateS3Credentials(): Promise<S3Keys | undefined> {
  const useGenerated = await promptOrUndefined(confirm({
    message: "Generate random S3 credentials?",
    initialValue: true,
  }));
  if (useGenerated === undefined) return undefined;

  if (useGenerated) {
    const accessKeyId = randomToken(20).toUpperCase();
    const secretAccessKey = randomToken();
    info("Access key", cyan(accessKeyId));
    info("Secret key", cyan(secretAccessKey));
    return { accessKeyId, secretAccessKey };
  }

  const accessKeyId = await promptOrUndefined(text({ message: "Access key ID" }));
  if (accessKeyId === undefined) return undefined;
  const secretAccessKey = await promptOrUndefined(password({ message: "Secret access key" }));
  if (secretAccessKey === undefined) return undefined;
  return { accessKeyId, secretAccessKey };
}

async function planReuse(host: Host, compose: ComposeCmd, composeFile: string): Promise<SeaweedfsPlan> {
  const s3Config = await readStackFile(host, S3_CONFIG_PATH);
  const keys = s3Config ? parseS3Keys(s3Config) : undefined;
  const bucket = parseBucket(composeFile);
  reportReuse(SEAWEEDFS, [
    ...composeDrift(SEAWEEDFS, composeFile),
    ...(keys ? [] : [`${S3_CONFIG_PATH} holds no S3 keys, so S3 may accept unsigned requests`]),
    ...(bucket ? [] : ["The compose file names no S3 bucket, so none is created"]),
    ...await secretFileDrift(host, [S3_CONFIG_PATH]),
  ]);
  return { compose, endpoint: localEndpoint(parsePublishedPort(composeFile, SEAWEEDFS)), bucket, keys };
}

export async function planSeaweedfs(host: Host): Promise<SeaweedfsPlan | undefined> {
  const compose = await requireCompose(host, SEAWEEDFS, {
    requiredTo: "run SeaweedFS",
    fallbackHint: "or point the gateway and dashboard at any S3-compatible endpoint via the S3_* variables.",
  });
  if (!compose) return undefined;

  const existing = await inspectStack(host, SEAWEEDFS);
  if (existing.composeFile) return planReuse(host, compose, existing.composeFile);

  log.step(bold("Configure SeaweedFS"));

  const port = await promptPublishedPort(host, SEAWEEDFS);
  if (port === undefined) return undefined;

  const bucket = await promptOrUndefined(text({
    message: "S3 bucket name",
    placeholder: "xinity-media",
    defaultValue: "xinity-media",
    validate: (val) => !val || BUCKET_NAME.test(val)
      ? undefined
      : "3 to 63 lowercase letters, digits, dots or hyphens, starting and ending with a letter or digit",
  }));
  if (bucket === undefined) return undefined;

  const keys = await promptOrGenerateS3Credentials();
  if (!keys) return undefined;

  return {
    compose,
    endpoint: localEndpoint(port),
    bucket,
    keys,
    files: {
      s3Config: buildS3Config(keys.accessKeyId, keys.secretAccessKey),
      composeFile: buildComposeFile(port, bucket),
    },
  };
}

export function buildSeaweedfsCommands(plan: SeaweedfsPlan): string[] {
  const writes = plan.files
    ? [
      `mkdir -p ${CONFIG_DIR}`,
      buildWriteFileCommand(SEAWEEDFS, S3_CONFIG_PATH, plan.files.s3Config, "600"),
      buildWriteFileCommand(SEAWEEDFS, COMPOSE_PATH, plan.files.composeFile),
    ]
    : [];
  return [
    ...writes,
    composeUpCommand(plan.compose, SEAWEEDFS),
    ...(plan.bucket ? [bucketCreateCommand(plan.compose, plan.bucket)] : []),
  ];
}

// ─── Apply ───────────────────────────────────────────────────────────────────

async function createBucket(host: Host, compose: ComposeCmd, bucket: string): Promise<void> {
  const result = await host.withElevation(bucketCreateCommand(compose, bucket), "Create S3 bucket");
  // weed shell exits 0 even when a command fails, so only its output tells.
  if (result.success && result.output.includes(`created bucket ${bucket}`)) {
    pass("Bucket", `Bucket ready: ${cyan(bucket)}`);
    return;
  }
  warn("Bucket", `Could not create bucket '${bucket}', you may need to create it manually`);
}

function reportSuccess(compose: ComposeCmd): void {
  const manageCmd = composeBaseCommand(compose, SEAWEEDFS);
  log.info(
    `This stack is yours to manage. Files live in ${STACK_DIR}:\n` +
    `  data: Docker volume ${cyan(VOLUME_NAME)} (inspect: docker volume inspect ${VOLUME_NAME})\n` +
    `  ${cyan(`${manageCmd} down`)}       (stop and remove the container, data volume is kept)\n` +
    `  ${cyan(`${manageCmd} down -v`)}    (also delete the data volume)`,
  );
}

export async function applySeaweedfs(plan: SeaweedfsPlan, host: Host): Promise<boolean> {
  if (plan.files) {
    await host.withElevation(`mkdir -p ${CONFIG_DIR}`, "Create stack directory");
    if (!(await writeStackFile(host, SEAWEEDFS, S3_CONFIG_PATH, plan.files.s3Config, "S3 identity config", "600"))) return false;
    if (!(await writeStackFile(host, SEAWEEDFS, COMPOSE_PATH, plan.files.composeFile, "compose file"))) return false;
    pass("Config", `Wrote ${S3_CONFIG_PATH} and ${COMPOSE_PATH}`);
  }

  const started = await startStack(host, plan.compose, SEAWEEDFS, {
    reachableAt: plan.endpoint,
    ready: () => httpOk(host, `${plan.endpoint}/healthz`),
  });
  if (!started) return false;

  if (plan.bucket) {
    await createBucket(host, plan.compose, plan.bucket);
  }
  reportSuccess(plan.compose);
  return true;
}

// ─── Main entry point ────────────────────────────────────────────────────────

function credentialLines(plan: SeaweedfsPlan): string {
  return [
    `S3_ENDPOINT=${plan.endpoint}`,
    ...(plan.keys
      ? [`S3_ACCESS_KEY_ID=${plan.keys.accessKeyId}`, `S3_SECRET_ACCESS_KEY=${plan.keys.secretAccessKey}`]
      : []),
    ...(plan.bucket ? [`S3_BUCKET=${plan.bucket}`] : []),
    `S3_REGION=us-east-1`,
  ].join("\n");
}

export async function seaweedfsSetup(host: Host, dryRun: boolean): Promise<string | undefined> {
  log.step(bold("SeaweedFS object store setup"));
  log.info("SeaweedFS provides S3-compatible object storage for multimodal image data.");

  const plan = await planSeaweedfs(host);
  if (!plan) return undefined;

  if (dryRun) {
    reportDryRunCommands(buildSeaweedfsCommands(plan));
    note(credentialLines(plan), plan.files ? "S3 settings (not yet created)" : "Existing S3 settings");
    return plan.endpoint;
  }

  if (!(await applySeaweedfs(plan, host))) return undefined;
  note(credentialLines(plan), "Add these to your gateway and dashboard env files");
  return plan.endpoint;
}
