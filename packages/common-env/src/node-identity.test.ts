import { describe, expect, test } from "bun:test";
import { generateNodeKeypair, readNodeKeypair, signAsNode, verifyNodeSignature } from "./node-identity";
import {
  canonicalInterconnectReport,
  canonicalMeshReport,
  canonicalRegistration,
  canonicalStateReport,
  installationStatePayloadSchema,
  meshReportSchema,
  nodeRegistrationSchema,
  type InstallationStatePayload,
  type UnsignedMeshReport,
  type UnsignedNodeRegistration,
} from "./tether-protocol";

const keypair = generateNodeKeypair();

describe("node signatures", () => {
  test("verifies what the matching key signed", () => {
    const signature = signAsNode(keypair.privateKeyPem, "payload");
    expect(verifyNodeSignature(keypair.publicKey, "payload", signature)).toBe(true);
  });

  test("refuses a payload changed after signing", () => {
    const signature = signAsNode(keypair.privateKeyPem, "payload");
    expect(verifyNodeSignature(keypair.publicKey, "payload!", signature)).toBe(false);
  });

  test("refuses another node's key, which is the claim being blocked", () => {
    const signature = signAsNode(generateNodeKeypair().privateKeyPem, "payload");
    expect(verifyNodeSignature(keypair.publicKey, "payload", signature)).toBe(false);
  });

  test("returns false rather than throwing on a key or signature that is not one", () => {
    expect(verifyNodeSignature("not-a-key", "payload", "not-a-signature")).toBe(false);
  });

  test("reads a corrupt key file as absent, so the daemon regenerates instead of crashing", () => {
    expect(readNodeKeypair("-----BEGIN PRIVATE KEY-----\nrubbish\n-----END PRIVATE KEY-----")).toBeNull();
  });

  test("derives the same public key from a stored private key", () => {
    expect(readNodeKeypair(keypair.privateKeyPem)?.publicKey).toBe(keypair.publicKey);
  });
});

describe("canonical payloads", () => {
  const AUTH = "Xinity ts=1,nonce=first,mac=m";
  const base: UnsignedNodeRegistration = {
    nodeId: "3f1a2b3c-0000-4000-8000-000000000001",
    host: "10.0.0.1",
    port: 4044,
    gpuCount: 1,
    gpus: [{ vendor: "nvidia", name: "RTX 4090", vramMb: 24576 }],
    interconnect: [],
    driverVersions: { vllm: "0.8.0", ollama: "0.6.3" },
    driverFeatures: { vllm: ["audio"] },
    tls: false,
    estCapacity: 24,
    hostMemoryGb: 115,
    authToken: "token",
    protocolFingerprint: "fp",
    publicKey: keypair.publicKey,
  };

  // The wire preserves key order, so a daemon and a tether that iterate differently would
  // otherwise disagree on the bytes and reject every registration.
  test("does not depend on the order of driver record keys", () => {
    const reordered = { ...base, driverVersions: { ollama: "0.6.3", vllm: "0.8.0" } };
    expect(canonicalRegistration(reordered, AUTH)).toBe(canonicalRegistration(base, AUTH));
  });

  // A field added to the schema but not to the canonical form would travel unsigned, and the
  // protocol fingerprint would not catch it. Adding a field here is the reminder to cover it.
  const REGISTRATION_MUTATIONS: Record<string, Partial<UnsignedNodeRegistration>> = {
    nodeId: { nodeId: "3f1a2b3c-0000-4000-8000-000000000002" },
    host: { host: "10.0.0.9" },
    port: { port: 1 },
    gpuCount: { gpuCount: 2 },
    gpus: { gpus: [] },
    interconnect: { interconnect: [{ networkCard: "15d6500003e282b0", port: "p0", paths: [], neighbours: ["b0:82:e2:50:a9:39"] }] },
    driverVersions: { driverVersions: { vllm: "9.9.9" } },
    driverFeatures: { driverFeatures: {} },
    tls: { tls: true },
    estCapacity: { estCapacity: 48 },
    hostMemoryGb: { hostMemoryGb: 230 },
    machineName: { machineName: "renamed" },
    authToken: { authToken: "other" },
    protocolFingerprint: { protocolFingerprint: "other" },
    publicKey: { publicKey: generateNodeKeypair().publicKey },
  };

  test("signs every field of the registration schema", () => {
    for (const field of Object.keys(nodeRegistrationSchema.shape)) {
      if (field === "signature") {
        continue;
      }
      const mutation = REGISTRATION_MUTATIONS[field];
      expect(mutation, `${field} is in the schema but not covered here`).toBeDefined();
      expect(canonicalRegistration({ ...base, ...mutation }, AUTH)).not.toBe(canonicalRegistration(base, AUTH));
    }
  });

  test("signs each card's index, uuid and bus id", () => {
    const card = { vendor: "nvidia", name: "RTX 4090", vramMb: 24576, index: 0, uuid: "GPU-1", pciBusId: "0000:01:00.0" };
    const signed = canonicalRegistration({ ...base, gpus: [card] }, AUTH);
    expect(canonicalRegistration({ ...base, gpus: [{ ...card, index: 1 }] }, AUTH)).not.toBe(signed);
    expect(canonicalRegistration({ ...base, gpus: [{ ...card, uuid: "GPU-2" }] }, AUTH)).not.toBe(signed);
    expect(canonicalRegistration({ ...base, gpus: [{ ...card, pciBusId: "0000:02:00.0" }] }, AUTH)).not.toBe(signed);
  });

  test("signs each interconnect path, down to its addresses", () => {
    const path = { interface: "enp1s0f0np0", mac: "b0:82:e2:50:d6:15", carrier: true, mtu: 9000, speedMbps: 200000, linkLayer: "Ethernet", ipv4: ["192.168.100.1/24"], roceV2Ipv4: ["192.168.100.1"], addressLosses: 0 };
    const port = { networkCard: "15d6500003e282b0", port: "p0", paths: [path], neighbours: [] };
    const signed = canonicalRegistration({ ...base, interconnect: [port] }, AUTH);
    expect(canonicalRegistration({ ...base, interconnect: [{ ...port, paths: [{ ...path, ipv4: ["192.168.100.9/24"] }] }] }, AUTH)).not.toBe(signed);
    expect(canonicalRegistration({ ...base, interconnect: [{ ...port, paths: [{ ...path, roceV2Ipv4: [] }] }] }, AUTH)).not.toBe(signed);
    expect(canonicalRegistration({ ...base, interconnect: [{ ...port, paths: [{ ...path, addressLosses: 1 }] }] }, AUTH)).not.toBe(signed);

    const report = { nodeId: base.nodeId, interconnect: [port] };
    expect(canonicalInterconnectReport({ ...report, interconnect: [{ ...port, neighbours: ["b0:82:e2:50:a9:39"] }] }, AUTH)).not.toBe(canonicalInterconnectReport(report, AUTH));
  });

  const MESH_MUTATIONS: Record<string, Partial<UnsignedMeshReport>> = {
    nodeId: { nodeId: "3f1a2b3c-0000-4000-8000-000000000002" },
    endpoint: { endpoint: null },
    reachable: { reachable: [] },
  };

  test("signs every field of a mesh report, down to the probe port", () => {
    const report: UnsignedMeshReport = {
      nodeId: base.nodeId,
      endpoint: { address: "100.64.0.7", probePort: 29401 },
      reachable: ["3f1a2b3c-0000-4000-8000-000000000003"],
    };
    const signed = canonicalMeshReport(report, AUTH);
    for (const field of Object.keys(meshReportSchema.shape)) {
      if (field === "signature") {
        continue;
      }
      const mutation = MESH_MUTATIONS[field];
      expect(mutation, `${field} is in the schema but not covered here`).toBeDefined();
      expect(canonicalMeshReport({ ...report, ...mutation }, AUTH)).not.toBe(signed);
    }
    expect(canonicalMeshReport({ ...report, endpoint: { address: "100.64.0.7", probePort: 29402 } }, AUTH)).not.toBe(signed);
  });

  const STATE_MUTATIONS: Record<string, Partial<InstallationStatePayload>> = {
    installationId: { installationId: "3f1a2b3c-0000-4000-8000-0000000000ff" },
    lifecycleState: { lifecycleState: "failed" },
    progress: { progress: 0.5 },
    statusMessage: { statusMessage: "other" },
    errorMessage: { errorMessage: "other" },
    failureLogs: { failureLogs: "other" },
    groupStage: { groupStage: "admitted" },
    groupGeneration: { groupGeneration: 2 },
  };

  test("signs every field of a reported installation state", () => {
    const report = { nodeId: base.nodeId, states: [{ installationId: "3f1a2b3c-0000-4000-8000-000000000010", lifecycleState: "ready" as const }] };

    for (const field of Object.keys(installationStatePayloadSchema.shape)) {
      const mutation = STATE_MUTATIONS[field];
      expect(mutation, `${field} is in the schema but not covered here`).toBeDefined();
      const tampered = { ...report, states: [{ ...report.states[0]!, ...mutation }] };
      expect(canonicalStateReport(tampered, AUTH)).not.toBe(canonicalStateReport(report, AUTH));
    }
  });

  test("signs the node the report claims to come from", () => {
    const states = [{ installationId: "3f1a2b3c-0000-4000-8000-000000000010", lifecycleState: "ready" as const }];
    expect(canonicalStateReport({ nodeId: "3f1a2b3c-0000-4000-8000-000000000002", states }, AUTH))
      .not.toBe(canonicalStateReport({ nodeId: base.nodeId, states }, AUTH));
  });

  test("differs per request, so a signed body is only valid on the request it was signed for", () => {
    const other = "Xinity ts=1,nonce=second,mac=m";
    expect(canonicalRegistration(base, other)).not.toBe(canonicalRegistration(base, AUTH));
    const report = { nodeId: base.nodeId, states: [] };
    expect(canonicalStateReport(report, other)).not.toBe(canonicalStateReport(report, AUTH));
  });

  test("treats an absent optional field the same as an explicit null", () => {
    expect(canonicalRegistration({ ...base, machineName: undefined }, AUTH)).toBe(canonicalRegistration(base, AUTH));
  });
});
