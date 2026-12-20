import { error, isHttpError, isRedirect } from "@sveltejs/kit";
import { call, ORPCError } from "@orpc/server";
import type { PageServerLoad } from "./$types";
import { router } from "$lib/server/orpc/router";
import type { ApplicationDto } from "$lib/orpc/dtos/application.dto";
import { DEFAULT_USAGE_RANGE, USAGE_RANGES, type UsageRange } from "./usage-ranges";

function usageRangeOf(param: string | null): UsageRange {
  return USAGE_RANGES.find((range) => String(range.days) === param) ?? DEFAULT_USAGE_RANGE;
}

export const load: PageServerLoad = async ({ params, parent, locals, url, depends }) => {
  depends("resource:apikeys");
  const { activeOrganizationId } = await parent();
  if (!activeOrganizationId) {
    return { key: null };
  }

  const range = usageRangeOf(url.searchParams.get("days"));
  try {
    const [key, usage, applications] = await Promise.all([
      call(router.apiKey.get, { id: params.id }, { context: locals }),
      call(router.apiKey.usage, { id: params.id, days: range.days }, { context: locals }),
      call(router.application.list, {}, { context: locals }).catch((err): ApplicationDto[] => {
        if (isRedirect(err) || isHttpError(err)) throw err;
        return [];
      }),
    ]);
    return { key, usage, range, applications };
  } catch (err) {
    if (err instanceof ORPCError && err.code === "NOT_FOUND") {
      error(404, "API key not found");
    }
    throw err;
  }
};
