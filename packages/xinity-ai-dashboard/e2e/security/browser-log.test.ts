import { describe, test, expect } from "bun:test";
import { ensureE2EReady } from "../guard";
import { ownerFetch } from "../api/api-helpers";
import { BASE_URL } from "../utils/test-data";

const ENTRY = JSON.stringify({ level: "info", messages: ["e2e browser log"], ts: Date.now() });

describe("/log", () => {
  test("refuses entries from a visitor who is not signed in", async () => {
    await ensureE2EReady();
    const res = await fetch(`${BASE_URL}/log`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: BASE_URL },
      body: ENTRY,
    });
    expect(res.status).toBe(401);
  });

  test("accepts entries from a signed-in user", async () => {
    const res = await ownerFetch("/log", { method: "POST", body: ENTRY });
    expect(res.status).toBe(200);
  });
});
