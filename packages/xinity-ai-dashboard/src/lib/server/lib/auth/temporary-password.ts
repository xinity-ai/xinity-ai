import { getDB } from "$lib/server/db";
import { userT, sql } from "common-db";

export async function clearTemporaryPassword(userId: string): Promise<void> {
  await getDB().update(userT).set({ temporaryPassword: false }).where(sql`${userT.id} = ${userId}`);
}
