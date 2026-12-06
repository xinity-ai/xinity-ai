import { afterAll, describe, expect, test } from "bun:test";
import { generateNodeKeypair, signAsNode, type MeshPeer } from "common-env";
import { probeAnswerer, probePeer } from "./mesh-probe";

const PROBER = "00000000-0000-4000-8000-000000000001";
const TARGET = "00000000-0000-4000-8000-000000000002";
const target = generateNodeKeypair();

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: probeAnswerer(TARGET, async (payload) => signAsNode(target.privateKeyPem, payload)),
});
afterAll(() => server.stop(true));

const expected: MeshPeer = { nodeId: TARGET, publicKey: target.publicKey, address: "127.0.0.1", probePort: server.port! };

describe("mesh probe", () => {
  test("confirms the peer that answers with the key the tether pinned for it", async () => {
    expect(await probePeer(PROBER, expected)).toBe(true);
  });

  test("refuses an answer signed by any other key, so another host on the address does not count", async () => {
    expect(await probePeer(PROBER, { ...expected, publicKey: generateNodeKeypair().publicKey })).toBe(false);
  });

  test("refuses an answer given as another node, so one node cannot stand in for its peers", async () => {
    expect(await probePeer(PROBER, { ...expected, nodeId: "00000000-0000-4000-8000-000000000003" })).toBe(false);
  });

  test("counts a peer that does not answer as missed", async () => {
    expect(await probePeer(PROBER, { ...expected, probePort: 1 })).toBe(false);
  });
});
