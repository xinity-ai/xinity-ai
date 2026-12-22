import { rootOs, withInstanceAdmin, auditMiddleware } from "../root";
import { z } from "zod";
import { getDB } from "$lib/server/db";
import { config } from "$lib/server/config";
import { rootLogger } from "$lib/server/logging";
import { adminCreateUser, adminResetPassword, INTERNAL_SIGNIN_DISABLED_MESSAGE } from "$lib/server/auth-server";
import { userT, accountT, memberT, organizationT, auditEventT, sessionT, dashboardApiKeyT, canaryOfDeployment, installationOfDeployment, sql, and, count } from "common-db";
import { RoleSchema } from "$lib/server/roles";
import { countLegacyCalls, postfillLegacyCalls } from "$lib/server/lib/calls/legacy-postfill";
import { countDatabaseBackedMedia, moveMediaToS3 } from "$lib/server/lib/calls/media-migration";
import { mediaS3Client } from "$lib/server/lib/calls/media-store";
import { hasFeature } from "$lib/server/license";
import { searchPattern } from "$lib/server/lib/search-pattern";

const log = rootLogger.child({ name: "instance-admin.procedure" });
const tags = ["Instance Admin"];


/** Generates a random 16-char temporary password (ambiguous characters like 0/O/l/1/I excluded). */
function generateTempPassword(): string {
  const chars = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%^&*";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

const memberByUserAndOrg = (userId: string, organizationId: string) =>
  sql`
    ${memberT.userId} = ${userId}
  AND
    ${memberT.organizationId} = ${organizationId}
  `;

/** Returns true when the organization has exactly one owner (removing or demoting them would leave it ownerless). */
async function isSoleOwner(organizationId: string): Promise<boolean> {
  const owners = await getDB()
    .select({ userId: memberT.userId })
    .from(memberT)
    .where(sql`
      ${memberT.organizationId} = ${organizationId}
    AND
      ${memberT.role} = ${"owner"}
    `)
    .limit(2);
  return owners.length === 1;
}

async function isOnlyRemainingOwner(userId: string, organizationId: string): Promise<boolean> {
  const [membership] = await getDB()
    .select({ role: memberT.role })
    .from(memberT)
    .where(memberByUserAndOrg(userId, organizationId))
    .limit(1);
  return membership?.role === "owner" && await isSoleOwner(organizationId);
}

// ── Users ────────────────────────────────────────────────────────────────

const listUsers = rootOs
  .meta({ mcp: false })
  .use(withInstanceAdmin)
  .route({ method: "GET", path: "/users", tags, summary: "List all users" })
  .input(z.object({
    page: z.number().int().min(1).default(1),
    limit: z.number().int().min(1).max(100).default(25),
    search: z.string().optional(),
  }))
  .handler(async ({ input }) => {
    const db = getDB();
    const offset = (input.page - 1) * input.limit;
    const searchFilter = input.search
      ? sql`(${userT.name} ILIKE ${searchPattern(input.search)} OR ${userT.email} ILIKE ${searchPattern(input.search)})`
      : undefined;

    const [users, userCountRows] = await Promise.all([
      db
        .select({
          id: userT.id,
          name: userT.name,
          email: userT.email,
          emailVerified: userT.emailVerified,
          banned: userT.banned,
          banReason: userT.banReason,
          banExpires: userT.banExpires,
          createdAt: userT.createdAt,
        })
        .from(userT)
        .where(searchFilter)
        .orderBy(userT.createdAt)
        .limit(input.limit)
        .offset(offset),
      db.select({ total: count() }).from(userT).where(searchFilter),
    ]);

    // Fetch memberships for all returned users in one query
    const userIds = users.map((u) => u.id);
    const memberships = userIds.length
      ? await db
          .select({
            userId: memberT.userId,
            role: memberT.role,
            organizationId: memberT.organizationId,
            organizationName: organizationT.name,
            organizationSlug: organizationT.slug,
          })
          .from(memberT)
          .innerJoin(organizationT, sql`${memberT.organizationId} = ${organizationT.id}`)
          .where(sql`${memberT.userId} IN ${userIds}`)
      : [];

    const membershipsByUser = Map.groupBy(memberships, (m) => m.userId);

    return {
      users: users.map((u) => ({
        ...u,
        memberships: membershipsByUser.get(u.id) ?? [],
      })),
      total: userCountRows[0]?.total ?? 0,
      page: input.page,
      limit: input.limit,
    };
  });

const banUser = rootOs
  .meta({ mcp: false, audit: { action: "instanceAdmin.ban_user", resource: "user", resourceId: { fromInput: "userId" }, captureInput: ["reason"] } })
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .route({ method: "PATCH", path: "/users/ban", tags, summary: "Ban a user" })
  .input(z.object({
    userId: z.string(),
    reason: z.string().optional(),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
  }))
  .handler(async ({ input, context, errors }) => {
    const rlog = log.child({ traceId: context.traceId });
    if (input.userId === context.session.user.id) {
      throw errors.FORBIDDEN({ message: "You cannot ban yourself" });
    }
    rlog.info({ userId: input.userId, reason: input.reason }, "Banning user");
    await getDB().transaction(async (tx) => {
      await tx
        .update(userT)
        .set({
          banned: true,
          banReason: input.reason ?? null,
          banExpires: input.expiresAt ? new Date(input.expiresAt) : null,
        })
        .where(sql`${userT.id} = ${input.userId}`);
      await tx.delete(sessionT).where(sql`${sessionT.userId} = ${input.userId}`);
      await tx.update(dashboardApiKeyT).set({ enabled: false }).where(sql`${dashboardApiKeyT.userId} = ${input.userId}`);
    });
    return { success: true };
  });

const unbanUser = rootOs
  .meta({ mcp: false, audit: { action: "instanceAdmin.unban_user", resource: "user", resourceId: { fromInput: "userId" } } })
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .route({ method: "PATCH", path: "/users/unban", tags, summary: "Unban a user" })
  .input(z.object({ userId: z.string() }))
  .handler(async ({ input, context }) => {
    const rlog = log.child({ traceId: context.traceId });
    rlog.info({ userId: input.userId }, "Unbanning user");
    await getDB().transaction(async (tx) => {
      await tx
        .update(userT)
        .set({ banned: false, banReason: null, banExpires: null })
        .where(sql`${userT.id} = ${input.userId}`);
      await tx.update(dashboardApiKeyT).set({ enabled: true }).where(sql`${dashboardApiKeyT.userId} = ${input.userId}`);
    });
    return { success: true };
  });

const addUserToOrganization = rootOs
  .meta({ mcp: false, audit: { action: "instanceAdmin.add_user_to_org", resource: "member", resourceId: { fromInput: "userId" }, captureInput: ["role", "organizationId"] } })
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .route({ method: "POST", path: "/users/add-to-org", tags, summary: "Add user to organization" })
  .input(z.object({
    userId: z.string(),
    organizationId: z.string(),
    role: RoleSchema,
  }))
  .handler(async ({ input, context, errors }) => {
    const rlog = log.child({ traceId: context.traceId });
    const db = getDB();
    // Check if already a member
    const [existing] = await db
      .select({ id: memberT.id })
      .from(memberT)
      .where(memberByUserAndOrg(input.userId, input.organizationId))
      .limit(1);
    if (existing) {
      throw errors.FORBIDDEN({ message: "User is already a member of this organization" });
    }
    rlog.info(input, "Adding user to organization");
    await db.insert(memberT).values({
      id: crypto.randomUUID(),
      userId: input.userId,
      organizationId: input.organizationId,
      role: input.role,
    });
    return { success: true };
  });

const removeUserFromOrganization = rootOs
  .meta({ mcp: false, audit: { action: "instanceAdmin.remove_user_from_org", resource: "member", resourceId: { fromInput: "userId" }, captureInput: ["organizationId"] } })
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .route({ method: "DELETE", path: "/users/membership", tags, summary: "Remove user from organization" })
  .input(z.object({
    userId: z.string(),
    organizationId: z.string(),
  }))
  .handler(async ({ input, context, errors }) => {
    const rlog = log.child({ traceId: context.traceId });
    const db = getDB();

    if (await isOnlyRemainingOwner(input.userId, input.organizationId)) {
      throw errors.FORBIDDEN({ message: "Cannot remove the sole owner of an organization. Transfer ownership first." });
    }

    rlog.info(input, "Removing user from organization");
    await db
      .delete(memberT)
      .where(memberByUserAndOrg(input.userId, input.organizationId));
    return { success: true };
  });

const updateUserRole = rootOs
  .meta({ mcp: false, audit: { action: "instanceAdmin.update_user_role", resource: "member", resourceId: { fromInput: "userId" }, captureInput: ["role", "organizationId"] } })
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .route({ method: "PATCH", path: "/users/role", tags, summary: "Update user role in organization" })
  .input(z.object({
    userId: z.string(),
    organizationId: z.string(),
    role: RoleSchema,
  }))
  .handler(async ({ input, context, errors }) => {
    const rlog = log.child({ traceId: context.traceId });
    const db = getDB();

    if (input.role !== "owner" && await isOnlyRemainingOwner(input.userId, input.organizationId)) {
      throw errors.FORBIDDEN({ message: "Cannot demote the sole owner of an organization. Transfer ownership first." });
    }

    rlog.info(input, "Updating user role");
    await db
      .update(memberT)
      .set({ role: input.role })
      .where(memberByUserAndOrg(input.userId, input.organizationId));
    return { success: true };
  });

const setEmailVerified = rootOs
  .meta({ mcp: false, audit: { action: "instanceAdmin.set_email_verified", resource: "user", resourceId: { fromInput: "userId" }, captureInput: ["verified"] } })
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .route({ method: "POST", path: "/users/set-email-verified", tags, summary: "Set user email verification status" })
  .input(z.object({
    userId: z.string(),
    verified: z.boolean(),
  }))
  .handler(async ({ input, context, errors }) => {
    const rlog = log.child({ traceId: context.traceId });
    if (input.userId === context.session.user.id && !input.verified) {
      throw errors.FORBIDDEN({ message: "You cannot unverify your own email" });
    }
    rlog.info({ userId: input.userId, verified: input.verified }, "Setting email verification status");
    await getDB()
      .update(userT)
      .set({ emailVerified: input.verified })
      .where(sql`${userT.id} = ${input.userId}`);
    return { success: true };
  });

const createUser = rootOs
  .meta({ mcp: false, audit: { action: "instanceAdmin.create_user", resource: "user", resourceId: { fromOutput: "userId" }, captureInput: ["email", "name"] } })
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .route({ method: "POST", path: "/users/create", tags, summary: "Create a new user" })
  .input(z.object({
    name: z.string().min(1, "Name is required"),
    email: z.email("Invalid email address"),
  }))
  .errors({ CONFLICT: {} })
  .handler(async ({ input, context, errors }) => {
    const rlog = log.child({ traceId: context.traceId });
    if (!config.auth.internalSigninEnabled()) {
      throw errors.FORBIDDEN({ message: INTERNAL_SIGNIN_DISABLED_MESSAGE });
    }
    const temporaryPassword = generateTempPassword();
    const created = await adminCreateUser(input.email, input.name, temporaryPassword);
    if (!created.created) {
      if (created.reason === "email_taken") {
        throw errors.CONFLICT({ message: "A user with this email already exists." });
      }
      throw new Error(`Generated temporary password was rejected: ${created.reason}`);
    }
    const { userId } = created;
    await getDB()
      .update(userT)
      .set({ emailVerified: true, temporaryPassword: true })
      .where(sql`${userT.id} = ${userId}`);
    rlog.info({ userId, email: input.email }, "Admin created user");
    return { success: true, userId, temporaryPassword };
  });

const resetUserPassword = rootOs
  .meta({ mcp: false, audit: { action: "instanceAdmin.reset_user_password", resource: "user", resourceId: { fromInput: "userId" } } })
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .route({ method: "POST", path: "/users/reset-password", tags, summary: "Reset a user's password" })
  .input(z.object({ userId: z.string() }))
  .handler(async ({ input, context, errors }) => {
    const rlog = log.child({ traceId: context.traceId });
    if (!config.auth.internalSigninEnabled()) {
      throw errors.FORBIDDEN({ message: INTERNAL_SIGNIN_DISABLED_MESSAGE });
    }
    const db = getDB();
    // Look up the user's email and verify they have a credential-based account
    const [user] = await db
      .select({ email: userT.email })
      .from(userT)
      .innerJoin(accountT, sql`
        ${accountT.userId} = ${userT.id}
        AND ${accountT.providerId} = ${"credential"}
      `)
      .where(sql`${userT.id} = ${input.userId}`)
      .limit(1);
    if (!user) {
      throw errors.NOT_FOUND({ message: "User has no password-based account (may use SSO only)." });
    }
    const temporaryPassword = generateTempPassword();
    // Flagged before the reset: the reset runs outside this connection, so a
    // failing flag write afterwards would leave an admin-issued password in
    // place without the forced change on next login.
    await db.update(userT).set({ temporaryPassword: true }).where(sql`${userT.id} = ${input.userId}`);
    try {
      // Uses Better Auth's full reset flow (hashing, session revocation)
      await adminResetPassword(user.email, temporaryPassword);
    } catch (err) {
      rlog.error({ err, userId: input.userId }, "Admin password reset failed");
      throw errors.INTERNAL_SERVER_ERROR({ message: "Failed to reset password." });
    }
    rlog.info({ userId: input.userId }, "Admin reset user password");
    return { success: true, temporaryPassword };
  });

// ── Organizations ────────────────────────────────────────────────────────

const listOrganizations = rootOs
  .meta({ mcp: false })
  .use(withInstanceAdmin)
  .route({ method: "GET", path: "/organizations", tags, summary: "List all organizations" })
  .input(z.object({
    page: z.number().int().min(1).default(1),
    limit: z.number().int().min(1).max(100).default(25),
    search: z.string().optional(),
  }))
  .handler(async ({ input }) => {
    const db = getDB();
    const offset = (input.page - 1) * input.limit;
    const searchFilter = input.search
      ? sql`(${organizationT.name} ILIKE ${searchPattern(input.search)} OR ${organizationT.slug} ILIKE ${searchPattern(input.search)})`
      : undefined;

    const [orgs, orgCountRows] = await Promise.all([
      db
        .select({
          id: organizationT.id,
          name: organizationT.name,
          slug: organizationT.slug,
          logo: organizationT.logo,
          createdAt: organizationT.createdAt,
          ssoSelfManage: organizationT.ssoSelfManage,
          memberCount: sql<number>`(SELECT count(*) FROM "member" WHERE "member"."organization_id" = "organization"."id")`.as("memberCount"),
          deploymentCount: sql<number>`(SELECT count(*) FROM "deployment" WHERE "deployment"."organization_id" = "organization"."id" AND "deployment"."deleted_at" IS NULL)`.as("deploymentCount"),
          totalCapacity: sql<number>`(
            SELECT coalesce(sum("model_installation"."est_capacity"), 0)
            FROM "deployment"
            LEFT JOIN "deployment_canary" ON ${canaryOfDeployment}
            INNER JOIN "model_installation" ON ${installationOfDeployment}
            WHERE "deployment"."organization_id" = "organization"."id"
              AND "deployment"."deleted_at" IS NULL
              AND "model_installation"."deleted_at" IS NULL
          )`.as("total_capacity"),
        })
        .from(organizationT)
        .where(searchFilter)
        .orderBy(organizationT.createdAt)
        .limit(input.limit)
        .offset(offset),
      db.select({ total: count() }).from(organizationT).where(searchFilter),
    ]);

    return {
      organizations: orgs,
      total: orgCountRows[0]?.total ?? 0,
      page: input.page,
      limit: input.limit,
    };
  });

const getOrganizationMembers = rootOs
  .meta({ mcp: false })
  .use(withInstanceAdmin)
  .route({ method: "GET", path: "/organizations/members", tags, summary: "List members of an organization" })
  .input(z.object({ organizationId: z.string() }))
  .handler(async ({ input }) => {
    const members = await getDB()
      .select({
        userId: memberT.userId,
        role: memberT.role,
        memberCreatedAt: memberT.createdAt,
        userName: userT.name,
        userEmail: userT.email,
        userBanned: userT.banned,
      })
      .from(memberT)
      .innerJoin(userT, sql`${memberT.userId} = ${userT.id}`)
      .where(sql`${memberT.organizationId} = ${input.organizationId}`)
      .orderBy(memberT.createdAt);
    return { members };
  });

const setSsoSelfManage = rootOs
  .meta({ mcp: false, audit: { action: "instanceAdmin.set_sso_self_manage", resource: "organization", resourceId: { fromInput: "organizationId" }, captureInput: ["enabled"] } })
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .route({ method: "PATCH", path: "/organizations/sso-self-manage", tags, summary: "Set SSO self-management for an organization" })
  .input(z.object({
    organizationId: z.string(),
    enabled: z.boolean(),
  }))
  .handler(async ({ input, context }) => {
    const rlog = log.child({ traceId: context.traceId });
    rlog.info({ organizationId: input.organizationId, enabled: input.enabled }, "Setting SSO self-manage");
    await getDB()
      .update(organizationT)
      .set({ ssoSelfManage: input.enabled })
      .where(sql`${organizationT.id} = ${input.organizationId}`);
    return { success: true };
  });

/**
 * Remaining legacy calls, which is also the postfill's progress: rows are deleted as they convert,
 * so the count needs no separate state.
 *
 * @deprecated Serves a table that is being dropped. Removed before 1.0.0.
 */
const legacyCallStatus = rootOs
  .use(withInstanceAdmin)
  .route({ method: "GET", path: "/legacy-calls", tags, summary: "Count unconverted legacy API calls" })
  .handler(async () => ({ remaining: await countLegacyCalls() }));

/**
 * Converts one bounded chunk, so the caller drives the run and can stop between chunks.
 *
 * @deprecated Empties a table that is being dropped. Removed before 1.0.0.
 */
const convertLegacyCalls = rootOs
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .meta({ mcp: false, audit: { action: "instanceAdmin.convert_legacy_calls", resource: "organization" } })
  .route({ method: "POST", path: "/legacy-calls/convert", tags, summary: "Convert a chunk of legacy API calls" })
  .input(z.object({ chunkSize: z.number().int().min(1).max(1000).default(250) }))
  .handler(async ({ input, context }) => {
    const rlog = log.child({ traceId: context.traceId });
    const progress = await postfillLegacyCalls(input.chunkSize);
    rlog.info(progress, "Converted a chunk of legacy calls");
    return progress;
  });

/** Rows the database is still carrying itself, and whether there is a bucket to move them to. */
const mediaStorageStatus = rootOs
  .use(withInstanceAdmin)
  .route({ method: "GET", path: "/media-storage", tags, summary: "Count media stored in the database" })
  .handler(async () => ({
    remaining: await countDatabaseBackedMedia(),
    s3Configured: mediaS3Client() !== null,
  }));

const moveMedia = rootOs
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .meta({ mcp: false, audit: { action: "instanceAdmin.move_media_to_s3", resource: "organization" } })
  .route({ method: "POST", path: "/media-storage/move", tags, summary: "Move a chunk of media into S3" })
  .input(z.object({ chunkSize: z.number().int().min(1).max(500).default(50) }))
  .handler(async ({ input, context }) => {
    const rlog = log.child({ traceId: context.traceId });
    const progress = await moveMediaToS3(input.chunkSize);
    rlog.info(progress, "Moved a chunk of media into S3");
    return progress;
  });

// ── Audit reconciliation ─────────────────────────────────────────────────

const AUDIT_STREAM_ROW_CAP = 10_000;

/**
 * Deliberately not organization-scoped: the mirror carries every organization, so an
 * org-filtered view could not be diffed against what the operator's sink holds.
 */
const exportAuditStream = rootOs
  .meta({ mcp: false })
  .use(withInstanceAdmin)
  .route({ method: "GET", path: "/audit-stream", tags, summary: "Export the mirrored audit stream" })
  .input(z.object({
    fromStreamPosition: z.coerce.number().int().positive().default(1),
    toStreamPosition: z.coerce.number().int().positive().optional(),
  }))
  .handler(async ({ input, errors }) => {
    if (!hasFeature("audit-log")) {
      throw errors.FORBIDDEN({ message: "Audit log export requires an Enterprise license." });
    }
    const conditions = [sql`${auditEventT.streamPosition} >= ${input.fromStreamPosition}`];
    if (input.toStreamPosition) {
      conditions.push(sql`${auditEventT.streamPosition} <= ${input.toStreamPosition}`);
    }

    // The whole row on purpose, since this has to match what the sink was sent.
    const events = await getDB()
      .select()
      .from(auditEventT)
      .where(and(...conditions))
      .orderBy(sql`${auditEventT.streamPosition} ASC`)
      .limit(AUDIT_STREAM_ROW_CAP);

    const truncated = events.length === AUDIT_STREAM_ROW_CAP;
    return {
      events,
      truncated,
      nextStreamPosition: truncated ? events[events.length - 1]!.streamPosition + 1 : null,
    };
  });

export const instanceAdminRouter = rootOs.prefix("/instance-admin").router({
  listUsers,
  banUser,
  unbanUser,
  setEmailVerified,
  createUser,
  resetUserPassword,
  addUserToOrganization,
  removeUserFromOrganization,
  updateUserRole,
  listOrganizations,
  getOrganizationMembers,
  setSsoSelfManage,
  legacyCallStatus,
  convertLegacyCalls,
  mediaStorageStatus,
  moveMedia,
  exportAuditStream,
});
