import { Request, Response } from "express";
import { getCollection, toApiDocument } from "../config/db";
import { canDeliverAuthEmail, sendAuthEmail, verificationLink } from "../services/authEmail.service";
import { createPasswordAccount } from "../services/account.service";
import { hashOneTimeToken, createOneTimeToken } from "../utils/oneTimeToken";
import { hashPassword, verifyPassword } from "../utils/password";
import { signToken } from "../utils/jwt";
import { getRequestToken, resolveTokenUser, revokeToken } from "../middleware/auth";
import { clearSessionCookie, setSessionCookie } from "../utils/sessionCookie";
import { recordAdminAction } from "../services/adminAudit.service";
import { matchesPortalAccessKey, type LoginPortal } from "../utils/portalAccess";
import {
  createPasswordResetOtp,
  hashPasswordResetOtp,
  PASSWORD_RESET_OTP_MAX_ATTEMPTS,
  PASSWORD_RESET_OTP_TTL_MS,
} from "../utils/passwordResetOtp";

const GENERIC_RESET_RESPONSE = "If an account exists for that email, a password reset code will be sent.";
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
      role: req.body.accountType === "COMMUNITY" ? "COMMUNITY" : "STUDENT",
      ...(req.body.accountType === "STUDENT" && req.body.studentProfile ? { studentProfile: req.body.studentProfile } : {}),
    });
    const token = signToken({ id: String(user._id), version: Number(user.tokenVersion ?? 0) });
    setSessionCookie(req, res, token);
    return res.status(201).json({
      message: "Account created successfully.",
      user: {
        id: String(user._id),
        name: user.name,
        email: user.email,
        role: user.role,
        avatarUrl: user.avatarUrl,
        impactPoints: user.impactPoints,
        emailVerified: true,
        ...(user.studentProfile ? { studentProfile: user.studentProfile } : {}),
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
  const portal = req.body.portal as LoginPortal;
  const users = await getCollection("User");
  const user = await users.findOne({ email });
  const passwordMatches = await verifyPassword(password, typeof user?.passwordHash === "string" ? user.passwordHash : undefined);

  if (!user || !passwordMatches) {
    return res.status(401).json({ error: "Invalid email or password." });
  }
  if (user.status === "SUSPENDED") return res.status(403).json({ error: "This account is disabled." });
  const loginPortal = portal;
	// Student and Community are both non-admin entry points. Keep the saved
	// account role authoritative instead of rejecting an otherwise valid login
	// because the selector was set to the other non-admin option.
	if (loginPortal === "ADMIN" && user.role !== "ADMIN") {
		return res.status(403).json({ error: "This account is not an Admin account. Admin accounts must be provisioned through the authorized Admin setup." });
	}
	if ((loginPortal === "STUDENT" || loginPortal === "COMMUNITY") && user.role === "ADMIN") {
		return res.status(403).json({ error: "This is an Admin account. Select Admin to continue to the Admin Portal." });
	}
	if (loginPortal !== "ADMIN" && user.role !== "STUDENT" && user.role !== "COMMUNITY") {
		return res.status(403).json({ error: "These credentials do not match a supported account type." });
  }
  if (!matchesPortalAccessKey(loginPortal, String(req.body.accessKey ?? ""))) {
    return res.status(403).json({ error: "The access key is invalid or not configured for this portal." });
  }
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
  setSessionCookie(req, res, token);
  return res.json({
    user: {
      id: String(user._id),
      name: user.name,
      email: user.email,
      role: user.role,
      avatarUrl: user.avatarUrl,
      impactPoints: user.impactPoints,
      isDemo: user.isDemo === true,
      emailVerified: true,
      ...(user.studentProfile ? { studentProfile: user.studentProfile } : {}),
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
    const code = createPasswordResetOtp();
    await users.updateOne(
      { _id: user._id },
      {
        $set: {
          passwordResetOtpHash: hashPasswordResetOtp(email, code),
          passwordResetOtpExpiresAt: new Date(Date.now() + PASSWORD_RESET_OTP_TTL_MS),
          passwordResetOtpAttempts: 0,
        },
        $unset: { passwordResetTokenHash: "", passwordResetTokenExpiresAt: "" },
      }
    );
    try {
      await sendAuthEmail(
        email,
        "Your SustainX password reset code",
        `Use this one-time code to reset your SustainX password: ${code}\nIt expires in 10 minutes.`,
        code
      );
    } catch (error) {
      console.error("Unable to send password reset email.", error);
    }
  }

  return res.status(202).json({ message: GENERIC_RESET_RESPONSE });
}

export async function resetPassword(req: Request, res: Response) {
  const email = String(req.body.email).trim().toLowerCase();
  const codeHash = hashPasswordResetOtp(email, String(req.body.code));
  const passwordHash = await hashPassword(String(req.body.password));
  const users = await getCollection("User");
  const now = new Date();
  const result = await users.updateOne(
    {
      email,
      passwordResetOtpHash: codeHash,
      passwordResetOtpExpiresAt: { $gt: now },
      passwordResetOtpAttempts: { $lt: PASSWORD_RESET_OTP_MAX_ATTEMPTS },
      status: { $ne: "SUSPENDED" },
    },
    {
      $set: { passwordHash, passwordChangedAt: new Date(), emailVerified: true, emailVerifiedAt: new Date() },
      $inc: { tokenVersion: 1 },
      $unset: {
        passwordResetOtpHash: "",
        passwordResetOtpExpiresAt: "",
        passwordResetOtpAttempts: "",
        passwordResetTokenHash: "",
        passwordResetTokenExpiresAt: "",
      },
    }
  );

  if (!result.modifiedCount) {
    await users.updateOne(
      {
        email,
        passwordResetOtpHash: { $ne: codeHash },
        passwordResetOtpExpiresAt: { $gt: now },
        passwordResetOtpAttempts: { $lt: PASSWORD_RESET_OTP_MAX_ATTEMPTS },
        status: { $ne: "SUSPENDED" },
      },
      { $inc: { passwordResetOtpAttempts: 1 } }
    );
    return res.status(400).json({ error: "The code is invalid or expired. Request a new code and try again." });
  }
  return res.json({ message: "Password reset. You can sign in with your new password." });
}

export async function logout(req: Request, res: Response) {
  const token = getRequestToken(req);
  if (token) {
    try {
      const resolved = await resolveTokenUser(token);
      if (resolved) await revokeToken(resolved.token);
    } catch {
      // Clearing the browser cookie still succeeds if MongoDB is unavailable.
    }
  }
  clearSessionCookie(req, res);
  return res.status(204).send();
}

export async function me(req: Request, res: Response) {
  const user = await (await getCollection("User")).findOne(
    { _id: req.user!.id },
    { projection: { name: 1, email: 1, role: 1, impactPoints: 1, isDemo: 1, emailVerified: 1, avatarUrl: 1, studentProfile: 1 } }
  );
  return res.json(user ? toApiDocument(user) : null);
}

export async function createAdminAccount(req: Request, res: Response) {
	if (req.body.role === "ADMIN") {
		return res.status(403).json({ error: "Only the single initial administrator can be provisioned through authorized Admin setup." });
	}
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
      phoneNumber: req.body.phoneNumber,
      department: req.body.department,
    });
    await recordAdminAction(req.user!.id, "USER_CREATED", "USER", String(user._id), `Created ${user.role.toLowerCase()} account.`);
    return res.status(201).json({
      id: String(user._id),
      name: user.name,
      email: user.email,
      role: user.role,
      phoneNumber: user.phoneNumber,
      department: user.department,
      permissions: user.permissions,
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
