import { describe, test, expect, beforeAll } from "bun:test";
import { apiUrl, getSetupState } from "./api-helpers";

let apiKey: string;

function keyFetch(path: string): Promise<Response> {
  return fetch(apiUrl(path), { headers: { "x-api-key": apiKey } });
}

beforeAll(async () => {
  apiKey = (await getSetupState()).ownerApiKey;
});

describe("dashboard API key scope", () => {
  test.each([
    "/api/auth/get-session",
    "/api/auth/list-sessions",
    "/api/auth/passkey/generate-register-options",
    "/api/auth/organization/list",
  ])("is refused on the sign-in endpoint %s", async (path) => {
    const res = await keyFetch(path);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Dashboard API keys work on /api and /mcp only.");
  });

  test("still authenticates /api, including procedures that call Better Auth on the key's behalf", async () => {
    const deployments = await keyFetch("/api/deployments/");
    expect(deployments.status).toBe(200);

    const organizations = await keyFetch("/api/organization/");
    expect(organizations.status).toBe(200);
    expect(await organizations.json()).toBeArray();
  });
});
