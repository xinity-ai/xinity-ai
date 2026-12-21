/**
 * Receives browser log events and forwards them to the server logger.
 * Disables the corresponding client transmit when removing this route.
 */

import { z } from "zod";
import type { RequestHandler } from "./$types";
import { error } from "@sveltejs/kit";
import { rootLogger } from "$lib/server/logging";
import { auth } from "$lib/server/auth-server";

const log = rootLogger.child({ name: "browser" });

const logSchema = z.object({
  level: z.enum(["debug", "trace", "error", "warn", "fatal", "info"]),
  messages: z.tuple([z.record(z.string(), z.unknown()), z.string()]).or(z.tuple([z.string()])),
  ts: z.number(),
});
/** Handles log ingestion from the browser logger. */
export const POST: RequestHandler = async ({ request }) => {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    error(401, "Sign in to send logs");
  }

  const body = await request.json();
  const logs = logSchema.safeParse(body);
  if (!logs.success) {
    log.warn({ issues: logs.error.issues }, "Invalid browser log request");
    error(400, "Invalid log request");
  }

  const { level, messages } = logs.data;
  if (messages.length > 1) {
    const obj = messages[0] as Record<string, unknown>;
    if ("name" in obj) {
      obj.name = `browser.${obj.name}`;
    }
    log[level](obj, messages[1]);
  } else {
    log[level](messages[0]);
  }

  return new Response("Ok");
};
