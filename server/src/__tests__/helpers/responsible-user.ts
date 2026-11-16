import { authUsers, companyMemberships, type Db } from "@paperclipai/db";

export async function seedResponsibleUserMembership(
  db: Db,
  companyId: string,
  principalId = "responsible-user",
): Promise<void> {
  // Admission intersects agent authority with an existing responsible user
  // and that user's active company membership.
  await db.insert(authUsers).values({
    id: principalId,
    name: "Fixture user",
    email: `${principalId}@example.test`,
    createdAt: new Date(),
    updatedAt: new Date(),
  }).onConflictDoNothing();
  await db.insert(companyMemberships).values({
    companyId,
    principalType: "user",
    principalId,
    membershipRole: "owner",
    status: "active",
  });
}
