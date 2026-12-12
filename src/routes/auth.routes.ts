import { Router } from "express";
import type { Request } from "express";
import { z } from "zod";
import {
  forgotPassword,
  login,
  logout,
  me,
  register,
  resendVerification,
  resetPassword,
  verifyEmail,
} from "../controllers/auth.controller";
import { auth, requireTabSession } from "../middleware/auth";
import { authRateLimit } from "../middleware/authRateLimit";
import { validate } from "../middleware/validate";

const router = Router();
const emailSchema = z.string().trim().email().max(254);
const emailRateLimitIdentity = (req: Request) =>
  typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
const passwordSchema = z.string().min(12).max(128);
const studentProfileSchema = z.object({
  collegeName: z.string().trim().min(2).max(150),
  department: z.string().trim().min(2).max(100),
  semester: z.number().int().min(1).max(12),
  studentId: z.string().trim().min(2).max(100),
});
const returnPathSchema = z.string().max(2048).refine((value) => {
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  try {
    return new URL(value, "https://sustainx.invalid").origin === "https://sustainx.invalid";
  } catch {
    return false;
  }
}).optional();

router.post(
  "/register",
  requireTabSession,
  authRateLimit(5, 15 * 60 * 1000),
  validate(z.object({
    name: z.string().trim().min(2).max(100),
    email: emailSchema,
    password: passwordSchema,
    accountType: z.enum(["STUDENT", "COMMUNITY"]).optional(),
    studentProfile: studentProfileSchema.optional(),
  }).superRefine((data, context) => {
    if (data.accountType === "STUDENT" && !data.studentProfile) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["studentProfile"], message: "Student registration requires college, department, semester, and student ID." });
    }
  })),
  register
);
router.post(
  "/login",
  requireTabSession,
  authRateLimit(5, 15 * 60 * 1000, emailRateLimitIdentity),
  validate(z.object({
    email: emailSchema,
    password: z.string().min(1).max(128),
    portal: z.enum(["STUDENT", "COMMUNITY", "ADMIN"]),
    accessKey: z.string().max(200).optional(),
  })),
  login
);
router.post("/verify-email", authRateLimit(10, 15 * 60 * 1000), validate(z.object({ token: z.string().min(32).max(128) })), verifyEmail);
router.post("/resend-verification", authRateLimit(3, 15 * 60 * 1000), validate(z.object({ email: emailSchema, next: returnPathSchema })), resendVerification);
router.post("/forgot-password", authRateLimit(3, 15 * 60 * 1000), validate(z.object({ email: emailSchema })), forgotPassword);
router.post(
  "/reset-password",
  authRateLimit(5, 15 * 60 * 1000),
  validate(z.object({ email: emailSchema, code: z.string().regex(/^\d{6}$/), password: passwordSchema })),
  resetPassword
);
router.get("/me", auth, me);
router.post("/logout", logout);

export default router;
