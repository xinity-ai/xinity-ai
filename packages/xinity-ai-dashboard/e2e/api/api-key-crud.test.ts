import { describe, test, expect } from "bun:test";
import { memberFetch, ownerFetch } from "./api-helpers";

/** Subset of API key fields used across these tests. */
type ApiKeyResponse = {
  id: string;
  name: string;
  fullKey: string;
  specifier: string;
  enabled: boolean;
}

let createdKeyId: string;
const suffix = Date.now();

describe("API Key CRUD via /api/api-key", () => {
  test("create an API key", async () => {
    const res = await ownerFetch("/api/api-key/", {
      method: "POST",
      body: JSON.stringify({
        name: `E2E Test Key ${suffix}`,
        enabled: true,
        createApplication: {
          name: `E2E Test App ${suffix}`,
          description: "Created by API test",
        },
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiKeyResponse;
    expect(body.fullKey).toBeTruthy();
    expect(body.name).toBe(`E2E Test Key ${suffix}`);
    expect(body.specifier).toMatch(/^sk_/);
    createdKeyId = body.specifier;
  });

  test("list API keys", async () => {
    const res = await ownerFetch("/api/api-key/", { method: "GET" });

    expect(res.status).toBe(200);
    const keys = (await res.json()) as ApiKeyResponse[];
    expect(Array.isArray(keys)).toBe(true);
    expect(keys.length).toBeGreaterThanOrEqual(1);

    const found = keys.find((k) => k.specifier === createdKeyId);
    expect(found).toBeTruthy();
    if (!found) return;

    expect(found.enabled).toBe(true);
    createdKeyId = found.id;
  });

  test("toggle API key enabled state", async () => {
    const res = await ownerFetch(`/api/api-key/${createdKeyId}/toggle-enabled`, {
      method: "PATCH",
      body: JSON.stringify({ id: createdKeyId, enabled: false }),
    });

    expect(res.status).toBe(200);

    // Verify it's disabled
    const listRes = await ownerFetch("/api/api-key/", { method: "GET" });
    expect(listRes.status).toBe(200);
    const keys = (await listRes.json()) as ApiKeyResponse[];
    const key = keys.find((k) => k.id === createdKeyId);
    expect(key).toBeTruthy();
    if (!key) return;

    expect(key.enabled).toBe(false);
  });

  test("get an API key with its settings", async () => {
    const res = await ownerFetch(`/api/api-key/${createdKeyId}`, { method: "GET" });

    expect(res.status).toBe(200);
    const key = (await res.json()) as ApiKeyResponse & { expiresAt: string | null; settings: { enforceCollectData: boolean }; lastUsedAt: string | null };
    expect(key.id).toBe(createdKeyId);
    expect(key.expiresAt).toBeNull();
    expect(key.settings.enforceCollectData).toBe(false);
    expect(key.lastUsedAt).toBeNull();
  });

  test("update expiry and logging settings", async () => {
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const res = await ownerFetch(`/api/api-key/${createdKeyId}/settings`, {
      method: "PATCH",
      body: JSON.stringify({ id: createdKeyId, expiresAt, collectData: false, settings: { enforceCollectData: true } }),
    });
    expect(res.status).toBe(200);

    const key = (await (await ownerFetch(`/api/api-key/${createdKeyId}`, { method: "GET" })).json()) as { expiresAt: string; collectData: boolean; settings: { enforceCollectData: boolean } };
    expect(new Date(key.expiresAt).toISOString()).toBe(expiresAt);
    expect(key.collectData).toBe(false);
    expect(key.settings.enforceCollectData).toBe(true);
  });

  test("refuses an expiry in the past", async () => {
    const res = await ownerFetch(`/api/api-key/${createdKeyId}/settings`, {
      method: "PATCH",
      body: JSON.stringify({ id: createdKeyId, expiresAt: new Date(Date.now() - 60_000).toISOString() }),
    });
    expect(res.status).toBe(400);
  });

  test("daily usage covers the requested days", async () => {
    const res = await ownerFetch(`/api/api-key/${createdKeyId}/usage?days=7`, { method: "GET" });

    expect(res.status).toBe(200);
    const days = (await res.json()) as Array<{ date: string; requests: number }>;
    expect(days).toHaveLength(7);
    expect(days.every((day) => day.requests === 0)).toBe(true);
  });

  test("rotation replaces the secret but keeps the key", async () => {
    const before = (await (await ownerFetch(`/api/api-key/${createdKeyId}`, { method: "GET" })).json()) as ApiKeyResponse;
    const res = await ownerFetch(`/api/api-key/${createdKeyId}/rotate`, {
      method: "POST",
      body: JSON.stringify({ id: createdKeyId }),
    });

    expect(res.status).toBe(200);
    const rotated = (await res.json()) as ApiKeyResponse;
    expect(rotated.id).toBe(createdKeyId);
    expect(rotated.fullKey.startsWith(rotated.specifier)).toBe(true);
    expect(rotated.specifier).not.toBe(before.specifier);

    const after = (await (await ownerFetch(`/api/api-key/${createdKeyId}`, { method: "GET" })).json()) as ApiKeyResponse & { settings: { enforceCollectData: boolean } };
    expect(after.specifier).toBe(rotated.specifier);
    expect(after.settings.enforceCollectData).toBe(true);
  });

  test("delete API key (soft delete)", async () => {
    const res = await ownerFetch(`/api/api-key/${createdKeyId}`, {
      method: "DELETE",
      body: JSON.stringify({ id: createdKeyId }),
    });

    expect(res.status).toBe(200);

    // Verify it's gone from the list (soft-deleted keys are excluded)
    const listRes = await ownerFetch("/api/api-key/", { method: "GET" });
    const keys = (await listRes.json()) as ApiKeyResponse[];
    const found = keys.find((k) => k.id === createdKeyId);
    expect(found).toBeUndefined();
  });
});

describe("API key changes are limited to the creator and organization admins", () => {
  async function createKey(fetchAs: typeof ownerFetch, name: string): Promise<string> {
    const res = await fetchAs("/api/api-key/", {
      method: "POST",
      body: JSON.stringify({ name, enabled: true }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as ApiKeyResponse).id;
  }

  const changes = (id: string) => [
    { name: "update", path: `/api/api-key/${id}`, method: "PATCH", body: { id, name: `Renamed ${suffix}` } },
    { name: "updateSettings", path: `/api/api-key/${id}/settings`, method: "PATCH", body: { id, collectData: false } },
    { name: "toggleEnabled", path: `/api/api-key/${id}/toggle-enabled`, method: "PATCH", body: { id, enabled: true } },
    { name: "toggleCollectData", path: `/api/api-key/${id}/toggle-collect-data`, method: "PATCH", body: { id, collectData: true } },
    { name: "rotate", path: `/api/api-key/${id}/rotate`, method: "POST", body: { id } },
    { name: "delete", path: `/api/api-key/${id}`, method: "DELETE", body: { id } },
  ];

  test("a member cannot change a key someone else created", async () => {
    const id = await createKey(ownerFetch, `E2E Owner Key ${suffix}`);
    for (const change of changes(id)) {
      const res = await memberFetch(change.path, { method: change.method, body: JSON.stringify(change.body) });
      expect({ change: change.name, status: res.status }).toEqual({ change: change.name, status: 403 });
    }
    expect((await ownerFetch(`/api/api-key/${id}`, { method: "GET" })).status).toBe(200);
  });

  test("a member can change a key they created", async () => {
    const id = await createKey(memberFetch, `E2E Member Key ${suffix}`);
    for (const change of changes(id)) {
      const res = await memberFetch(change.path, { method: change.method, body: JSON.stringify(change.body) });
      expect({ change: change.name, status: res.status }).toEqual({ change: change.name, status: 200 });
    }
  });

  test("an owner can change a key a member created", async () => {
    const id = await createKey(memberFetch, `E2E Member Key for Owner ${suffix}`);
    for (const change of changes(id)) {
      const res = await ownerFetch(change.path, { method: change.method, body: JSON.stringify(change.body) });
      expect({ change: change.name, status: res.status }).toEqual({ change: change.name, status: 200 });
    }
  });
});
