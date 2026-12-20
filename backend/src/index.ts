import "./config.js"; // Load env vars first
import express, { type RequestHandler } from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import cookieParser from "cookie-parser";
import pinoHttpModule from "pino-http";
import path from "path";

// pino-http may export default or named depending on module resolution
const pinoHttp = (pinoHttpModule as any).default || pinoHttpModule;
import { randomUUID } from "crypto";
import { ensureDatabaseConnection, pool } from "./db/pool.js";
import { runMigration } from "./db/migrate.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { requireAdmin } from "./middleware/requireAdmin.js";
import visitorRoutes from "./routes/visitorRoutes.js";
import aiRoutes from "./routes/aiRoutes.js";
import analyticsRoutes from "./routes/analyticsRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";
import biometricRoutes from "./routes/biometricRoutes.js";
import uploadRoutes from "./routes/uploadRoutes.js";
import { logger } from "./utils/logger.js";
import { asyncHandler } from "./utils/asyncHandler.js";
import { serverConfig, authConfig } from "./config.js";
import {
  startAnalyticsReliabilityMonitor,
  stopAnalyticsReliabilityMonitor,
} from "./services/analyticsAlertService.js";
import type { IncomingMessage } from "http";

async function bootstrap() {
  const app = express();

  // Render/Vercel terminate TLS in front of the app. Trust one proxy hop so
  // rate limits use the real client IP and req.protocol reports https.
  app.set("trust proxy", 1);

  // ── Request ID & structured logging ──────────────────────────────
  app.use(
    pinoHttp({
      logger,
      genReqId: (req: IncomingMessage) => (req as any).id || randomUUID(),
      autoLogging: {
        ignore: (req: IncomingMessage) => {
          // Don't log health/ready checks (noisy in k8s)
          const url = (req as any).originalUrl || (req as any).url || "";
          return url === "/health" || url === "/ready";
        },
      },
      customProps: (req: IncomingMessage) => ({
        requestId: (req as any).id,
      }),
    })
  );

  // ── Security ─────────────────────────────────────────────────────
  app.use(
    cors({
      origin: serverConfig.corsOrigin,
      credentials: true,
    })
  );
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    })
  );
  app.use(cookieParser());

  // ── Rate limiting (before body parsing) ──────────────────────────
  const apiLimiter = rateLimit({
    windowMs: 60_000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use("/api", apiLimiter);

  // Registration-specific rate limit (more restrictive)
  const registrationLimiter = rateLimit({
    windowMs: 15 * 60_000,       // 15 minutes
    max: 30,                      // 30 registrations per window
    message: { message: "Too many registrations, please try again later" },
    standardHeaders: true,
    legacyHeaders: false,
  });
  const registrationOnlyLimiter: RequestHandler = (req, res, next) => {
    // Apply strict throttling only to public registration endpoint: POST /api/visitors
    if (req.method === "POST" && req.path === "/") {
      registrationLimiter(req, res, next);
      return;
    }
    next();
  };
  app.use("/api/visitors", registrationOnlyLimiter);

  // Admin login rate limit (brute-force protection)
  const loginLimiter = rateLimit({
    windowMs: 15 * 60_000,
    max: 10,
    message: { message: "Too many login attempts, please try again later" },
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use("/api/admin/login", loginLimiter);

  // ── Body parsing ─────────────────────────────────────────────────
  // 20 MB covers a 15 MB base64 face photo plus JSON overhead.
  app.use(express.json({ limit: "20mb" }));
  app.use(express.urlencoded({ extended: true, limit: "2mb" }));

  if (!serverConfig.isProd && !authConfig.adminApiKey) {
    logger.warn("ADMIN_API_KEY is not set; admin endpoints will be disabled.");
  }

  // ── Health & readiness probes ────────────────────────────────────
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.get("/ready", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ready" });
    } catch {
      res.status(503).json({ status: "degraded" });
    }
  });

  // ── Database migration (admin only) ──────────────────────────────
  app.post(
    "/migrate",
    requireAdmin,
    asyncHandler(async (_req, res) => {
      await runMigration();
      res.json({ message: "Migration completed successfully" });
    })
  );

  // ── Static file serving for uploads (admin only) ─────────────────
  const uploadDir = path.resolve(serverConfig.uploadDir);
  app.use("/uploads", requireAdmin, express.static(uploadDir));

  // ── API routes ───────────────────────────────────────────────────
  app.use("/api/admin", adminRoutes);
  app.use("/api", visitorRoutes);
  app.use("/api/ai", aiRoutes);
  app.use("/api/analytics", analyticsRoutes);
  app.use("/api/biometric", biometricRoutes);
  app.use("/api", uploadRoutes);

  // ── 404 handler for unmatched routes ─────────────────────────────
  app.use((_req, res) => {
    res.status(404).json({ message: "Not found" });
  });

  // ── Global error handler ─────────────────────────────────────────
  app.use(errorHandler);

  // ── Database connection with retry ───────────────────────────────
  await ensureDatabaseConnection();

  const server = app.listen(serverConfig.port, () => {
    logger.info(`II-VMS backend running on port ${serverConfig.port} (${serverConfig.nodeEnv})`);
  });

  startAnalyticsReliabilityMonitor();

  // ── Graceful shutdown ────────────────────────────────────────────
  const shutdown = async (signal: string) => {
    logger.info(`${signal} received, shutting down gracefully...`);
    stopAnalyticsReliabilityMonitor();

    // Stop accepting new connections
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    logger.info("HTTP server closed");

    // Drain the database pool
    await pool.end();
    logger.info("Database pool closed");

    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Handle unhandled rejections gracefully
  process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason }, "Unhandled promise rejection");
  });
}

bootstrap().catch((error) => {
  logger.fatal({ err: error }, "Failed to start server");
  process.exit(1);
});
