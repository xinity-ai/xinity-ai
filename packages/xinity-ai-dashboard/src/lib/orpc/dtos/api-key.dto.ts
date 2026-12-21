/**
 * DTO schema for API key responses and input validation.
 */
import { z } from "zod";
import { CommonDto } from "./common.dto";
import type { ApiKeySettings } from "common-db";

export type ApiKeySettingsDto = z.infer<typeof ApiKeySettingsDto>;
export const ApiKeySettingsDto = z.object({
  enforceCollectData: z.boolean().describe("Whether collectData applies to every call, ignoring the request's store field"),
}) satisfies z.ZodType<Required<ApiKeySettings>>;

export type ApiKeyDto = z.infer<typeof ApiKeyDto>;
export const ApiKeyDto = CommonDto.extend({
  specifier: z.string().describe("Identifying start of the api key. This fulfills the role of an id, while also being the initial bits of the api key"),
  name: z.string().describe("Given name of the api key, for ease of recognition"),
  enabled: z.boolean().describe("Flag to en- or disable the api key temporarily"),
  applicationId: z.uuid().nullable().describe("Default application for this API key (optional)"),
  collectData: z.boolean().describe("Whether this API key logs call data"),
  settings: ApiKeySettingsDto,
  expiresAt: z.date().nullable().describe("When the API key stops working, null when it never expires"),
  createdByUserId: z.string().nullable().describe("User who created this API key"),
  createdByUserName: z.string().nullable().describe("Name of the user who created this API key"),
});

export type ApiKeyDetailDto = z.infer<typeof ApiKeyDetailDto>;
export const ApiKeyDetailDto = ApiKeyDto.extend({
  lastUsedAt: z.date().nullable().describe("Time of the key's newest usage event, null when none is kept"),
  lastUsedDay: z.iso.date().nullable().describe("Newest day in the daily usage summaries, set only when lastUsedAt is null"),
});

export type ApiKeyUsageDay = z.infer<typeof ApiKeyUsageDay>;
export const ApiKeyUsageDay = z.object({
  date: z.iso.date(),
  requests: z.number().describe("Successful requests"),
  inputTokens: z.number(),
  outputTokens: z.number(),
});
