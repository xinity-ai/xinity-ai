import { rootOs, withAuth, auditMiddleware } from "../root";
import { DisplaySettingsDto, UserDto } from "$lib/orpc/dtos/user.dto";
import { commonInputFilter } from "$lib/orpc/dtos/common.dto";
import { resolveDisplaySettings, sql, userT, type User } from "common-db";
import type z from "zod";
import { getDB } from "$lib/server/db";

const tags = ["User"];

const withDisplayDefaults = (user: User) => ({ ...user, displaySettings: resolveDisplaySettings(user.displaySettings) });

/**
 * Return the authenticated user's full record.
 */
const getSelf = rootOs.use(withAuth)
  .route({
    method: "GET", path: "/self", tags, summary: "Get Self",
    description: "Endpoint to obtain available info about your own user",
  })
  .output(UserDto)
  .handler(async ({ context, errors }): Promise<z.infer<typeof UserDto>> => {
    const userId = context.session.user.id;
    const [user] = await getDB().select().from(userT).where(sql`${userT.id} = ${userId}`).limit(1);
    if (!user) throw errors.NOT_FOUND({ message: "User not found" });
    return withDisplayDefaults(user);
  });

/**
 * Update profile settings for the authenticated user.
 */
const updateSettings = rootOs
  .use(withAuth)
  .use(auditMiddleware)
  .meta({ audit: { action: "user.update_settings", resource: "user", resourceId: { fromOutput: "id" } } })
  .route({
    summary: "Update User Settings",
    path: "/self", method: "PATCH", tags, description: `Endpoint to update your own user
This focuses on settings and the name of the user. Display settings are merged, so only the given ones change` })
  .input(UserDto.omit(commonInputFilter).omit({ id: true }).extend({ displaySettings: DisplaySettingsDto.partial() }).partial())
  .output(UserDto)
  .handler(async ({ context, input: { displaySettings, ...rest }, errors }) => {
    const userId = context.session.user.id;
    const [user] = await getDB()
      .update(userT)
      .set({
        ...rest,
        ...(displaySettings && { displaySettings: sql`${userT.displaySettings} || ${JSON.stringify(displaySettings)}::jsonb` }),
      })
      .where(sql`${userT.id} = ${userId}`).returning();
    if (!user) throw errors.INTERNAL_SERVER_ERROR({ message: "Failed to update user" });
    return withDisplayDefaults(user);
  });

export const userRouter = rootOs.prefix("/user").router({
  getSelf,
  updateSettings,
});
