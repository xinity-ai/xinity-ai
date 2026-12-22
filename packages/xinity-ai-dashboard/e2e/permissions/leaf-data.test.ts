import { describe, test, expect } from "bun:test";
import { ensureE2EReady } from "../guard";
import { memberFetch, ownerFetch } from "../api/api-helpers";
import { BASE_URL } from "../utils/test-data";

// Marking only the leaf node as invalidated makes SvelteKit run that load alone, skipping the layouts above it.
const LICENSE_LEAF_DATA = "/instance-settings/license/__data.json?x-sveltekit-invalidated=0001";

describe("Page data requested for the leaf node alone", () => {
  test("serves the license page to an instance admin", async () => {
    const res = await ownerFetch(LICENSE_LEAF_DATA);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("instanceId");
  });

  test("redirects an anonymous visitor instead of serving the license page", async () => {
    await ensureE2EReady();
    const res = await fetch(`${BASE_URL}${LICENSE_LEAF_DATA}`);
    const body = await res.text();
    expect(body).toContain("\"type\":\"redirect\"");
    expect(body).not.toContain("instanceId");
  });

  test("redirects a member who is not an instance admin", async () => {
    const res = await memberFetch(LICENSE_LEAF_DATA);
    const body = await res.text();
    expect(body).toContain("\"type\":\"redirect\"");
    expect(body).not.toContain("instanceId");
  });
});
