import type { OpenAICompatibleProvider } from "@ai-sdk/openai-compatible";
import { PROVIDER_KINDS, type ProviderKind, type ProviderOperation } from "common-env";
import {
  backendPostForm,
  backendPostJson,
  backendSocket,
  nodeProvider,
  type BackendSocket,
  type BackendSocketHandlers,
} from "./backend-fetch";
import { externalPostForm, externalPostJson, externalProvider, externalSocket } from "./external-fetch";

/** An installation on one of our own nodes, reached through its daemon's inference proxy. */
export type DaemonTarget = {
  type: "daemon";
  nodeId: string | null;
  /** Daemon host:port. */
  host: string;
  installationId: string;
  /** Inference driver of the installation (e.g. "ollama", "vllm"). */
  driver: string;
  /** Per-node token proving the gateway to the daemon. */
  authToken: string | null;
  tls: boolean;
};

export type ExternalCredential = {
  /** Null when the endpoint takes requests without authentication. */
  id: string | null;
  label: string;
  /** Authentication for the upstream, carrying the credential's key. Never logged. */
  headers: Record<string, string>;
};

/** An endpoint outside the cluster, reached with its deployment's credentials. */
export type ExternalTarget = {
  type: "external";
  kind: ProviderKind;
  baseUrl: string;
  /** The usable credentials, in the order a request tries them. */
  credentials: ExternalCredential[];
  /** The credential of the latest attempt. Failover moves it on, so usage and logs name the one that answered. */
  served: ExternalCredential;
};

export type ForwardTarget = DaemonTarget | ExternalTarget;

/** What a usage event records about where a request was served. */
export type UsageAttribution = { nodeId: string | null; credentialId: string | null };

type TargetHandlers<T extends ForwardTarget> = {
  postJson: (target: T, path: string, body: unknown, signal: AbortSignal) => Promise<Response>;
  postForm: (target: T, path: string, form: FormData, signal: AbortSignal) => Promise<Response>;
  socket: (target: T, path: string, handlers: BackendSocketHandlers) => BackendSocket;
  provider: (target: T) => OpenAICompatibleProvider;
  acceptsStructuredOutputs: (target: T) => boolean;
  // continuous_usage_stats is a vLLM extension that strict APIs reject.
  streamOptions: Record<string, boolean>;
  offers: (target: T, operation: ProviderOperation) => boolean;
  /** Whether the catalog knows what the model can do. Unknown capabilities are never refused, the upstream answers. */
  capabilitiesKnown: boolean;
  logFields: (target: T) => Record<string, unknown>;
  attribution: (target: T) => UsageAttribution;
};

const FORWARD_TARGETS: { [K in ForwardTarget["type"]]: TargetHandlers<Extract<ForwardTarget, { type: K }>> } = {
  daemon: {
    postJson: backendPostJson,
    postForm: backendPostForm,
    socket: backendSocket,
    provider: nodeProvider,
    acceptsStructuredOutputs: (target) => target.driver === "vllm",
    streamOptions: { include_usage: true, continuous_usage_stats: true },
    offers: () => true,
    capabilitiesKnown: true,
    logFields: (target) => ({
      nodeId: target.nodeId,
      host: target.host,
      installationId: target.installationId,
      signed: target.authToken !== null,
    }),
    attribution: (target) => ({ nodeId: target.nodeId, credentialId: null }),
  },
  external: {
    postJson: externalPostJson,
    postForm: externalPostForm,
    socket: externalSocket,
    provider: externalProvider,
    acceptsStructuredOutputs: () => true,
    streamOptions: { include_usage: true },
    offers: (target, operation) => PROVIDER_KINDS[target.kind].operations.includes(operation),
    capabilitiesKnown: false,
    logFields: (target) => ({ origin: new URL(target.baseUrl).origin, credential: target.served.label }),
    attribution: (target) => ({ nodeId: null, credentialId: target.served.id }),
  },
};

// The one place the target's type picks its handlers, so every caller stays typed by its target.
function handlersOf<T extends ForwardTarget>(target: T): TargetHandlers<T> {
  return FORWARD_TARGETS[target.type] as unknown as TargetHandlers<T>;
}

/** Post a JSON body to the target's OpenAI compatible `path`, such as /v1/embeddings. */
export function forwardPostJson(target: ForwardTarget, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  return handlersOf(target).postJson(target, path, body, signal);
}

/** Post a multipart form to the target's `path`. No Content-Type is set so fetch derives the boundary. */
export function forwardPostForm(target: ForwardTarget, path: string, form: FormData, signal: AbortSignal): Promise<Response> {
  return handlersOf(target).postForm(target, path, form, signal);
}

export function forwardSocket(target: ForwardTarget, path: string, handlers: BackendSocketHandlers): BackendSocket {
  return handlersOf(target).socket(target, path, handlers);
}

export function forwardProvider(target: ForwardTarget): OpenAICompatibleProvider {
  return handlersOf(target).provider(target);
}

export function acceptsStructuredOutputs(target: ForwardTarget): boolean {
  return handlersOf(target).acceptsStructuredOutputs(target);
}

export function capabilitiesKnown(target: ForwardTarget): boolean {
  return handlersOf(target).capabilitiesKnown;
}

/** Where a request was sent, so a failure log can be traced to it. */
export function targetLogFields(target: ForwardTarget): Record<string, unknown> {
  return handlersOf(target).logFields(target);
}

export function usageAttribution(target: ForwardTarget | undefined): UsageAttribution {
  return target ? handlersOf(target).attribution(target) : { nodeId: null, credentialId: null };
}

export function offersOperation(target: ForwardTarget, operation: ProviderOperation): boolean {
  return handlersOf(target).offers(target, operation);
}

export function streamOptions(target: ForwardTarget): Record<string, boolean> {
  return handlersOf(target).streamOptions;
}
