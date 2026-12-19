import { describe, test, expect } from "bun:test";
import { ownerFetch } from "./api-helpers";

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
    const key = (await res.json()) as ApiKeyResponse & { expiresAt: string | null; enforceCollectData: boolean; lastUsedAt: string | null };
    expect(key.id).toBe(createdKeyId);
    expect(key.expiresAt).toBeNull();
    expect(key.enforceCollectData).toBe(false);
    expect(key.lastUsedAt).toBeNull();
  });

  test("update expiry and logging settings", async () => {
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const res = await ownerFetch(`/api/api-key/${createdKeyId}/settings`, {
      method: "PATCH",
      body: JSON.stringify({ id: createdKeyId, expiresAt, collectData: false, enforceCollectData: true }),
    });
    expect(res.status).toBe(200);

    const key = (await (await ownerFetch(`/api/api-key/${createdKeyId}`, { method: "GET" })).json()) as { expiresAt: string; collectData: boolean; enforceCollectData: boolean };
    expect(new Date(key.expiresAt).toISOString()).toBe(expiresAt);
    expect(key.collectData).toBe(false);
    expect(key.enforceCollectData).toBe(true);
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

    const after = (await (await ownerFetch(`/api/api-key/${createdKeyId}`, { method: "GET" })).json()) as ApiKeyResponse & { enforceCollectData: boolean };
    expect(after.specifier).toBe(rotated.specifier);
    expect(after.enforceCollectData).toBe(true);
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
