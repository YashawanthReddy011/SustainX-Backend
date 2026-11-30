import { randomUUID } from "node:crypto";
import { getCollection } from "../config/db";
import { hashPassword } from "../utils/password";
import type { Role } from "../types";

export async function createPasswordAccount(input: {
  name: string;
  email: string;
  password: string;
  role: Role;
}) {
  const email = input.email.trim().toLowerCase();
  const user = {
    _id: randomUUID(),
    name: input.name.trim(),
    email,
    role: input.role,
    passwordHash: await hashPassword(input.password),
    // Sign-up no longer requires email verification. Keep this flag true because
    // authenticated routes and community features use it to filter active users.
    emailVerified: true,
    emailVerifiedAt: new Date(),
    tokenVersion: 0,
    impactPoints: 0,
    status: "ACTIVE",
    createdAt: new Date(),
  };

  await (await getCollection("User")).insertOne(user);
  return user;
}
