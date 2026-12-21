import { rootOs, withOrganization, requirePermission, auditMiddleware } from "../root";
import { z } from "zod";
import { ApiKeyDetailDto, ApiKeyDto, ApiKeySettingsDto, ApiKeyUsageDay } from "$lib/orpc/dtos/api-key.dto";
import { commonInputFilter } from "$lib/orpc/dtos/common.dto";
import { sql, max, aiApiKeyT, aiApplicationT, apiKeyVerifier, userT, usageEventT, usageSummaryT, DEFAULT_API_KEY_SETTINGS, type AnyColumn, type ApiKeySettings } from "common-db";
import { generateApiKey } from "$lib/server/lib/auth/api-key";
import { pick } from "$lib/util";
import { getDB } from "$lib/server/db";
import { rootLogger } from "$lib/server/logging";
import { hasOrgPermission } from "$lib/server/lib/auth/permissions";
import type { Session } from "$lib/server/auth-server";

const log = rootLogger.child({ name: "api-key.procedure" });


const matchActiveApiKeyInOrg = (keyId: string, orgId: string) =>
  sql`${aiApiKeyT.id} = ${keyId}
    AND ${aiApiKeyT.organizationId} = ${orgId}
    AND ${aiApiKeyT.deletedAt} IS NULL`;

const requireChangeableKey = rootOs
  .$context<App.Locals & { session: Session; activeOrganizationId: string }>()
  .middleware(async ({ context, next, errors }, input: { id: string }) => {
    const [key] = await getDB()
      .select({ createdByUserId: aiApiKeyT.createdByUserId })
      .from(aiApiKeyT)
      .where(matchActiveApiKeyInOrg(input.id, context.activeOrganizationId))
      .limit(1);
    if (!key) {
      throw errors.NOT_FOUND({ message: "API key not found" });
    }
    const createdTheKey = key.createdByUserId === context.session.user.id;
    if (!createdTheKey && !(await hasOrgPermission(context.request.headers, context.activeOrganizationId, { apiKey: ["manageAny"] }))) {
      throw errors.FORBIDDEN({ message: "Only the key's creator and the organization's owners and admins can change this key" });
    }
    return next();
  });

const listedColumns = pick(aiApiKeyT, "name", "enabled", "collectData", "settings", "expiresAt", "specifier", "createdAt", "id", "applicationId", "createdByUserId");

function withDefaultSettings<Key extends { settings: ApiKeySettings }>(key: Key) {
  return { ...key, settings: { ...DEFAULT_API_KEY_SETTINGS, ...key.settings } };
}

const FutureExpiryInput = z.coerce.date()
  .refine((expiresAt) => expiresAt.getTime() > Date.now(), "An expiry must lie in the future")
  .describe("When the API key stops working");

const tags = ["LLM API Key"];

export const createApiKey = rootOs
  .use(withOrganization)
  .use(requirePermission({ apiKey: ["create"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "apiKey.create", resource: "apiKey", resourceId: { fromOutput: "id" }, captureInput: ["name", "expiresAt"] } })
  .route({ path: "/", method: "POST", tags, summary: "Create LLM API Key" })
  .input(
    ApiKeyDto.omit({ specifier: true, id: true, applicationId: true, collectData: true, settings: true, expiresAt: true, createdByUserId: true, createdByUserName: true, ...commonInputFilter }).extend({
      createApplication: z.object({
        name: z.string(),
        description: z.string().optional(),
      }).optional(),
      applicationId: z.uuid().optional(),
      expiresAt: FutureExpiryInput.optional(),
    })
  )
  .errors({
    CONFLICT: {},
    NOT_FOUND: {},
  })
  .handler(async ({ input, context, errors }) => {
    const rlog = log.child({ traceId: context.traceId });
    rlog.info({ keyName: input.name, org: context.activeOrganizationId }, "Creating new API key")

    let applicationId: string | null = input.applicationId ?? null;
    const { specifier, fullKey } = generateApiKey();

    const id = await getDB().transaction(async (tx) => {
      if (applicationId) {
        const [application] = await tx
          .select({ id: aiApplicationT.id })
          .from(aiApplicationT)
          .where(sql`
            ${aiApplicationT.id} = ${applicationId}
            AND ${aiApplicationT.organizationId} = ${context.activeOrganizationId}
            AND ${aiApplicationT.deletedAt} IS NULL
          `)
          .limit(1);
        if (!application) {
          throw errors.NOT_FOUND({ message: "Application not found" })
        }
      } else if (input.createApplication) {
        const [newApp] = await tx
          .insert(aiApplicationT)
          .values({
            name: input.createApplication.name,
            description: input.createApplication.description,
            organizationId: context.activeOrganizationId,
          })
          .returning();
        if (!newApp) throw new Error("Insert into aiApplicationT returned no row");
        applicationId = newApp.id;
      }

      const [key] = await tx
        .insert(aiApiKeyT)
        .values({
          name: input.name,
          enabled: input.enabled,
          expiresAt: input.expiresAt,
          applicationId,
          organizationId: context.activeOrganizationId,
          createdByUserId: context.session.user.id,
          specifier,
          hash: apiKeyVerifier(fullKey),
        })
        .returning({ id: aiApiKeyT.id });
      if (!key) throw new Error("Insert into aiApiKeyT returned no row");
      return key.id;
    });
    return {
      id,
      fullKey,
      name: input.name,
      specifier,
      applicationId,
    };
  });

const listApiKey = rootOs.use(withOrganization)
  .use(requirePermission({ apiKey: ["read"] }))
  .route({ path: "/", tags, method: "GET", summary: "List LLM API Keys" })
  .handler(async ({ context }) => {
    const keys = await getDB()
      .select({
        ...listedColumns,
        createdByUserName: userT.name,
      })
      .from(aiApiKeyT)
      .leftJoin(userT, sql`${userT.id} = ${aiApiKeyT.createdByUserId}`)
      .where(sql`
        ${aiApiKeyT.organizationId} = ${context.activeOrganizationId}
        AND ${aiApiKeyT.deletedAt} IS NULL
      `)
      .orderBy(sql`${aiApiKeyT.createdAt} DESC, ${aiApiKeyT.id} DESC`)
      .limit(400);
    return keys.map(withDefaultSettings);
  });

const getApiKey = rootOs.use(withOrganization)
  .use(requirePermission({ apiKey: ["read"] }))
  .route({ path: "/{id}", tags, method: "GET", summary: "Get LLM API Key" })
  .input(ApiKeyDto.pick({ id: true }))
  .output(ApiKeyDetailDto)
  .errors({ NOT_FOUND: {} })
  .handler(async ({ context, input, errors }) => {
    const db = getDB();
    const [[key], [newestEvent], [newestSummary]] = await Promise.all([
      db.select({ ...listedColumns, updatedAt: aiApiKeyT.updatedAt, createdByUserName: userT.name })
        .from(aiApiKeyT)
        .leftJoin(userT, sql`${userT.id} = ${aiApiKeyT.createdByUserId}`)
        .where(matchActiveApiKeyInOrg(input.id, context.activeOrganizationId))
        .limit(1),
      db.select({ at: max(usageEventT.createdAt) })
        .from(usageEventT)
        .where(sql`${usageEventT.apiKeyId} = ${input.id} AND ${usageEventT.organizationId} = ${context.activeOrganizationId}`),
      db.select({ day: max(usageSummaryT.date) })
        .from(usageSummaryT)
        .where(sql`${usageSummaryT.apiKeyId} = ${input.id} AND ${usageSummaryT.organizationId} = ${context.activeOrganizationId}`),
    ]);
    if (!key) {
      throw errors.NOT_FOUND({ message: "API key not found" });
    }
    const lastUsedAt = newestEvent?.at ?? null;
    return {
      ...withDefaultSettings(key),
      lastUsedAt,
      lastUsedDay: lastUsedAt ? null : newestSummary?.day ?? null,
    };
  });

const usageOfApiKey = rootOs.use(withOrganization)
  .use(requirePermission({ apiKey: ["read"] }))
  .route({ path: "/{id}/usage", tags, method: "GET", summary: "Get daily usage of an LLM API Key" })
  .input(ApiKeyDto.pick({ id: true }).extend({
    days: z.coerce.number().int().min(1).max(366).default(30).describe("Number of days up to and including today"),
  }))
  .output(z.array(ApiKeyUsageDay))
  .errors({ NOT_FOUND: {} })
  .handler(async ({ context, input, errors }) => {
    const db = getDB();
    const [key] = await db.select({ id: aiApiKeyT.id })
      .from(aiApiKeyT)
      .where(matchActiveApiKeyInOrg(input.id, context.activeOrganizationId))
      .limit(1);
    if (!key) {
      throw errors.NOT_FOUND({ message: "API key not found" });
    }

    // Days come from the database clock, the same one DATE(created_at) used when summaries were rolled up.
    const firstDay = sql`CURRENT_DATE - ${input.days - 1}::int`;
    const countsTokens = (modelType: AnyColumn) => sql`${modelType} IS DISTINCT FROM 'image'`;
    const rows = await db.execute<{ date: string; requests: string; input_tokens: string; output_tokens: string }>(sql`
      WITH events AS (
        SELECT DATE(${usageEventT.createdAt}) AS day,
          COUNT(*) FILTER (WHERE ${usageEventT.success}) AS requests,
          COALESCE(SUM(${usageEventT.inputTokens}) FILTER (WHERE ${countsTokens(usageEventT.modelType)}), 0) AS input_tokens,
          COALESCE(SUM(${usageEventT.outputTokens}) FILTER (WHERE ${countsTokens(usageEventT.modelType)}), 0) AS output_tokens
        FROM ${usageEventT}
        WHERE ${usageEventT.apiKeyId} = ${input.id} AND ${usageEventT.createdAt} >= ${firstDay}
        GROUP BY 1
      ), summaries AS (
        SELECT ${usageSummaryT.date} AS day,
          SUM(${usageSummaryT.totalCalls}) AS requests,
          COALESCE(SUM(${usageSummaryT.inputTokens}) FILTER (WHERE ${countsTokens(usageSummaryT.modelType)}), 0) AS input_tokens,
          COALESCE(SUM(${usageSummaryT.outputTokens}) FILTER (WHERE ${countsTokens(usageSummaryT.modelType)}), 0) AS output_tokens
        FROM ${usageSummaryT}
        WHERE ${usageSummaryT.organizationId} = ${context.activeOrganizationId}
          AND ${usageSummaryT.apiKeyId} = ${input.id}
          AND ${usageSummaryT.date} >= ${firstDay}
        GROUP BY 1
      )
      SELECT to_char(days.day, 'YYYY-MM-DD') AS date,
        COALESCE(events.requests, 0) + COALESCE(summaries.requests, 0) AS requests,
        COALESCE(events.input_tokens, 0) + COALESCE(summaries.input_tokens, 0) AS input_tokens,
        COALESCE(events.output_tokens, 0) + COALESCE(summaries.output_tokens, 0) AS output_tokens
      FROM generate_series(${firstDay}, CURRENT_DATE, INTERVAL '1 day') AS days(day)
      LEFT JOIN events ON events.day = days.day
      LEFT JOIN summaries ON summaries.day = days.day
      ORDER BY days.day
    `);
    return rows.map((row) => ({
      date: row.date,
      requests: Number(row.requests),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
    }));
  });

const updateApiKey = rootOs
  .use(withOrganization)
  .use(requirePermission({ apiKey: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "apiKey.update", resource: "apiKey", resourceId: { fromInput: "id" }, captureInput: ["name"] } })
  .route({ method: "PATCH", path: "/{id}", tags, summary: "Update LLM API Key" })
  .input(ApiKeyDto.pick({ id: true, name: true }).extend({
    applicationId: z.uuid().nullable().optional(),
  }))
  .use(requireChangeableKey)
  .errors({
    NOT_FOUND: {},
  })
  .handler(async ({ context, input, errors }) => {
    const set: Record<string, unknown> = { name: input.name };

    if (input.applicationId !== undefined) {
      if (input.applicationId !== null) {
        const [app] = await getDB()
          .select({ id: aiApplicationT.id })
          .from(aiApplicationT)
          .where(sql`
            ${aiApplicationT.id} = ${input.applicationId}
            AND ${aiApplicationT.organizationId} = ${context.activeOrganizationId}
            AND ${aiApplicationT.deletedAt} IS NULL
          `)
          .limit(1);
        if (!app) {
          throw errors.NOT_FOUND({ message: "Application not found" });
        }
      }
      set.applicationId = input.applicationId;
    }

    await getDB()
      .update(aiApiKeyT)
      .set(set)
      .where(matchActiveApiKeyInOrg(input.id, context.activeOrganizationId));
  });

const deleteApiKey = rootOs
  .use(withOrganization)
  .use(requirePermission({ apiKey: ["delete"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "apiKey.delete", resource: "apiKey", resourceId: { fromInput: "id" } } })
  .route({ method: "DELETE", path: "/{id}", tags, summary: "Soft Delete LLM API Key" })
  .input(ApiKeyDto.pick({ id: true }))
  .use(requireChangeableKey)
  .handler(async ({ context, input }) => {
    const rlog = log.child({ traceId: context.traceId });
    rlog.info(input, "Soft deleting api key")
    await getDB()
      .update(aiApiKeyT)
      .set({ deletedAt: new Date() })
      .where(matchActiveApiKeyInOrg(input.id, context.activeOrganizationId));
  });

const toggleEnabled = rootOs
  .use(withOrganization)
  .use(requirePermission({ apiKey: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "apiKey.toggle_enabled", resource: "apiKey", resourceId: { fromInput: "id" }, captureInput: ["enabled"] } })
  .route({ method: "PATCH", path: "/{id}/toggle-enabled", tags, summary: "Enable/Disable LLM API Key" })
  .input(ApiKeyDto.pick({ id: true }).extend({ enabled: z.boolean().optional() }))
  .use(requireChangeableKey)
  .handler(async ({ context, input, errors }) => {
    let enabled = input.enabled;
    const keySelector = matchActiveApiKeyInOrg(input.id, context.activeOrganizationId);
    if (typeof enabled !== "boolean") {
      const [apiKey] = await getDB()
        .select(pick(aiApiKeyT, "enabled"))
        .from(aiApiKeyT)
        .where(keySelector)
        .limit(1);
      if (!apiKey) throw errors.NOT_FOUND({ message: "API key not found" });
      enabled = !apiKey.enabled;
    }
    await getDB().update(aiApiKeyT).set({ enabled }).where(keySelector);
  });

const toggleCollectData = rootOs
  .use(withOrganization)
  .use(requirePermission({ apiKey: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "apiKey.toggle_collect_data", resource: "apiKey", resourceId: { fromInput: "id" }, captureInput: ["collectData"] } })
  .route({ method: "PATCH", path: "/{id}/toggle-collect-data", tags, summary: "Toggle data collection for API key" })
  .input(ApiKeyDto.pick({ id: true }).extend({ collectData: z.boolean() }))
  .use(requireChangeableKey)
  .handler(async ({ context, input }) => {
    await getDB()
      .update(aiApiKeyT)
      .set({ collectData: input.collectData })
      .where(matchActiveApiKeyInOrg(input.id, context.activeOrganizationId));
  });

const updateSettings = rootOs
  .use(withOrganization)
  .use(requirePermission({ apiKey: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "apiKey.update_settings", resource: "apiKey", resourceId: { fromInput: "id" }, captureInput: ["expiresAt", "collectData", "settings"] } })
  .route({ method: "PATCH", path: "/{id}/settings", tags, summary: "Update settings of an LLM API Key" })
  .input(ApiKeyDto.pick({ id: true }).extend({
    collectData: ApiKeyDto.shape.collectData.optional(),
    settings: ApiKeySettingsDto.partial().optional().describe("Settings to change, the others keep their values"),
    expiresAt: FutureExpiryInput.nullable().optional().describe("When the API key stops working, null to remove the expiry"),
  }).refine(
    ({ expiresAt, collectData, settings }) => [expiresAt, collectData, settings].some((value) => value !== undefined),
    "Give at least one setting to change",
  ))
  .use(requireChangeableKey)
  .errors({ NOT_FOUND: {} })
  .handler(async ({ context, input, errors }) => {
    const { id, settings, ...columns } = input;
    const updated = await getDB()
      .update(aiApiKeyT)
      .set({
        ...columns,
        ...(settings && { settings: sql`${aiApiKeyT.settings} || ${JSON.stringify(settings)}::jsonb` }),
      })
      .where(matchActiveApiKeyInOrg(id, context.activeOrganizationId))
      .returning({ id: aiApiKeyT.id });
    if (updated.length === 0) {
      throw errors.NOT_FOUND({ message: "API key not found" });
    }
  });

const rotateApiKey = rootOs
  .use(withOrganization)
  .use(requirePermission({ apiKey: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "apiKey.rotate", resource: "apiKey", resourceId: { fromInput: "id" } } })
  .route({ method: "POST", path: "/{id}/rotate", tags, summary: "Rotate the secret of an LLM API Key" })
  .input(ApiKeyDto.pick({ id: true }))
  .use(requireChangeableKey)
  .output(ApiKeyDto.pick({ id: true, specifier: true }).extend({
    fullKey: z.string().describe("The new secret, returned only this once. The old secret keeps working until the gateway's cached entry for it expires, 2 minutes by default"),
  }))
  .errors({ NOT_FOUND: {} })
  .handler(async ({ context, input, errors }) => {
    const { specifier, fullKey } = generateApiKey();
    const updated = await getDB()
      .update(aiApiKeyT)
      .set({ specifier, hash: apiKeyVerifier(fullKey) })
      .where(matchActiveApiKeyInOrg(input.id, context.activeOrganizationId))
      .returning({ id: aiApiKeyT.id });
    if (updated.length === 0) {
      throw errors.NOT_FOUND({ message: "API key not found" });
    }
    return { id: input.id, specifier, fullKey };
  });

export const apiKeyRouter = rootOs.prefix("/api-key").router({
  create: createApiKey,
  list: listApiKey,
  get: getApiKey,
  usage: usageOfApiKey,
  update: updateApiKey,
  updateSettings,
  rotate: rotateApiKey,
  delete: deleteApiKey,
  toggleEnabled,
  toggleCollectData,
});
