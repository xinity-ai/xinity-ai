import { beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { accountOfMissingSsoProvider, accountT, inArray, preconfigureDB, ssoProviderT, userT } from "common-db";
import { ensureSystemReady } from "./guard";

let db: ReturnType<ReturnType<typeof preconfigureDB>["getDB"]>;

beforeAll(async () => {
  await ensureSystemReady();
  db = preconfigureDB(process.env.DB_CONNECTION_URL!).getDB();
});

class Rollback extends Error {}

describe("accountOfMissingSsoProvider", () => {
  it("matches only the accounts of SSO providers that no longer exist", async () => {
    const userId = `user-${randomUUID()}`;
    const kept = `sso-${randomUUID()}`;
    const deleted = `sso-${randomUUID()}`;
    const account = (providerId: string) => ({ id: randomUUID(), userId, accountId: `sub-${providerId}`, providerId });
    const accounts = [account("credential"), account(kept), account(deleted)];

    let remaining: string[] = [];
    await db.transaction(async (tx) => {
      await tx.insert(userT).values({ id: userId, name: "SSO account test", email: `${userId}@xinity-test.local` });
      await tx.insert(ssoProviderT).values({ id: randomUUID(), issuer: "https://idp.test", domain: "idp.test", userId, providerId: kept });
      await tx.insert(accountT).values(accounts);

      await tx.delete(accountT).where(accountOfMissingSsoProvider);

      const rows = await tx.select({ providerId: accountT.providerId }).from(accountT)
        .where(inArray(accountT.id, accounts.map(({ id }) => id)));
      remaining = rows.map(({ providerId }) => providerId).sort();
      throw new Rollback();
    }).catch((err: unknown) => {
      if (!(err instanceof Rollback)) throw err;
    });

    expect(remaining).toEqual(["credential", kept].sort());
  });
});
