import type { Request, Response } from "express";
import { env } from "../config/env";

export const SESSION_COOKIE_PREFIX = "sustainx_session_";
export const TAB_SESSION_HEADER = "x-tab-session";
const TAB_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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

export function isValidTabSessionId(value: unknown): value is string {
  return typeof value === "string" && TAB_SESSION_ID_PATTERN.test(value);
}

export function getTabSessionId(req: Request) {
  const value = req.headers[TAB_SESSION_HEADER];
  return typeof value === "string" && isValidTabSessionId(value) ? value : undefined;
}

function getSessionCookieName(tabSessionId: string) {
  return `${SESSION_COOKIE_PREFIX}${tabSessionId}`;
}

export function readSessionCookie(req: Request) {
  const tabSessionId = getTabSessionId(req);
  return tabSessionId ? readSessionCookieValue(req.headers.cookie, tabSessionId) : undefined;
}

export function readSessionCookieValue(header: string | undefined, tabSessionId: unknown) {
  return isValidTabSessionId(tabSessionId) ? readCookie(header, getSessionCookieName(tabSessionId)) : undefined;
}

export function hasSessionCookie(header: string | undefined) {
  if (!header) return false;
  return header.split(";").some((part) => {
    const separator = part.indexOf("=");
    const name = (separator < 0 ? part : part.slice(0, separator)).trim();
    return name.startsWith(SESSION_COOKIE_PREFIX) && isValidTabSessionId(name.slice(SESSION_COOKIE_PREFIX.length));
  });
}

export function setSessionCookie(req: Request, res: Response, token: string) {
  const tabSessionId = getTabSessionId(req);
  if (!tabSessionId) return false;
  res.cookie(getSessionCookieName(tabSessionId), token, { ...sessionCookieOptions, maxAge: 2 * 60 * 60 * 1000 });
  return true;
}

export function clearSessionCookie(req: Request, res: Response) {
  const tabSessionId = getTabSessionId(req);
  if (!tabSessionId) return false;
  res.clearCookie(getSessionCookieName(tabSessionId), sessionCookieOptions);
  return true;
}
