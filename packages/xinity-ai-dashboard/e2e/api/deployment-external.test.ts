import { describe, test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { preconfigureDB, usageEventT } from "common-db";
import { getSetupState, ownerFetch } from "./api-helpers";

// The test run's egress policy allows these two origins and no other.
const ALLOWED_BASE_URL = "http://llm.e2e.test:8000/v1";
const MOVED_BASE_URL = "http://moved.e2e.test:8000/v1";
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

type ExternalCredential = { id: string; label: string; keyHint: string; lastFailure: unknown; lastUsedAt: string | null };

async function recordCredentialUse(credentialId: string, createdAt: Date) {
  if (!process.env.DB_CONNECTION_URL) {
    throw new Error("DB_CONNECTION_URL not set; copy example.env to .env at the repo root");
  }
  const { orgId } = await getSetupState();
  await preconfigureDB(process.env.DB_CONNECTION_URL).getDB().insert(usageEventT).values({
    organizationId: orgId,
    model: "upstream-model",
    credentialId,
    createdAt,
  });
}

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

  test("serve as soon as they exist, with nothing for the scheduler to place", async () => {
    await withExternalDeployment(async (deployment) => {
      await ownerFetch(`/api/deployments/${deployment.id}/credentials`, { method: "POST", body: JSON.stringify({ label: "team a", key: "sk-e2e-0123456789" }) });

      const read = await ownerFetch(`/api/deployments/${deployment.id}?withStatus=true`);
      expect(((await read.json()) as { status: unknown }).status).toEqual({ phase: "ready", progress: null, error: null, wanted: [] });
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

  test("keep the API they were created with, while their base URL can change", async () => {
    await withExternalDeployment(async (deployment) => {
      const patch = (connection: Record<string, unknown>) =>
        ownerFetch(`/api/deployments/${deployment.id}`, { method: "PATCH", body: JSON.stringify({ external: { connection } }) });

      expect((await patch({ kind: "anthropic", version: 1, baseUrl: "http://llm.e2e.test:8000" })).status).toBe(400);
      expect((await patch({ kind: "openai-compatible", version: 1, baseUrl: "http://llm.e2e.test:8000/v2" })).status).toBe(200);

      const read = (await (await ownerFetch(`/api/deployments/${deployment.id}`)).json()) as ExternalDeployment;
      expect(read.external.connection).toEqual({ kind: "openai-compatible", version: 1, baseUrl: "http://llm.e2e.test:8000/v2" });
    });
  });

  test("keep their keys on a new path, and discard them on a new origin", async () => {
    await withExternalDeployment(async (deployment) => {
      const credentials = `/api/deployments/${deployment.id}/credentials`;
      await ownerFetch(credentials, { method: "POST", body: JSON.stringify({ label: "team a", key: "sk-e2e-0123456789" }) });
      const move = (baseUrl: string) => ownerFetch(`/api/deployments/${deployment.id}`, {
        method: "PATCH",
        body: JSON.stringify({ external: { connection: { kind: "openai-compatible", version: 1, baseUrl } } }),
      });
      const labels = async () => ((await (await ownerFetch(credentials)).json()) as ExternalCredential[]).map(({ label }) => label);

      expect((await move("http://llm.e2e.test:8000/v2")).status).toBe(200);
      expect(await labels()).toEqual(["team a"]);

      expect((await move(MOVED_BASE_URL)).status).toBe(200);
      expect(await labels()).toEqual([]);
    });
  });

  test("take credentials whose keys are never returned, only their last characters", async () => {
    await withExternalDeployment(async (deployment) => {
      const credentials = `/api/deployments/${deployment.id}/credentials`;
      const added = await ownerFetch(credentials, { method: "POST", body: JSON.stringify({ label: "team a", key: "sk-e2e-secret-abcd" }) });
      expect(added.status).toBe(200);
      const credential = (await added.json()) as ExternalCredential;
      expect(credential).toMatchObject({ label: "team a", keyHint: "abcd", lastFailure: null, lastUsedAt: null });

      const listed = await ownerFetch(credentials);
      const body = await listed.text();
      expect(body).not.toContain("sk-e2e-secret");
      expect((JSON.parse(body) as ExternalCredential[]).map(({ id }) => id)).toEqual([credential.id]);
    });
  });

  test("show when each credential last served a request", async () => {
    await withExternalDeployment(async (deployment) => {
      const credentials = `/api/deployments/${deployment.id}/credentials`;
      const add = async (label: string, key: string) =>
        (await (await ownerFetch(credentials, { method: "POST", body: JSON.stringify({ label, key }) })).json()) as ExternalCredential;
      const used = await add("used", "sk-e2e-used-0123456789");
      await add("idle", "sk-e2e-idle-0123456789");
      const servedAt = new Date("2026-01-02T03:04:05.000Z");
      await recordCredentialUse(used.id, servedAt);

      const listed = (await (await ownerFetch(credentials)).json()) as ExternalCredential[];
      const lastUsed = Object.fromEntries(listed.map(({ label, lastUsedAt }) => [label, lastUsedAt]));
      expect(lastUsed).toEqual({ used: servedAt.toISOString(), idle: null });

      const relabelled = await ownerFetch(`${credentials}/${used.id}`, { method: "PATCH", body: JSON.stringify({ label: "renamed" }) });
      expect(((await relabelled.json()) as ExternalCredential).lastUsedAt).toBe(servedAt.toISOString());
    });
  });

  test("take their first credentials with the create request, all or none", async () => {
    const credentials = [{ label: "team a", key: "sk-e2e-0123456789" }, { label: "team b", key: "sk-e2e-9876543210" }];
    const res = await ownerFetch("/api/deployments/", { method: "POST", body: JSON.stringify({ ...createBody(ALLOWED_BASE_URL), credentials }) });
    expect(res.status).toBe(200);
    const deployment = (await res.json()) as ExternalDeployment;
    try {
      const listed = (await (await ownerFetch(`/api/deployments/${deployment.id}/credentials`)).json()) as ExternalCredential[];
      expect(listed.map(({ label, keyHint }) => ({ label, keyHint }))).toEqual([{ label: "team a", keyHint: "6789" }, { label: "team b", keyHint: "3210" }]);
    } finally {
      await ownerFetch(`/api/deployments/${deployment.id}`, { method: "DELETE" });
    }

    const clashing = await ownerFetch("/api/deployments/", { method: "POST", body: JSON.stringify({ ...createBody(ALLOWED_BASE_URL), credentials: [credentials[0], credentials[0]] }) });
    expect(clashing.status).toBe(400);
  });

  test("keep credential labels unique, and free a label once its credential is removed", async () => {
    await withExternalDeployment(async (deployment) => {
      const credentials = `/api/deployments/${deployment.id}/credentials`;
      const add = (label: string) => ownerFetch(credentials, { method: "POST", body: JSON.stringify({ label, key: "sk-e2e-0123456789" }) });
      const first = (await (await add("primary")).json()) as ExternalCredential;
      const second = (await (await add("secondary")).json()) as ExternalCredential;

      expect((await add("primary")).status).toBe(409);
      const clash = await ownerFetch(`${credentials}/${second.id}`, { method: "PATCH", body: JSON.stringify({ label: "primary" }) });
      expect(clash.status).toBe(409);

      expect((await ownerFetch(`${credentials}/${first.id}`, { method: "DELETE" })).status).toBe(200);
      const relabelled = await ownerFetch(`${credentials}/${second.id}`, { method: "PATCH", body: JSON.stringify({ label: "primary" }) });
      expect(relabelled.status).toBe(200);

      const listed = (await (await ownerFetch(credentials)).json()) as ExternalCredential[];
      expect(listed.map(({ id, label }) => ({ id, label }))).toEqual([{ id: second.id, label: "primary" }]);
      expect((await ownerFetch(`${credentials}/${first.id}`, { method: "DELETE" })).status).toBe(404);
    });
  });
});
