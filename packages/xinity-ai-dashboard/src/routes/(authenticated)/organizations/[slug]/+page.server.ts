import type { PageServerLoad } from "./$types";
import { auth } from "$lib/server/auth-server";
import { redirect } from "@sveltejs/kit";
import { memberT, organizationT, sql } from "common-db";
import { getDB } from "$lib/server/db";
import type { RoleName } from "$lib/roles";
import { config } from "$lib/server/config";
import { hasOrgPermission } from "$lib/server/lib/auth/permissions";

export const load: PageServerLoad = async ({ params, request, parent }) => {
  const { user, session } = await parent();
  const { slug } = params;

  // Get organization by slug
  const organizations = await auth.api.listOrganizations({
    headers: request.headers,
  });

  const organization = organizations?.find((org) => org.slug === slug);

  if (!organization) {
    throw redirect(302, "/organizations/");
  }

  const canViewInvitations = await hasOrgPermission(request.headers, organization.id, { invitation: ["create"] });

  const [fullOrg, invitations, [activeMember], [orgRow]] = await Promise.all([
    auth.api.getFullOrganization({
      headers: request.headers,
      query: { organizationId: organization.id },
    }),
    canViewInvitations
      ? auth.api.listInvitations({
        headers: request.headers,
        query: { organizationId: organization.id },
      })
      : null,
    getDB().select({ role: memberT.role }).from(memberT).where(sql`
      ${memberT.userId} = ${user.id}
      AND
      ${memberT.organizationId} = ${organization.id}
    `).limit(1),
    getDB().select({ ssoSelfManage: organizationT.ssoSelfManage }).from(organizationT).where(sql`${organizationT.id} = ${organization.id}`).limit(1),
  ]);

  if (!fullOrg) {
    throw redirect(302, "/organizations/");
  }

  return {
    organization: fullOrg,
    invitations,
    currentUserRole: activeMember?.role as RoleName || null,
    ssoSelfManage: orgRow?.ssoSelfManage ?? false,
    isActiveOrganization: session.activeOrganizationId === organization.id,
    mailConfigured: !!config.mail,
  };
};
