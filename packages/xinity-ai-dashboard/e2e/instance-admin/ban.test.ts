import { describe, test, expect, beforeAll } from "bun:test";
import { getSetupState, ownerFetch } from "../api/api-helpers";
import { BASE_URL } from "../utils/test-data";

const suffix = Date.now();
const TEST_USER = {
  name: `Ban E2E ${suffix}`,
  email: `e2e-ban-${suffix}@xinity-test.local`,
};
const PERMANENT_PASSWORD = "PermanentPassword789!";
const SUSPENDED_MESSAGE = "This account has been suspended";

const cookieJar = new Map<string, string>();
let userId = "";
let keyId = "";

function storeCookies(res: Response) {
  for (const header of res.headers.getSetCookie()) {
    const [nameValue] = header.split(";");
    const eqIdx = nameValue?.indexOf("=") ?? -1;
    if (nameValue && eqIdx > 0) {
      cookieJar.set(nameValue.slice(0, eqIdx).trim(), nameValue.slice(eqIdx + 1));
    }
  }
}

async function userPost(path: string, body: unknown): Promise<Response> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: BASE_URL,
      Cookie: [...cookieJar].map(([name, value]) => `${name}=${value}`).join("; "),
    },
    body: JSON.stringify(body),
    redirect: "manual",
  });
  storeCookies(res);
  return res;
}

async function expectOk(res: Response, step: string) {
  if (!res.ok) {
    throw new Error(`${step} failed: ${res.status} ${await res.text()}`);
  }
}

describe("Banning a user", () => {
  beforeAll(async () => {
    const { orgId } = await getSetupState();

    const created = await ownerFetch("/api/instance-admin/users/create", {
      method: "POST",
      body: JSON.stringify(TEST_USER),
    });
    await expectOk(created, "createUser");
    const { userId: id, temporaryPassword } = (await created.json()) as { userId: string; temporaryPassword: string };
    userId = id;

    await expectOk(await userPost("/api/auth/sign-in/email", { email: TEST_USER.email, password: temporaryPassword }), "sign-in");
    await expectOk(
      await userPost("/api/auth/change-password", { currentPassword: temporaryPassword, newPassword: PERMANENT_PASSWORD }),
      "change-password",
    );

    await expectOk(await ownerFetch("/api/instance-admin/users/add-to-org", {
      method: "POST",
      body: JSON.stringify({ userId, organizationId: orgId, role: "member" }),
    }), "add-to-org");

    const key = await userPost("/api/account/dashboard-api-keys", { name: "Before the ban", organizationId: orgId });
    await expectOk(key, "create key");
    keyId = ((await key.json()) as { id: string }).id;

    await expectOk(await ownerFetch("/api/instance-admin/users/ban", {
      method: "PATCH",
      body: JSON.stringify({ userId }),
    }), "ban");
  });

  test("the still-cached session cannot create a dashboard API key", async () => {
    const { orgId } = await getSetupState();
    const res = await userPost("/api/account/dashboard-api-keys", { name: "After the ban", organizationId: orgId });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(SUSPENDED_MESSAGE);
  });

  test("the still-cached session cannot re-enable a key the ban disabled", async () => {
    const res = await userPost("/api/auth/api-key/update", { keyId, enabled: true });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(SUSPENDED_MESSAGE);
  });
});
