import type { Request, Response } from "express";
import { env } from "../config/env";

export const SESSION_COOKIE_NAME = "sustainx_session";
const sessionCookieOptions = {
  httpOnly: true,
  secure: env.nodeEnv === "production",
  sameSite: env.nodeEnv === "production" ? "none" as const : "lax" as const,
  path: "/",
};

export function readCookie(header: string | undefined, name: string) {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    try { return decodeURIComponent(value); } catch { return undefined; }
  }
  return undefined;
}

export function readSessionCookie(req: Request) {
  return readCookie(req.headers.cookie, SESSION_COOKIE_NAME);
}

export function setSessionCookie(res: Response, token: string) {
  res.cookie(SESSION_COOKIE_NAME, token, { ...sessionCookieOptions, maxAge: 2 * 60 * 60 * 1000 });
}

export function clearSessionCookie(res: Response) {
  res.clearCookie(SESSION_COOKIE_NAME, sessionCookieOptions);
}
