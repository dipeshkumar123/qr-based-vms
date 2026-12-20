import { NextFunction, Request, Response } from "express";
import jwt, { type Secret, type SignOptions } from "jsonwebtoken";
import type { AdminPayload } from "../types/express.js";
import { authConfig, serverConfig } from "../config.js";

const COOKIE_NAME = "admin_token";

function parseExpiresInMs(value: string | number): number {
  if (typeof value === "number") return value * 1000;
  const match = /^(\d+)\s*([smhd])$/i.exec(value.trim());
  if (!match) return 1000 * 60 * 60 * 2;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    s: 1000,
    m: 1000 * 60,
    h: 1000 * 60 * 60,
    d: 1000 * 60 * 60 * 24,
  };
  return amount * (multipliers[unit] ?? 1000 * 60 * 60);
}

export function signAdminJwt(payload: object, expiresIn?: string | number): string {
  if (!authConfig.jwtSecret) throw new Error("ADMIN_JWT_SECRET not set");
  const secret: Secret = authConfig.jwtSecret;
  const options: SignOptions = {
    expiresIn: (expiresIn || authConfig.jwtExpiresIn) as SignOptions["expiresIn"],
    algorithm: authConfig.jwtAlgorithm,
    issuer: authConfig.jwtIssuer,
    audience: authConfig.jwtAudience,
  };
  return jwt.sign(payload, secret, options);
}

export function verifyAdminJwt(token: string): AdminPayload | null {
  if (!authConfig.jwtSecret) return null;
  try {
    return jwt.verify(token, authConfig.jwtSecret, {
      algorithms: [authConfig.jwtAlgorithm],
      issuer: authConfig.jwtIssuer,
      audience: authConfig.jwtAudience,
    }) as AdminPayload;
  } catch {
    return null;
  }
}

export function requireAdminJwt(req: Request, res: Response, next: NextFunction): void {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) {
    res.status(401).json({ message: "Unauthorized" });
    return;
  }
  const decoded = verifyAdminJwt(token);
  if (!decoded) {
    res.status(401).json({ message: "Unauthorized" });
    return;
  }
  req.admin = decoded;
  next();
}

export function setAdminCookie(res: Response, token: string): void {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    // The production frontend uses the Vercel proxy, so the cookie is first-party.
    // SameSite=Lax blocks cross-site form POSTs.
    sameSite: "lax",
    secure: serverConfig.isProd,
    maxAge: parseExpiresInMs(authConfig.jwtExpiresIn),
    path: "/",
  });
}

export function clearAdminCookie(res: Response): void {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    secure: serverConfig.isProd,
    path: "/",
  });
}
