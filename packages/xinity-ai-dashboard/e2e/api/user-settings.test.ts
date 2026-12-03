import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { ownerFetch } from "./api-helpers";

type DisplaySettings = {
  theme: "light" | "dark" | "system";
  compactView: boolean;
  showDetailedMetrics: boolean;
  gettingStartedDismissed: boolean;
};

async function patchDisplaySettings(displaySettings: Partial<DisplaySettings>): Promise<DisplaySettings> {
  const res = await ownerFetch("/api/user/self", { method: "PATCH", body: JSON.stringify({ displaySettings }) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { displaySettings: DisplaySettings }).displaySettings;
}

describe("display settings via /api/user/self", () => {
  let original: DisplaySettings;

  beforeAll(async () => {
    const res = await ownerFetch("/api/user/self", { method: "GET" });
    original = ((await res.json()) as { displaySettings: DisplaySettings }).displaySettings;
  });

  afterAll(async () => {
    await patchDisplaySettings(original);
  });

  test("a partial update keeps the settings it does not name", async () => {
    await patchDisplaySettings({ compactView: !original.compactView });
    const merged = await patchDisplaySettings({ theme: "dark" });

    expect(merged).toEqual({ ...original, compactView: !original.compactView, theme: "dark" });
  });
});
