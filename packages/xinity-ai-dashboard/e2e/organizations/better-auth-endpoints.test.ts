import { describe, test, expect } from "bun:test";
import { ownerFetch } from "../api/api-helpers";

const UNKNOWN_ID = "00000000-0000-0000-0000-000000000000";

function post(path: string, body: unknown): Promise<Response> {
  return ownerFetch(`/api/auth/organization/${path}`, { method: "POST", body: JSON.stringify(body) });
}

describe("Better Auth organization endpoints over HTTP", () => {
  test.each([
    ["update", { organizationId: UNKNOWN_ID, data: {} }],
    ["delete", { organizationId: UNKNOWN_ID }],
    ["invite-member", { organizationId: UNKNOWN_ID, email: "nobody@xinity-test.local", role: "member" }],
    ["cancel-invitation", { invitationId: UNKNOWN_ID }],
    ["update-member-role", { organizationId: UNKNOWN_ID, memberId: UNKNOWN_ID, role: "member" }],
    ["remove-member", { organizationId: UNKNOWN_ID, memberIdOrEmail: UNKNOWN_ID }],
    ["leave", { organizationId: UNKNOWN_ID }],
  ])("refuses %s", async (path, body) => {
    const res = await post(path, body);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Organizations are managed through the dashboard API.");
  });

  test("still answers the slug check the organization forms use", async () => {
    const res = await post("check-slug", { slug: `e2e-free-slug-${Date.now()}` });
    expect(res.status).toBe(200);
  });

  test("still serves reads", async () => {
    const res = await ownerFetch("/api/auth/organization/list");
    expect(res.status).toBe(200);
    expect(await res.json()).toBeArray();
  });
});
