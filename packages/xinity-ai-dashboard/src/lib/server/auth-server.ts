import { APIError, betterAuth, type BetterAuthPlugin, type GenericEndpointContext } from "better-auth";
import { bearer, twoFactor, organization } from "better-auth/plugins";
import { createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { sso } from "@better-auth/sso";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { sveltekitCookies } from "better-auth/svelte-kit";
import { getRequestEvent } from "$app/server";
import { twoFactorT, userT, accountT, verificationT, sessionT, passkeyT, dashboardApiKeyT, ssoProviderT, organizationT, memberT, invitationT, sql, accountOfMissingSsoProvider } from "common-db";
import { rootLogger } from "./logging";
import { omit, pick } from "$lib/util";
import { config } from "./config";
import { getDB } from "./db";
import { ac, isInstanceAdmin, isRoleAvailable, roles } from "./roles";
import type { RoleName } from "$lib/roles";
import { MULTI_ORG_LICENSE_MESSAGE, organizationLimitReached } from "$lib/server/lib/instance/organization-limit";
import { sendEmail, commonEmailProps, type AnyComponent } from "$lib/server/notifications/email";
import { notify, notifyOrgMembers } from "./notifications/notification.service";
import { NotificationType } from "./notifications/events";
import type { AuditAction } from "$lib/audit-actions";
import { emitAuthAuditEvent } from "./orpc/audit";
import { CLIENT_ADDRESS_HEADER, readClientAddress } from "$lib/server/lib/auth/client-address";
import { isEmailInProviderDomain } from "$lib/server/lib/auth/sso-domains";
import { clearTemporaryPassword } from "$lib/server/lib/auth/temporary-password";
import EmailVerificationTemplate from "$lib/components/mailTemplates/EmailVerificationTemplate.svelte";
import EmailForgotPasswordTemplate from "$lib/components/mailTemplates/EmailForgotPasswordTemplate.svelte";
import EmailInvitationTemplate from "$lib/components/mailTemplates/EmailInvitationTemplate.svelte";
import EmailEmailChangeConfirmationTemplate from "$lib/components/mailTemplates/EmailEmailChangeConfirmationTemplate.svelte";

const log = rootLogger.child({ name: "server.auth" });

function dispatchAuthEmail(args: {
  user: { email: string; id: string };
  url: string;
  logLabel: string;
  subject: string;
  template: AnyComponent;
  extraProps?: Record<string, unknown>;
}): void {
  log.info({ user: pick(args.user, "email", "id") }, args.logLabel);
  void sendEmail({
    to: args.user.email,
    subject: args.subject,
    template: args.template,
    props: { ...commonEmailProps, url: args.url, ...args.extraProps },
  }).catch(() => log.warn({ user: pick(args.user, "email", "id") }, `${args.logLabel} failed`));
}

const API_KEY_SCOPE_MESSAGE = "Dashboard API keys work on /api and /mcp only.";
export const SUSPENDED_MESSAGE = "This account has been suspended";
const apiKeyWritePaths = new Set(["/api-key/create", "/api-key/update"]);

type UserLike = { id?: string; email?: string };

const suspendedUserByRequest = new WeakMap<Request, UserLike>();

async function findBannedUser(userId: string): Promise<UserLike | null> {
  const [user] = await getDB()
    .select({ id: userT.id, email: userT.email, banned: userT.banned, banExpires: userT.banExpires })
    .from(userT)
    .where(sql`${userT.id} = ${userId}`)
    .limit(1);
  const isBanned = !!user?.banned && (!user.banExpires || user.banExpires > new Date());
  return isBanned ? pick(user, "id", "email") : null;
}

function accountSuspendedError(): APIError {
  // The sso plugin returns to the login page only for errors with a code, any other error ends on a bare 403.
  return APIError.from("FORBIDDEN", { code: "ACCOUNT_SUSPENDED", message: SUSPENDED_MESSAGE });
}

// Everything else under /sso/ is management, only reachable through the SSO procedures, which enforce the
// license, ssoSelfManage and instance admin rules. Denying by default keeps endpoints added by future plugin versions closed.
const ssoSignInPathPrefixes = ["/sso/callback", "/sso/saml2/"];

function isSsoManagementPath(path: string): boolean {
  return path.startsWith("/sso/") && !ssoSignInPathPrefixes.some((prefix) => path.startsWith(prefix));
}

// Organization changes go through the organization procedures, which audit them, notify members and clean up
// on delete. Over HTTP only reads and these browser calls stay open, so endpoints added later are closed too.
const browserOrganizationPaths = new Set(["/organization/check-slug", "/organization/set-active", "/organization/accept-invitation"]);
const ORGANIZATION_MANAGEMENT_MESSAGE = "Organizations are managed through the dashboard API.";

function isOrganizationManagementRequest(path: string, request: Request | undefined): boolean {
  return !!request
    && path.startsWith("/organization/")
    && request.method !== "GET"
    && !browserOrganizationPaths.has(path);
}

// Password endpoints share no prefix, so this lists them one by one. lib/auth/better-auth-endpoints.test.ts
// fails whenever Better Auth's endpoints change, which is the moment to check this list again.
const internalSigninPaths = new Set(["/sign-in/email", "/sign-up/email", "/request-password-reset", "/reset-password", "/change-password", "/verify-password"]);
const internalSigninPathPrefixes = ["/reset-password/", "/passkey/", "/two-factor/"];

function isInternalSigninPath(path: string): boolean {
  return internalSigninPaths.has(path) || internalSigninPathPrefixes.some((prefix) => path.startsWith(prefix));
}

export const INTERNAL_SIGNIN_DISABLED_MESSAGE = "Sign-in with email and password or passkey is disabled on this instance.";

const roleAssignmentPaths = new Set(["/organization/invite-member", "/organization/update-member-role"]);

function requestedRoles(role: unknown): string[] {
  const values = Array.isArray(role) ? role : [role];
  return values
    .filter((value): value is string => typeof value === "string")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim());
}

function isKnownRole(role: string): role is RoleName {
  return Object.hasOwn(roles, role);
}

// One-time tokens to allow specific server-initiated calls to pass through auth hooks.
const greenlitCallIds = new Set<string>();
/**
 * Generates a one-time greenlit call id for server-initiated actions.
 * The id is consumed by the auth middleware and then invalidated.
 */
export function getGreenlitCallId() {
  const id = crypto.randomUUID();
  greenlitCallIds.add(id);
  return id;
}

// Admin-initiated password resets: suppress the email and capture the token.
// The sendResetPassword callback resolves the pending promise with the token
// instead of sending an email, keyed by a one-time resetId passed via redirectTo.
const pendingAdminResets = new Map<string, (token: string) => void>();
const ADMIN_RESET_TOKEN_TIMEOUT_MS = 10_000;
// An admin reset issues the temporary password, so it must not clear the flag a user's own reset does.
const adminResetUserEmails = new Set<string>();

/**
 * Resets a user's password via Better Auth's standard reset flow without
 * sending the reset email. Works by:
 * 1. Calling requestPasswordReset with a special redirectTo containing a resetId
 * 2. The sendResetPassword callback detects the prefix, captures the token, skips the email
 * 3. Immediately consuming the token with resetPassword to set the new password
 *
 * This preserves Better Auth's password hashing, session revocation, and
 * verification token lifecycle.
 */
export async function adminResetPassword(email: string, newPassword: string) {
  const resetId = crypto.randomUUID();
  const tokenPromise = new Promise<string>((resolve, reject) => {
    pendingAdminResets.set(resetId, resolve);
    // Safety timeout: if the callback never fires, clean up and reject
    setTimeout(() => {
      if (pendingAdminResets.delete(resetId)) {
        reject(new Error("Admin password reset timed out waiting for token"));
      }
    }, ADMIN_RESET_TOKEN_TIMEOUT_MS);
  });
  await auth.api.requestPasswordReset({
    body: { email, redirectTo: `__admin_reset__:${resetId}` },
  });
  const token = await tokenPromise;
  adminResetUserEmails.add(email.toLowerCase());
  try {
    await auth.api.resetPassword({
      body: { newPassword, token },
    });
  } finally {
    adminResetUserEmails.delete(email.toLowerCase());
  }
}

export async function adminCreateUser(
  email: string,
  name: string,
  password: string,
): Promise<{ created: true; userId: string } | { created: false; reason: "password_too_short" | "password_too_long" | "email_taken" }> {
  const ctx = await auth.$context;
  const { minPasswordLength, maxPasswordLength } = ctx.password.config;
  if (password.length < minPasswordLength) {
    return { created: false, reason: "password_too_short" };
  }
  if (password.length > maxPasswordLength) {
    return { created: false, reason: "password_too_long" };
  }

  const normalizedEmail = email.toLowerCase();

  const existing = await ctx.internalAdapter.findUserByEmail(normalizedEmail);
  if (existing) {
    return { created: false, reason: "email_taken" };
  }

  const hash = await ctx.password.hash(password);
  const user = await ctx.internalAdapter.createUser({
    email: normalizedEmail,
    name,
    emailVerified: false,
  }, { method: "admin" });
  if (!user) {
    throw new Error("Failed to create user");
  }

  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: "credential",
    accountId: user.id,
    password: hash,
  });

  return { created: true, userId: user.id };
}

function sendWelcomeNotification(user: { id: string; name: string }): void {
  log.info({ userId: user.id }, "Sending welcome notification after email verification");
  void notify({
    type: NotificationType.welcome,
    userId: user.id,
    data: {
      userName: user.name,
      appName: config.appName,
      appUrl: config.origin,
    },
  });
}

type AuthResult = { returned?: unknown; newSession?: unknown };

function redirectTarget(returned: unknown): URL | null {
  const location = isAPIError(returned) ? new Headers(returned.headers).get("location") : null;
  return location === null ? null : new URL(location, config.origin);
}

function wasAccepted({ returned }: AuthResult): boolean {
  const redirect = redirectTarget(returned);
  if (redirect) {
    return !redirect.searchParams.has("error");
  }
  return !isAPIError(returned);
}

function refusalReason({ returned }: AuthResult): string | null {
  const redirect = redirectTarget(returned);
  if (redirect) {
    return redirect.searchParams.get("error_description") ?? redirect.searchParams.get("error");
  }
  return isAPIError(returned) ? returned.message : null;
}

function openedSession({ newSession }: AuthResult): boolean {
  return !!newSession;
}

async function findUserOfTwoFactorChallenge(ctx: GenericEndpointContext): Promise<UserLike | null> {
  const challengeCookie = ctx.context.createAuthCookie("two_factor");
  const challengeId = await ctx.getSignedCookie(challengeCookie.name, ctx.context.secret);
  const challenge = challengeId ? await ctx.context.internalAdapter.findVerificationValue(challengeId) : null;
  return challenge ? ctx.context.internalAdapter.findUserById(challenge.value) : null;
}

async function findUserOfPasskey(ctx: GenericEndpointContext): Promise<UserLike | null> {
  const credentialID = ctx.body?.response?.id;
  if (typeof credentialID !== "string") {
    return null;
  }
  const usedPasskey = await ctx.context.adapter.findOne<{ userId: string }>({
    model: "passkey",
    where: [{ field: "credentialID", value: credentialID }],
  });
  return usedPasskey ? ctx.context.internalAdapter.findUserById(usedPasskey.userId) : null;
}

type SignInMethod = "password" | "totp" | "backup_code" | "passkey";

type AuthAuditPath = {
  action: AuditAction;
  succeeded: (result: AuthResult) => boolean;
  recordRefusal?: boolean;
  findRefusedUser?: (ctx: GenericEndpointContext) => Promise<UserLike | null>;
  signInMethod?: SignInMethod;
  sharedWithTwoFactorSetup?: boolean;
};

const signIn = { action: "account.sign_in", succeeded: openedSession, recordRefusal: true } as const;
const twoFactorSignIn = { ...signIn, findRefusedUser: findUserOfTwoFactorChallenge, sharedWithTwoFactorSetup: true } as const;

const AUTH_AUDIT_PATHS: Record<string, AuthAuditPath> = {
  "/two-factor/enable": { action: "account.enable_2fa", succeeded: wasAccepted },
  "/two-factor/disable": { action: "account.disable_2fa", succeeded: wasAccepted },
  "/sign-in/email": { ...signIn, signInMethod: "password" },
  "/two-factor/verify-totp": { ...twoFactorSignIn, signInMethod: "totp" },
  "/two-factor/verify-backup-code": { ...twoFactorSignIn, signInMethod: "backup_code" },
  "/passkey/verify-authentication": { ...signIn, findRefusedUser: findUserOfPasskey, signInMethod: "passkey" },
  "/sign-out": { action: "account.sign_out", succeeded: wasAccepted },
  "/sign-up/email": { action: "account.sign_up", succeeded: wasAccepted },
  "/request-password-reset": { action: "account.request_password_reset", succeeded: wasAccepted },
  "/verify-email": { action: "account.verify_email", succeeded: wasAccepted },
};

const ssoSignIn: AuthAuditPath = { action: "account.sign_in_sso", succeeded: openedSession, recordRefusal: true };

const AUTH_AUDIT_PREFIXES: Array<{ prefix: string; config: AuthAuditPath }> = [
  { prefix: "/sso/callback", config: ssoSignIn },
  { prefix: "/sso/saml2/callback", config: ssoSignIn },
  { prefix: "/sso/saml2/sp/acs", config: ssoSignIn },
];

function matchAuditPath(path: string): AuthAuditPath | undefined {
  const exact = AUTH_AUDIT_PATHS[path];
  if (exact) {
    return exact;
  }
  for (const { prefix, config } of AUTH_AUDIT_PREFIXES) {
    if (path === prefix || path.startsWith(prefix + "/")) {
      return config;
    }
  }
  return undefined;
}

function resolveAuthUser(ctx: {
  context?: { session?: { user?: UserLike }; newSession?: { user?: UserLike } };
  body?: { email?: string };
}, refusedUser: UserLike | null): { actorId: string | null; actorLabel: string | null; resourceId: string | null } {
  const user = refusedUser ?? ctx.context?.newSession?.user ?? ctx.context?.session?.user;
  if (user?.id) {
    return { actorId: user.id, actorLabel: user.email ?? null, resourceId: user.id };
  }
  const email = ctx.body?.email;
  if (typeof email === "string") {
    return { actorId: null, actorLabel: email, resourceId: null };
  }
  return { actorId: null, actorLabel: null, resourceId: null };
}

type AuthRequest = { headers?: Headers; request?: Request; params?: Record<string, string | undefined> };

type AccountEvent = {
  action: AuditAction;
  actorId: string | null;
  actorLabel: string | null;
  resourceId: string | null;
  result: "success" | "failure";
  signInMethod?: SignInMethod;
  error?: string | null;
};

function emitAccountEvent({ headers, request, params }: AuthRequest, { signInMethod, error, ...event }: AccountEvent): void {
  const requestHeaders = headers ?? request?.headers;
  const isServerInitiated = !requestHeaders;
  if (isServerInitiated) {
    return;
  }
  const ssoProviderId = params?.providerId;
  const context = {
    ...(ssoProviderId && { providerId: ssoProviderId }),
    ...(signInMethod && { method: signInMethod }),
    ...(error && { error }),
  };
  emitAuthAuditEvent({
    ...event,
    resource: "account",
    ipAddress: readClientAddress(requestHeaders),
    userAgent: requestHeaders.get("user-agent"),
    context: Object.keys(context).length > 0 ? context : null,
  });
}

async function resolveRefusedUser(ctx: GenericEndpointContext, { findRefusedUser }: AuthAuditPath): Promise<UserLike | null> {
  const suspendedUser = ctx.request && suspendedUserByRequest.get(ctx.request);
  return suspendedUser ?? await findRefusedUser?.(ctx) ?? null;
}

const recordAuthAudit = createAuthMiddleware(async (ctx) => {
  const auditPath = matchAuditPath(ctx.path);
  if (!auditPath) {
    return;
  }
  const isSignedInAlready = !!ctx.context.session;
  const isTwoFactorSetup = auditPath.sharedWithTwoFactorSetup && isSignedInAlready;
  if (isTwoFactorSetup) {
    return;
  }
  const succeeded = auditPath.succeeded(ctx.context);
  const refused = !succeeded && !wasAccepted(ctx.context);
  const isRecorded = succeeded || (refused && auditPath.recordRefusal);
  if (!isRecorded) {
    return;
  }
  const refusedUser = refused ? await resolveRefusedUser(ctx, auditPath) : null;
  const { actorId, actorLabel, resourceId } = resolveAuthUser(ctx as any, refusedUser);
  const isUserKnown = !!actorId || !!actorLabel;
  if (succeeded && !isUserKnown) {
    return;
  }
  emitAccountEvent(ctx, {
    action: auditPath.action,
    actorId,
    actorLabel,
    resourceId,
    result: succeeded ? "success" : "failure",
    signInMethod: auditPath.signInMethod,
    error: refusalReason(ctx.context),
  });
});

const loadSessionBeforeSignOutDeletesIt = createAuthMiddleware(async (ctx) => {
  await getSessionFromCtx(ctx, { disableRefresh: true, disableCookieCache: true });
});

const authAuditPlugin = {
  id: "auth-audit",
  hooks: {
    before: [{ matcher: ({ path }) => path === "/sign-out", handler: loadSessionBeforeSignOutDeletesIt }],
    after: [{ matcher: () => true, handler: recordAuthAudit }],
  },
} satisfies BetterAuthPlugin;

function recordSsoSignUp(user: { id: string; email: string }, ctx: AuthRequest & { path: string }): void {
  if (matchAuditPath(ctx.path) !== ssoSignIn) {
    return;
  }
  emitAccountEvent(ctx, {
    action: "account.sign_up",
    actorId: user.id,
    actorLabel: user.email,
    resourceId: user.id,
    result: "success",
  });
}

const signInRateLimit = { window: 10, max: config.auth.signInRateLimit };
const signInRateLimitRules = {
  "/sign-in/**": signInRateLimit,
  "/two-factor/**": signInRateLimit,
  "/passkey/verify-authentication": signInRateLimit,
  "/sso/**": signInRateLimit,
};

export const auth = betterAuth({
  appName: config.appName,
  baseURL: config.origin,
  secret: config.auth.secret,
  rateLimit: {
    enabled: config.nodeEnv === "production",
    customRules: signInRateLimitRules,
  },
  advanced: {
    // Session rows and rate-limit buckets read the address the adapter already
    // resolved, so Better Auth never trusts a forwarded header on its own.
    ipAddress: { ipAddressHeaders: [CLIENT_ADDRESS_HEADER] },
  },
  session: {
    expiresIn: 60 * 60 * 24 * 30, // 30 days
    updateAge: 60 * 60 * 24, // refresh session if older than 1 day
    cookieCache: {
      enabled: true,
      maxAge: 5 * 60, // cache session in cookie for 5 minutes to reduce DB lookups
    },
  },
  databaseHooks: {
    user: {
      create: {
        async after(user, ctx) {
          if (ctx) {
            recordSsoSignUp(user, ctx);
          }
        },
      },
    },
    session: {
      create: {
        async before(session, ctx) {
          const bannedUser = await findBannedUser(session.userId);
          if (bannedUser) {
            if (ctx?.request) {
              suspendedUserByRequest.set(ctx.request, bannedUser);
            }
            throw accountSuspendedError();
          }
        },
      },
    },
  },
  database: drizzleAdapter(getDB(), {
    provider: "pg", // or "mysql", "sqlite"
    transaction: true,
    schema: {
      user: userT,
      twoFactor: twoFactorT,
      session: sessionT,
      account: accountT,
      verification: verificationT,
      passkey: passkeyT,
      organization: organizationT,
      member: memberT,
      invitation: invitationT,
      apikey: dashboardApiKeyT,
      ssoProvider: ssoProviderT,
    },
  }),
  user: {
    changeEmail: {
      enabled: false,
      async sendChangeEmailConfirmation({ user, newEmail, url }) {
        dispatchAuthEmail({
          user, url,
          logLabel: "Send change email",
          subject: "Confirm your email change",
          template: EmailEmailChangeConfirmationTemplate,
          extraProps: { newEmail },
        });
      },
    }
  },
  account: {
    accountLinking: {
      enabled: true,
    },
  },
  emailAndPassword: {
    enabled: true,
    autoSignIn: true,
    revokeSessionsOnPasswordReset: true,
    async onPasswordReset({ user }) {
      if (!adminResetUserEmails.has(user.email.toLowerCase())) {
        await clearTemporaryPassword(user.id);
      }
    },
    requireEmailVerification: !!config.mail,
    disableSignUp: false,
    async sendResetPassword({ url, user, token }) {
      const redirectTo = new URL(url).searchParams.get("callbackURL") ?? "";
      const [, resetId] = decodeURIComponent(redirectTo).match(/^__admin_reset__:(.+)$/) ?? [];
      if (resetId) {
        const resolve = pendingAdminResets.get(resetId);
        if (resolve) {
          resolve(token);
          pendingAdminResets.delete(resetId);
        }
        return;
      }
      dispatchAuthEmail({
        user, url,
        logLabel: "Send reset password",
        subject: "Reset your password",
        template: EmailForgotPasswordTemplate,
      });
    },
  },
  emailVerification: {
    sendOnSignUp: !!config.mail,
    autoSignInAfterVerification: true,
    async sendVerificationEmail({ user, url }) {
      dispatchAuthEmail({
        user, url,
        logLabel: "Send verification Email",
        subject: "Verify your email",
        template: EmailVerificationTemplate,
      });
    },
    async afterEmailVerification(user) {
      sendWelcomeNotification(user);
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      // On an HTTP request the api-key plugin would turn the key into a fresh session of its user on every
      // endpoint. /api and /mcp reach Better Auth through direct auth.api calls, which carry no request.
      if (ctx.request?.headers.get("x-api-key")) {
        throw new APIError("FORBIDDEN", { message: API_KEY_SCOPE_MESSAGE });
      }

      // A cookie-cached session outlives the ban for a few minutes, but a key minted in that window must not.
      if (apiKeyWritePaths.has(ctx.path)) {
        const userId = (await getSessionFromCtx(ctx))?.user.id ?? ctx.body?.userId;
        if (userId && await findBannedUser(userId)) {
          throw accountSuspendedError();
        }
      }

      if (isInternalSigninPath(ctx.path) && !config.auth.internalSigninEnabled()) {
        throw new APIError("FORBIDDEN", { message: INTERNAL_SIGNIN_DISABLED_MESSAGE });
      }

      if (ctx.query?.greenlitCallId && greenlitCallIds.has(ctx.query.greenlitCallId)) {
        greenlitCallIds.delete(ctx.query.greenlitCallId);
        return;
      }

      // Gate signup: when SIGNUP_ENABLED is false, only allow users with pending invitations
      if (ctx.path === "/sign-up/email" && !config.auth.signupEnabled()) {
        const email = ctx.body?.email;
        if (email) {
          const invitations = await getDB()
            .select({ expiresAt: invitationT.expiresAt })
            .from(invitationT)
            .where(sql`
              lower(${invitationT.email}) = ${String(email).toLowerCase()}
            AND
              ${invitationT.status} = ${"pending"}
            `);
          const now = new Date();
          if (!invitations.some((invitation) => invitation.expiresAt > now)) {
            throw new APIError("FORBIDDEN", {
              message: "Registration is currently invite-only. Contact an administrator for an invitation.",
            });
          }
          log.info({ email }, "Allowing invited user to sign up in invite-only mode");
        }
      }

      if (ctx.path === "/api-key/update" && ctx.body && "metadata" in ctx.body) {
        throw new APIError("BAD_REQUEST", {
          message: "Updating API key metadata is not allowed.",
        });
      }

      if (ctx.path === "/api-key/create") {
        throw new APIError("BAD_REQUEST", {
          message: "API key creation is only allowed server-side.",
        });
      }

      if (isOrganizationManagementRequest(ctx.path, ctx.request)) {
        throw new APIError("FORBIDDEN", { message: ORGANIZATION_MANAGEMENT_MESSAGE });
      }

      if (isSsoManagementPath(ctx.path)) {
        throw new APIError("FORBIDDEN", {
          message: "SSO providers are managed through the dashboard API.",
        });
      }

      if (ctx.path === "/organization/create" && await organizationLimitReached()) {
        throw new APIError("FORBIDDEN", { message: MULTI_ORG_LICENSE_MESSAGE });
      }

      if (roleAssignmentPaths.has(ctx.path)) {
        const unlicensed = requestedRoles(ctx.body?.role).find((role) => isKnownRole(role) && !isRoleAvailable(role));
        if (unlicensed) {
          throw new APIError("FORBIDDEN", {
            message: `The "${unlicensed}" role requires a paid license. Upgrade at xinity.ai/xinity-pricing.`,
          });
        }
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      const changedUser = ctx.context.newSession?.user ?? ctx.context.session?.user;
      if (ctx.path === "/change-password" && changedUser && !(ctx.context.returned instanceof APIError)) {
        await clearTemporaryPassword(changedUser.id);
      }
    }),
  },
  trustedOrigins: config.nodeEnv === "development" ? ["*"] : [
    config.origin,
    "https://accounts.google.com",
    "https://oauth2.googleapis.com",
    "https://openidconnect.googleapis.com",
    "https://login.microsoftonline.com",
    "https://graph.microsoft.com",
    ...config.trustedOrigins,
  ],

  plugins: [
    twoFactor(),
    passkey({
      rpName: "Xinity",
      origin: config.origin,
      rpID: new URL(config.origin).hostname,
    }),
    bearer(),
    apiKey({
      rateLimit: { enabled: false },
      enableMetadata: true,
      enableSessionForAPIKeys: true,
      schema: {
        apikey: {
          fields: {
            referenceId: "userId",
          },
        },
      },
    }),
    sso({
      organizationProvisioning: {
        defaultRole: "pending" as "member",
      },
      defaultOverrideUserInfo: true,
      provisionUserOnEveryLogin: true,
      async provisionUser({ user, provider }) {
        const domainVerified = "domainVerified" in provider && provider.domainVerified === true;
        if (user.emailVerified || !domainVerified || !isEmailInProviderDomain(user.email, provider.domain)) {
          return;
        }
        await getDB().update(userT).set({ emailVerified: true }).where(sql`${userT.id} = ${user.id}`);
        // The sso plugin writes this same object into the session cookie cache right after this callback.
        user.emailVerified = true;
      },
      domainVerification: {
        enabled: true,
        tokenPrefix: "xinity-sso",
      },
    }),
    organization({
      allowUserToCreateOrganization: (user) => config.auth.multiTenantMode || isInstanceAdmin(user.email),
      ac,
      roles,
      cancelPendingInvitationsOnReInvite: true,
      requireEmailVerificationOnInvitation: !!config.mail,
      organizationHooks: {
        // Deleting an organization cascades to its SSO providers, but not to the accounts that sign in through them.
        async afterDeleteOrganization() {
          await getDB().delete(accountT).where(accountOfMissingSsoProvider);
        },
        async afterAcceptInvitation({ member, user, organization }) {
          void notifyOrgMembers({
            type: NotificationType.member_joined,
            organizationId: organization.id,
            excludeUserId: user.id,
            data: {
              memberName: user.name,
              eventType: "joined",
              role: member.role,
              orgName: organization.name,
              dashboardUrl: `${config.origin}/organizations/`,
            },
          });
        },
      },
      // disableOrganizationDeletion: true,
      async sendInvitationEmail(data) {
        const encodedEmail = encodeURIComponent(data.email);
        const url = `${config.origin}/organizations/accept-invitation-${data.invitation.id}/?email=${encodedEmail}`
        log.info({
          invitationId: data.invitation.id,
          organizationId: data.organization.id,
          email: data.email,
          inviterId: data.inviter.user.id,
        }, "Send invitation email");
        void sendEmail({
          to: data.email,
          subject: `You've been invited to join ${data.organization.name}`,
          template: EmailInvitationTemplate,
          props: {
            ...commonEmailProps,
            url,
            inviterName: data.inviter.user.name || data.inviter.user.email,
            orgName: data.organization.name,
            loginUrl: `${config.origin}/login/?email=${encodedEmail}&tab=signup`,
          },
        }).catch(() => log.warn({ invitationId: data.invitation.id, email: data.email }, "Send invitation email failed"));
      },
    }),
    // Must stay after twoFactor, which revokes the session a correct password opened until the code is entered.
    authAuditPlugin,
    sveltekitCookies(getRequestEvent),
  ],
});

log.info(
  { ...omit(auth.options, "plugins", "secret"), secret: auth.options.secret ? "[redacted]" : "[unset]" },
  "Starting with better-auth options",
);

export type Session = typeof auth.$Infer.Session;
