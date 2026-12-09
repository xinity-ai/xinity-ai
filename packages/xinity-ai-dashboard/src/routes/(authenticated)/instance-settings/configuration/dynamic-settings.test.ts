import { describe, expect, test } from "bun:test";
import { findDynamicSetting, summarize } from "./dynamic-settings";

describe("summarize", () => {
  test("a comma-separated list setting is edited as a list, not as text", () => {
    const summary = summarize(findDynamicSetting("EGRESS_ALLOWED_ORIGINS")!);
    expect(summary.kind).toBe("list");
    expect(summary.defaultValue).toBe("");
  });

  test("a plain text setting stays text", () => {
    expect(summarize(findDynamicSetting("PROMETHEUS_URL")!).kind).toBe("string");
  });
});
