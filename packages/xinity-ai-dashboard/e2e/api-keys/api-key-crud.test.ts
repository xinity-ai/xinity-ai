import { describe, test } from "bun:test";
import { ownerPage } from "../utils/browser";
import type { Locator, Page } from "playwright-core";
import { expectVisible, expectHidden, expectURL, waitFor } from "../utils/helpers";

describe("API key CRUD", () => {
  test("API keys page loads with heading", async () => {
    const { page, context } = await ownerPage();
    try {
      await page.goto("/ai-api-keys/");
      await page.waitForLoadState("networkidle");

      await expectVisible(page.getByRole("heading", { name: "API Integration" }));
      await expectVisible(page.getByText("API Keys", { exact: true }));
    } finally {
      await context.close();
    }
  });

  test("can open create key modal", async () => {
    const { page, context } = await ownerPage();
    try {
      await page.goto("/ai-api-keys/");
      await page.waitForLoadState("networkidle");

      await page.getByRole("button", { name: /Generate New Key/ }).click();
      await expectVisible(page.locator("#keyName"));
    } finally {
      await context.close();
    }
  });

  test("can create an API key", async () => {
    const { page, context } = await ownerPage();
    try {
      await page.goto("/ai-api-keys/");
      await page.waitForLoadState("networkidle");

      await page.getByRole("button", { name: /Generate New Key/ }).click();
      await expectVisible(page.locator("#keyName"));

      const keyName = `e2e-key-${Date.now()}`;
      await page.locator("#keyName").fill(keyName);

      // Select "Create new application" if app select is visible
      const appSelect = page.locator("#appSelect");
      if (await appSelect.isVisible({ timeout: 2_000 }).catch(() => false)) {
        await appSelect.click();
        await page.getByRole("option", { name: /Create new application/ }).click();
        const appDesc = page.locator("#appDesc");
        if (await appDesc.isVisible({ timeout: 1_000 }).catch(() => false)) {
          await appDesc.fill("E2E test application");
        }
      }

      await page.getByRole("button", { name: "Create", exact: true }).click();

      await expectVisible(page.locator("#fullKey"), 10_000);

      // Close modal and verify key appears in listing
      await page.getByRole("button", { name: "OK", exact: true }).click();
      await expectHidden(page.locator("#keyName"));

      await expectVisible(page.getByTitle(keyName));
    } finally {
      await context.close();
    }
  });

  test("can deactivate and reactivate a key on its page", async () => {
    const { page, context } = await ownerPage();
    try {
      await createKeyAndOpenPage(page, "e2e-toggle");

      const active = page.getByRole("switch", { name: "Active" });
      await expectChecked(active, "true");
      await active.click();
      await expectChecked(active, "false");
      await expectVisible(page.getByText("Inactive", { exact: true }));

      await active.click();
      await expectChecked(active, "true");
    } finally {
      await context.close();
    }
  });

  test("can delete a key on its page", async () => {
    const { page, context } = await ownerPage();
    try {
      await createKeyAndOpenPage(page, "e2e-delete");

      await page.getByRole("button", { name: "Delete", exact: true }).click();

      const confirmDelete = page.getByRole("dialog").getByRole("button", { name: "Delete" });
      await confirmDelete.waitFor({ state: "visible", timeout: 15_000 });
      await confirmDelete.click();

      await page.getByRole("alert").getByText(/Deleted API key/).waitFor({ state: "visible", timeout: 15_000 });
      await expectURL(page, /\/ai-api-keys\/$/);
    } finally {
      await context.close();
    }
  });
});

async function createKeyAndOpenPage(page: Page, prefix: string) {
  await page.goto("/ai-api-keys/");
  await page.waitForLoadState("networkidle");

  const keyName = `${prefix}-${Date.now()}`;
  await page.getByRole("button", { name: /Generate New Key/ }).click();
  await page.locator("#keyName").fill(keyName);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.locator("#fullKey").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByRole("button", { name: "OK", exact: true }).click();
  await page.locator("#keyName").waitFor({ state: "hidden", timeout: 5_000 });

  await page.getByTitle(keyName).click();
  await expectURL(page, /\/ai-api-keys\/[0-9a-f-]{36}\/$/);
  await expectVisible(page.getByRole("heading", { name: keyName }));
}

async function expectChecked(toggle: Locator, checked: "true" | "false") {
  await waitFor(async () => {
    if ((await toggle.getAttribute("aria-checked")) !== checked) {
      throw new Error(`Expected aria-checked=${checked}`);
    }
  });
}
