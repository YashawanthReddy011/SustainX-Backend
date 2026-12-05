import { randomUUID } from "node:crypto";
import { getCollection } from "../config/db";
import { hashPassword } from "../utils/password";
import { ADMIN_PERMISSIONS } from "../utils/adminPermissions";
import type { Role } from "../types";

export async function createPasswordAccount(input: {
  name: string;
  email: string;
  password: string;
  role: Role;
  phoneNumber?: string;
  department?: string;
  studentProfile?: {
    collegeName: string;
    department: string;
    semester: number;
    studentId: string;
  };
}) {
  const email = input.email.trim().toLowerCase();
  const now = new Date();
  const user = {
    _id: randomUUID(),
    name: input.name.trim(),
    email,
    role: input.role,
    ...(input.phoneNumber?.trim() ? { phoneNumber: input.phoneNumber.trim() } : {}),
    ...(input.department?.trim() ? { department: input.department.trim() } : {}),
    ...(input.role === "ADMIN" ? { permissions: [...ADMIN_PERMISSIONS] } : {}),
    ...(input.studentProfile ? { studentProfile: input.studentProfile } : {}),
    avatarUrl: "",
    passwordHash: await hashPassword(input.password),
    // Sign-up no longer requires email verification. Keep this flag true because
    // authenticated routes and community features use it to filter active users.
    emailVerified: true,
    emailVerifiedAt: now,
    tokenVersion: 0,
    impactPoints: 0,
    status: "ACTIVE",
    createdAt: now,
    updatedAt: now,
  };

  await (await getCollection("User")).insertOne(user);
  return user;
}
