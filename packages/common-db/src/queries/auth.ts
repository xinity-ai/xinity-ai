import { sql } from "drizzle-orm";
import { accountT, ssoProviderT } from "../schema/auth";

/** The provider id Better Auth gives an email and password account. */
const CREDENTIAL_PROVIDER_ID = "credential";

/**
 * The account links a user to an SSO provider that no longer exists. Sign-in finds an account by
 * provider id alone, so a provider registered later under the same id would sign in as its user.
 * Needs `account` in the query. Use in the WHERE of a delete from `account`.
 */
export const accountOfMissingSsoProvider = sql`
  ${accountT.providerId} <> ${CREDENTIAL_PROVIDER_ID}
  AND NOT EXISTS (SELECT 1 FROM ${ssoProviderT} WHERE ${ssoProviderT.providerId} = ${accountT.providerId})
`;
