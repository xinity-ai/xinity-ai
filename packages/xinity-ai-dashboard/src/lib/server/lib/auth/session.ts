import { error } from "@sveltejs/kit";
import { auth, type Session } from "$lib/server/auth-server";

export async function requireSession(headers: Headers): Promise<Session> {
  const session = await auth.api.getSession({ headers });
  if (!session) {
    error(401, "Unauthorized");
  }
  return session;
}
