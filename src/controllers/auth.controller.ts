import { Request, Response } from "express";
import { getCollection, toApiDocument } from "../config/db";
import { canDeliverAuthEmail, passwordResetLink, sendAuthEmail, verificationLink } from "../services/authEmail.service";
import { createPasswordAccount } from "../services/account.service";
import { hashOneTimeToken, createOneTimeToken } from "../utils/oneTimeToken";
import { hashPassword, verifyPassword } from "../utils/password";
import { signToken } from "../utils/jwt";
import { revokeToken } from "../middleware/auth";
import { recordAdminAction } from "../services/adminAudit.service";

const GENERIC_RESET_RESPONSE = "If an account exists for that email, password reset instructions will be sent.";
const GENERIC_VERIFY_RESPONSE = "If the account needs verification, a verification link will be sent.";

function emailUnavailable(res: Response) {
  if (canDeliverAuthEmail()) return false;
  res.status(503).json({ error: "Email delivery is not configured on the server." });
  return true;
}

async function sendVerification(email: string, token: string, next?: string) {
	const link = verificationLink(token, next);
  await sendAuthEmail(email, "Verify your SustainX email", `Verify your email address using this link: ${link}`, link);
}

export async function register(req: Request, res: Response) {
  const email = String(req.body.email).trim().toLowerCase();
  const users = await getCollection("User");
  if (await users.findOne({ email }, { projection: { _id: 1 } })) {
    return res.status(409).json({ error: "An account with this email already exists." });
  }

  try {
    const user = await createPasswordAccount({
      name: req.body.name,
      email,
      password: req.body.password,
      role: "STUDENT",
    });
    const token = signToken({ id: String(user._id), version: Number(user.tokenVersion ?? 0) });
    return res.status(201).json({
      message: "Account created successfully.",
      token,
      user: {
        id: String(user._id),
        name: user.name,
        email: user.email,
        role: user.role,
        avatarUrl: user.avatarUrl,
        impactPoints: user.impactPoints,
        emailVerified: true,
      },
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
      return res.status(409).json({ error: "An account with this email already exists." });
    }
    throw error;
  }
}

export async function login(req: Request, res: Response) {
  const email = String(req.body.email).trim().toLowerCase();
  const password = String(req.body.password);
  const users = await getCollection("User");
  const user = await users.findOne({ email });
  const passwordMatches = await verifyPassword(password, typeof user?.passwordHash === "string" ? user.passwordHash : undefined);

  if (!user || !passwordMatches) {
    return res.status(401).json({ error: "Invalid email or password." });
  }
  if (user.status === "SUSPENDED") return res.status(403).json({ error: "This account is disabled." });
  // Older accounts may still have been created before email verification was
  // removed. Upgrade them after a successful password check so existing auth
  // and community access guards continue to work.
  if (user.emailVerified !== true) {
    await users.updateOne(
      { _id: user._id, status: { $ne: "SUSPENDED" } },
      {
        $set: { emailVerified: true, emailVerifiedAt: new Date() },
        $unset: { verificationTokenHash: "", verificationTokenExpiresAt: "" },
      }
    );
  }
  const token = signToken({ id: String(user._id), version: Number(user.tokenVersion ?? 0) });
  return res.json({
    token,
    user: {
      id: String(user._id),
      name: user.name,
      email: user.email,
      role: user.role,
      avatarUrl: user.avatarUrl,
      impactPoints: user.impactPoints,
      emailVerified: true,
    },
  });
}

export async function verifyEmail(req: Request, res: Response) {
  const tokenHash = hashOneTimeToken(String(req.body.token));
  const result = await (await getCollection("User")).updateOne(
    { verificationTokenHash: tokenHash, verificationTokenExpiresAt: { $gt: new Date() } },
    {
      $set: { emailVerified: true, emailVerifiedAt: new Date() },
      $unset: { verificationTokenHash: "", verificationTokenExpiresAt: "" },
    }
  );
  if (!result.modifiedCount) return res.status(400).json({ error: "This verification link is invalid or expired." });
  return res.json({ message: "Email verified. You can now sign in, or request a password reset if you still need to set one." });
}

export async function resendVerification(req: Request, res: Response) {
  if (emailUnavailable(res)) return;
  const email = String(req.body.email).trim().toLowerCase();
  const users = await getCollection("User");
  const user = await users.findOne({ email, emailVerified: { $ne: true } });
  if (user) {
    const { token, tokenHash } = createOneTimeToken();
    await users.updateOne(
      { _id: user._id, emailVerified: { $ne: true } },
      { $set: { verificationTokenHash: tokenHash, verificationTokenExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) } }
    );
    try {
      await sendVerification(email, token, typeof req.body.next === "string" ? req.body.next : undefined);
    } catch (error) {
      console.error("Unable to send verification email.", error);
    }
  }
  return res.status(202).json({ message: GENERIC_VERIFY_RESPONSE });
}

export async function forgotPassword(req: Request, res: Response) {
  if (emailUnavailable(res)) return;
  const email = String(req.body.email).trim().toLowerCase();
  const users = await getCollection("User");
  const user = await users.findOne({ email, status: { $ne: "SUSPENDED" } });

  if (user) {
    const { token, tokenHash } = createOneTimeToken();
    await users.updateOne(
      { _id: user._id },
      { $set: { passwordResetTokenHash: tokenHash, passwordResetTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000) } }
    );
    const link = passwordResetLink(token);
    try {
      await sendAuthEmail(email, "Reset your SustainX password", `Reset your password using this link. It expires in one hour: ${link}`, link);
    } catch (error) {
      console.error("Unable to send password reset email.", error);
    }
  }

  return res.status(202).json({ message: GENERIC_RESET_RESPONSE });
}

export async function resetPassword(req: Request, res: Response) {
  const tokenHash = hashOneTimeToken(String(req.body.token));
  const passwordHash = await hashPassword(String(req.body.password));
  const result = await (await getCollection("User")).updateOne(
    { passwordResetTokenHash: tokenHash, passwordResetTokenExpiresAt: { $gt: new Date() }, status: { $ne: "SUSPENDED" } },
    {
      $set: { passwordHash, passwordChangedAt: new Date(), emailVerified: true, emailVerifiedAt: new Date() },
      $inc: { tokenVersion: 1 },
      $unset: { passwordResetTokenHash: "", passwordResetTokenExpiresAt: "" },
    }
  );
  if (!result.modifiedCount) return res.status(400).json({ error: "This password reset link is invalid or expired." });
  return res.json({ message: "Password reset. You can sign in with your new password." });
}

export async function logout(req: Request, res: Response) {
  if (req.authToken) await revokeToken(req.authToken);
  return res.status(204).send();
}

export async function me(req: Request, res: Response) {
  const user = await (await getCollection("User")).findOne(
    { _id: req.user!.id },
    { projection: { name: 1, email: 1, role: 1, impactPoints: 1, emailVerified: 1, avatarUrl: 1 } }
  );
  return res.json(user ? toApiDocument(user) : null);
}

export async function createAdminAccount(req: Request, res: Response) {
  const email = String(req.body.email).trim().toLowerCase();
  const users = await getCollection("User");
  if (await users.findOne({ email }, { projection: { _id: 1 } })) {
    return res.status(409).json({ error: "An account with this email already exists." });
  }

  try {
    const user = await createPasswordAccount({
      name: req.body.name,
      email,
      password: req.body.password,
      role: req.body.role,
    });
    await recordAdminAction(req.user!.id, "USER_CREATED", "USER", String(user._id), `Created ${user.role.toLowerCase()} account.`);
    return res.status(201).json({
      id: String(user._id),
      name: user.name,
      email: user.email,
      role: user.role,
      points: 0,
      activities: 0,
      status: user.status,
      emailVerified: true,
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
      return res.status(409).json({ error: "An account with this email already exists." });
    }
    throw error;
  }
}
