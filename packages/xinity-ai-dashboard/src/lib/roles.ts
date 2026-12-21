/**
 * Client-safe role and access control definitions.
 * This file can be imported on both client and server.
 */
import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, memberAc, ownerAc } from "better-auth/plugins/organization/access";

/**
 * Define the resources and actions for the application.
 * This extends the default organization resources (organization, member, invitation).
 */
const customResourcePermissions = {
  apiKey: ["create", "update", "delete", "read"],
  apiCall: ["read", "update", "delete"],
  callRating: ["create", "update", "delete", "read"],
  modelDeployment: ["create", "update", "delete", "read"],
  model: ["create", "update", "delete", "read"],
  aiApplication: ["create", "update", "delete", "read"],
} as const;

/**
 * Owner/admin grants beyond full member access. An entry replaces the member's list for its resource.
 * Without apiKey "manageAny", update and delete apply only to keys the user created.
 */
const restrictedResourcePermissions = {
  apiKey: [...customResourcePermissions.apiKey, "manageAny"],
  auditLog: ["read"],
} as const;

const statement = {
  ...defaultStatements,
  ...customResourcePermissions,
  ...restrictedResourcePermissions,
} as const;

export const ac = createAccessControl(statement);

const fullAccessPermissions = customResourcePermissions;

export const owner = ac.newRole({ ...fullAccessPermissions, ...restrictedResourcePermissions, ...ownerAc.statements });
export const admin = ac.newRole({ ...fullAccessPermissions, ...restrictedResourcePermissions, ...adminAc.statements });
export const member = ac.newRole({ ...fullAccessPermissions, ...memberAc.statements });

export const labeler = ac.newRole({
  callRating: ["create", "delete", "update", "read"],
  apiCall: ["read"],
  model: ["read"],
  aiApplication: ["read"],
  ...memberAc.statements,
});

export const viewer = ac.newRole({
  apiCall: ["read"],
  modelDeployment: ["read"],
  model: ["read"],
  callRating: ["read"],
  aiApplication: ["read"],
  ...memberAc.statements,
});

export const pending = ac.newRole({
  ...memberAc.statements,
});

export const roles = {
  owner,
  admin,
  member,
  labeler,
  viewer,
  pending,
};

export type RoleName = keyof typeof roles;

export const roleLabels: Record<RoleName, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  labeler: "Labeler",
  viewer: "Viewer",
  pending: "Pending",
};

export const roleBadgeVariant: Record<RoleName, "default" | "secondary" | "destructive" | "outline"> = {
  owner: "default",
  admin: "default",
  member: "secondary",
  labeler: "outline",
  viewer: "outline",
  pending: "outline",
};
