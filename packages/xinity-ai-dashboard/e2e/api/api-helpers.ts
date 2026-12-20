/**
 * Shared helpers for dashboard API tests.
 * Reuses the session cookies saved by global-setup (owner.json) to avoid
 * creating extra sessions that would invalidate the browser tests' state.
 */
import { existsSync, readFileSync } from "node:fs";
import { API_KEY_STATE, STORAGE_STATE, BASE_URL, type StorageState } from "../utils/test-data";
import { ensureE2EReady } from "../guard";

export type SetupState = {
  ownerApiKey: string;
  orgId: string;
  orgSlug: string;
}

let _state: SetupState | null = null;

export async function getSetupState(): Promise<SetupState> {
  await ensureE2EReady();

  if (_state) return _state;

  if (!existsSync(API_KEY_STATE)) {
    throw new Error(`Setup state not found at ${API_KEY_STATE}. Run setup first.`);
  }

  const parsed = JSON.parse(readFileSync(API_KEY_STATE, "utf-8")) as SetupState;
  if (!parsed.orgId) {
    throw new Error("Org ID is empty. Setup may have failed. Delete .auth/ and re-run.");
  }
  _state = parsed;
  return parsed;
}

const cookiesByState = new Map<string, string>();

async function getStoredCookies(storagePath: string): Promise<string> {
  const cached = cookiesByState.get(storagePath);
  if (cached) return cached;

  await ensureE2EReady();

  if (!existsSync(storagePath)) {
    throw new Error(`Storage state not found at ${storagePath}. Run setup first.`);
  }

  const storageState = JSON.parse(readFileSync(storagePath, "utf-8")) as StorageState;
  const cookies = storageState.cookies
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
  cookiesByState.set(storagePath, cookies);
  return cookies;
}

export function apiUrl(path: string): string {
  return `${BASE_URL}${path}`;
}

async function fetchAs(storagePath: string, path: string, init?: RequestInit): Promise<Response> {
  const cookies = await getStoredCookies(storagePath);
  return fetch(apiUrl(path), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Origin: BASE_URL,
      Cookie: cookies,
      ...init?.headers,
    },
  });
}

/** Make an authenticated request to the dashboard API as the owner. */
export function ownerFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetchAs(STORAGE_STATE.owner, path, init);
}

/** Make an authenticated request to the dashboard API as a member of the owner's org. */
export function memberFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetchAs(STORAGE_STATE.member, path, init);
}
