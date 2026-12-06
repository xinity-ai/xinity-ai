import { verifyNodeSignature, type MeshPeer } from "common-env";

const PROBE_TIMEOUT_MS = 5_000;

// The tag keeps an answer from ever matching the signed form of a tether report.
function canonicalProbeAnswer(targetId: string, proberId: string, nonce: string): string {
  return JSON.stringify(["mesh-probe", targetId, proberId, nonce]);
}

// Answers anyone, since the target records nothing about who probed it.
export function probeAnswerer(nodeId: string, sign: (payload: string) => Promise<string>) {
  return async (req: Request): Promise<Response> => {
    const params = new URL(req.url).searchParams;
    const proberId = params.get("from");
    const nonce = params.get("nonce");
    if (!proberId || !nonce) {
      return new Response(null, { status: 400 });
    }
    return Response.json({ signature: await sign(canonicalProbeAnswer(nodeId, proberId, nonce)) });
  };
}

export async function probePeer(nodeId: string, peer: MeshPeer): Promise<boolean> {
  const nonce = crypto.randomUUID();
  const url = `http://${peer.address}:${peer.probePort}/?${new URLSearchParams({ from: nodeId, nonce })}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const { signature } = (await res.json()) as { signature?: unknown };
    return typeof signature === "string" && verifyNodeSignature(peer.publicKey, canonicalProbeAnswer(peer.nodeId, nodeId, nonce), signature);
  } catch {
    return false;
  }
}
