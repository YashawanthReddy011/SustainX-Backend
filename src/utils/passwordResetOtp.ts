import { createHmac, randomInt } from "node:crypto";
import { env } from "../config/env";

export const PASSWORD_RESET_OTP_TTL_MS = 10 * 60 * 1000;
export const PASSWORD_RESET_OTP_MAX_ATTEMPTS = 5;

export function createPasswordResetOtp() {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

export function hashPasswordResetOtp(email: string, code: string) {
  return createHmac("sha256", env.jwtSecret)
    .update(`${email}:${code}`)
    .digest("hex");
}

