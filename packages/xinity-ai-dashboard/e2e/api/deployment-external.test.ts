import { describe, test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { ownerFetch } from "./api-helpers";

// The test run's egress policy allows this origin and no other.
const ALLOWED_BASE_URL = "http://llm.e2e.test:8000/v1";
const UNLISTED_BASE_URL = "https://unlisted.e2e.test/v1";

type ExternalDeployment = {
  id: string;
  type: "external";
  external: {
    connection: { kind: string; version: number; baseUrl: string };
    model: string;
    metadata: { version: number; modelType: string; maxContextLength: number };
    balancing: { type: string; version: number };
  };
};

function createBody(baseUrl: string) {
  const publicSpecifier = `external-e2e-${randomUUID()}`;
  return {
    name: publicSpecifier,
    publicSpecifier,
    enabled: true,
    type: "external",
    external: {
      connection: { kind: "openai-compatible", version: 1, baseUrl },
      model: "upstream-model",
      metadata: { version: 1, modelType: "chat", maxContextLength: 32768 },
    },
  };
}

async function withExternalDeployment(run: (deployment: ExternalDeployment) => Promise<void>) {
  const res = await ownerFetch("/api/deployments/", { method: "POST", body: JSON.stringify(createBody(ALLOWED_BASE_URL)) });
  expect(res.status).toBe(200);
  const deployment = (await res.json()) as ExternalDeployment;
  try {
    await run(deployment);
  } finally {
    await ownerFetch(`/api/deployments/${deployment.id}`, { method: "DELETE" });
  }
}

describe("External deployments", () => {
  test("are created for an origin the egress policy allows, needing no capacity", async () => {
    await withExternalDeployment(async (deployment) => {
      expect(deployment.type).toBe("external");
      expect(deployment.external.connection.baseUrl).toBe(ALLOWED_BASE_URL);
      expect(deployment.external.balancing).toEqual({ type: "round-robin", version: 1 });

      const read = await ownerFetch(`/api/deployments/${deployment.id}`);
      expect(((await read.json()) as ExternalDeployment).external.model).toBe("upstream-model");
    });
  });

  test("are refused for an origin the egress policy does not allow", async () => {
    const res = await ownerFetch("/api/deployments/", { method: "POST", body: JSON.stringify(createBody(UNLISTED_BASE_URL)) });

    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("https://unlisted.e2e.test");
  });

  test("change their upstream model, but not their endpoint to an origin the policy does not allow", async () => {
    await withExternalDeployment(async (deployment) => {
      const renamed = await ownerFetch(`/api/deployments/${deployment.id}`, {
        method: "PATCH",
        body: JSON.stringify({ external: { model: "other-model" } }),
      });
      expect(renamed.status).toBe(200);
      expect(((await renamed.json()) as ExternalDeployment).external.model).toBe("other-model");

      const moved = await ownerFetch(`/api/deployments/${deployment.id}`, {
        method: "PATCH",
        body: JSON.stringify({ external: { connection: { kind: "openai-compatible", version: 1, baseUrl: UNLISTED_BASE_URL } } }),
      });
      expect(moved.status).toBe(400);

      const read = await ownerFetch(`/api/deployments/${deployment.id}`);
      expect(((await read.json()) as ExternalDeployment).external.connection.baseUrl).toBe(ALLOWED_BASE_URL);
    });
  });
});
