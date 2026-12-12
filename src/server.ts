import "./config/loadEnv";

import cors from "cors";
import express from "express";
import helmet from "helmet";
import http from "node:http";
import { isIP } from "node:net";
import { Server as SocketServer } from "socket.io";

import { env } from "./config/env";
import { ensureAuthIndexes, resolveTokenUser } from "./middleware/auth";
import { ChatServiceError, consumeChatMessageRateLimit, ensureChatIndexes, getChatPresenceRecipientIds, getChatRoomForSocket, getChatSettings, markSocketMessageDelivered, markSocketMessageRead, sendConversationMessage } from "./services/chat.service";
import { ensureAdminAuditIndex } from "./services/adminAudit.service";
import { ensureDatabaseIndexes } from "./services/databaseIndexes.service";
import { ensureRewardIndexes } from "./services/reward.service";
import { markKnownDemoFixtures } from "./services/demoFixtures.service";
import { ensureOfficialSdgs } from "./services/sdgBootstrap.service";

import activityRoutes from "./routes/activity.routes";
import authRoutes from "./routes/auth.routes";
import mediaRoutes from "./routes/media.routes";
import sdgRoutes from "./routes/sdg.routes";
import platformRoutes from "./routes/platform.routes";
import chatRoutes from "./routes/chat.routes";
import environmentalRoutes from "./routes/environmental.routes";
import ecoGuardRoutes from "./routes/ecoguard.routes";
import apiV1Routes from "./routes/v1.routes";
import { ensureEnvironmentalIndexes } from "./controllers/environmental.controller";
import { ensureEcoGuardMonitoringIndexes } from "./controllers/ecoguardMonitoring.controller";
import { challenges, projects, reports } from "./routes/community.routes";
import { errorHandler } from "./middleware/error";
import { closeMongoDB, connectToMongoDB } from "./config/db";
import { requestContext } from "./middleware/requestContext";
import { logger } from "./utils/logger";
import { hasSessionCookie, readSessionCookieValue } from "./utils/sessionCookie";

const app = express();
app.set("trust proxy", env.trustProxyHops);
app.locals.databaseReady = false;
let stopping = false;
let databaseRetryTimer: NodeJS.Timeout | undefined;

function logChatSocketFailure(event: string, userId: string, error: unknown) {
  if (error instanceof ChatServiceError && error.status < 500) return;
  logger.error("Chat socket event failed.", { event, userId, ...logger.formatError(error) });
}

const isDevelopmentLanOrigin = (origin: string): boolean => {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" || !["3000", "3001"].includes(parsed.port)) return false;

    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (hostname === "localhost" || hostname === "::1") return true;
    if (isIP(hostname) !== 4) return false;

    const [first, second] = hostname.split(".").map(Number);
    return first === 10 || first === 127 || (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) || (first === 169 && second === 254);
  } catch {
    return false;
  }
};

const isAllowedOrigin = (origin: string | undefined) =>
  !origin || origin === env.clientUrl || origin === env.adminUrl ||
    (env.nodeEnv === "development" && isDevelopmentLanOrigin(origin));

const corsOrigin = (origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) => {
  const allowed = isAllowedOrigin(origin);
  callback(null, allowed);
};

app.use(helmet());
app.use(requestContext);
app.use(
  cors({
    origin: corsOrigin,
    credentials: true,
  })
);
app.use(express.json({ limit: "2mb" }));

app.use((req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const origin = req.header("origin");
  const trustedOrigin = origin === env.clientUrl || origin === env.adminUrl ||
    (env.nodeEnv === "development" && origin !== undefined && isDevelopmentLanOrigin(origin));
  if (origin && !trustedOrigin) return res.status(403).json({ error: "Request origin is not allowed." });
  if (hasSessionCookie(req.headers.cookie) && !origin) return res.status(403).json({ error: "An origin header is required for session requests." });
  return next();
});

app.get("/api/health", (_req, res) => {
	if (!app.locals.databaseReady) return res.status(503).json({ ok: false, name: "SustainX API", database: "unavailable" });
	return res.json({ ok: true, name: "SustainX API", database: "ready" });
});

app.use("/api", (req, res, next) => {
	const canClearSession = req.method === "POST" && ["/auth/logout", "/v1/auth/logout"].includes(req.path);
	if (!app.locals.databaseReady && !canClearSession) {
		res.setHeader("Retry-After", "2");
		return res.status(503).json({ error: "The API database is not ready. Try again shortly." });
	}
	return next();
});

app.use("/api/v1", apiV1Routes);
app.use("/api/auth", authRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/sdgs", sdgRoutes);
app.use("/api/activities", activityRoutes);
app.use("/api/challenges", challenges);
app.use("/api/projects", projects);
app.use("/api/reports", reports);
app.use("/api/chat", chatRoutes);
app.use("/api/environmental", environmentalRoutes);
app.use("/api", ecoGuardRoutes);
app.use("/api", platformRoutes);

app.use(errorHandler);

async function start() {
  const httpServer = http.createServer(app);
  const io = new SocketServer(httpServer, {
    cors: { origin: corsOrigin, credentials: true },
  });
  app.set("io", io);
	const sdgPublicNamespace = io.of("/public");
	app.set("sdgPublicNamespace", sdgPublicNamespace);

  io.use((socket, next) => {
    void (async () => {
      const origin = socket.handshake.headers.origin;
      if (!isAllowedOrigin(origin)) throw new Error("Disallowed chat socket origin");
      const authToken = socket.handshake.auth?.token;
      const tabSessionId = socket.handshake.auth?.tabSessionId;
      const cookieToken = readSessionCookieValue(socket.handshake.headers.cookie, tabSessionId);
      if (cookieToken && !origin) throw new Error("Missing chat socket origin");
      const token = typeof authToken === "string" && authToken
        ? authToken
        : cookieToken;
      if (typeof token !== "string" || !token) throw new Error("Missing token");
      const resolved = await resolveTokenUser(token);
      if (!resolved) throw new Error("Unauthorized");
      socket.data.token = token;
      socket.data.user = resolved.user;
  })().then(() => next()).catch((error) => {
    logger.warn("Rejected an unauthenticated chat socket connection.", logger.formatError(error));
    next(new Error("Unauthorized"));
  });
  });

  const onlineSockets = new Map<string, Set<string>>();
  const typingStarts = new Map<string, number>();
  io.on("connection", (socket) => {
    const initialUser = socket.data.user as { id: string; role: string };
    const userId = initialUser.id;
    socket.join(`user:${userId}`);
    if (initialUser.role === "ADMIN") socket.join("role:ADMIN");
    const sockets = onlineSockets.get(userId) ?? new Set<string>();
    sockets.add(socket.id);
    onlineSockets.set(userId, sockets);
    void getChatPresenceRecipientIds(userId).then((memberIds) => {
      const memberRooms = memberIds.map((memberId) => `user:${memberId}`);
      if (memberRooms.length) io.to(memberRooms).emit("presence:update", { userId, online: true });
    }).catch(() => undefined);

    const getCurrentUser = async () => {
      const token = socket.data.token;
      if (typeof token !== "string") throw new ChatServiceError(401, "Authentication required.");
      const resolved = await resolveTokenUser(token);
      if (!resolved) throw new ChatServiceError(401, "Your session has expired.");
      return resolved.user;
    };

    let lastPresenceSyncAt = 0;
    socket.on("presence:sync", () => {
      if (Date.now() - lastPresenceSyncAt < 1000) return;
      lastPresenceSyncAt = Date.now();
      void (async () => {
        try {
          const user = await getCurrentUser();
          const memberIds = await getChatPresenceRecipientIds(user.id);
          socket.emit("presence:list", { userIds: memberIds.filter((memberId) => onlineSockets.has(memberId)) });
        } catch (error) {
          logChatSocketFailure("presence:sync", userId, error);
          if (error instanceof ChatServiceError && error.status === 401) socket.disconnect(true);
        }
      })();
    });

    socket.on("conversation:join", (payload: unknown, acknowledge?: (result: unknown) => void) => {
      void (async () => {
        try {
          const user = await getCurrentUser();
          const conversationId = typeof payload === "object" && payload !== null ? String((payload as { conversationId?: unknown }).conversationId ?? "") : "";
          const { room, memberUserIds } = await getChatRoomForSocket(user.id, conversationId);
          await socket.join(room);
          socket.emit("presence:list", { userIds: memberUserIds.filter((memberId) => onlineSockets.has(memberId)) });
          const presenceRooms = memberUserIds.map((memberId) => `user:${memberId}`);
          if (presenceRooms.length) io.to(presenceRooms).emit("presence:update", { userId: user.id, online: true });
          acknowledge?.({ ok: true });
        } catch (error) {
          logChatSocketFailure("conversation:join", userId, error);
          if (error instanceof ChatServiceError && error.status === 401) socket.disconnect(true);
          acknowledge?.({ ok: false, error: error instanceof Error ? error.message : "Unable to join conversation." });
        }
      })();
    });

    socket.on("conversation:leave", (payload: unknown) => {
      const conversationId = typeof payload === "object" && payload !== null ? String((payload as { conversationId?: unknown }).conversationId ?? "") : "";
      if (conversationId) void socket.leave(`conversation:${conversationId}`);
    });

    socket.on("message:send", (payload: unknown, acknowledge?: (result: unknown) => void) => {
      void (async () => {
        try {
          const user = await getCurrentUser();
          const data = typeof payload === "object" && payload !== null ? payload as { conversationId?: unknown; content?: unknown; attachmentId?: unknown; clientMessageId?: unknown } : {};
          const conversationId = typeof data.conversationId === "string" ? data.conversationId : "";
          const content = typeof data.content === "string" ? data.content : "";
          const attachmentId = typeof data.attachmentId === "string" ? data.attachmentId : undefined;
          const clientMessageId = typeof data.clientMessageId === "string" ? data.clientMessageId : undefined;
          const room = `conversation:${conversationId}`;
          if (!conversationId || !socket.rooms.has(room)) throw new ChatServiceError(403, "Join this conversation before sending a message.");

          const settings = await getChatSettings();
          const rate = await consumeChatMessageRateLimit(user.id, settings.messagesPerMinute, 60_000);
          if (!rate.allowed) throw new ChatServiceError(429, `You are sending messages too quickly. Try again in ${rate.retryAfterSeconds} seconds.`);

          const result = await sendConversationMessage(user.id, conversationId, content, attachmentId, clientMessageId);
          const deliveryRooms = result.deliveryRecipientIds.map((id) => `user:${id}`);
          if (deliveryRooms.length) io.to(deliveryRooms).emit("message:new", result.message);
          const deliveredTo = result.deliveryRecipientIds.filter((id) => id !== user.id && onlineSockets.has(id));
          if (deliveredTo.length) {
            try {
              await markSocketMessageDelivered(conversationId, result.message.id, deliveredTo);
              io.to(`user:${user.id}`).emit("message:delivery", { conversationId, messageId: result.message.id, deliveredTo });
            } catch (error) {
              logger.error("Unable to store a chat delivery receipt.", logger.formatError(error));
            }
          }
          for (const recipientId of result.recipientIds) {
            io.to(`user:${recipientId}`).emit("notification:new", {
              conversationId,
              messageId: result.message.id,
              title: result.message.author.name,
              body: result.message.content || (result.message.attachmentType === "IMAGE" ? "Shared an image" : "Shared a file"),
              createdAt: result.message.createdAt,
            });
          }
          acknowledge?.({ ok: true, message: result.message });
        } catch (error) {
          logChatSocketFailure("message:send", userId, error);
          if (error instanceof ChatServiceError && error.status === 401) socket.disconnect(true);
          acknowledge?.({ ok: false, error: error instanceof Error ? error.message : "Unable to send message." });
        }
      })();
    });

    const updateTyping = (payload: unknown, typing: boolean) => {
      void (async () => {
        try {
          const user = await getCurrentUser();
          const conversationId = typeof payload === "object" && payload !== null
            ? String((payload as { conversationId?: unknown }).conversationId ?? "")
            : "";
          const room = `conversation:${conversationId}`;
          if (!conversationId || !socket.rooms.has(room)) return;
          const { memberUserIds } = await getChatRoomForSocket(user.id, conversationId);
          const key = `${user.id}:${conversationId}`;
          const now = Date.now();
          const lastSentAt = typingStarts.get(key) ?? 0;
          if (now - lastSentAt < (typing ? 900 : 250)) return;
          typingStarts.set(key, now);
          const recipientRooms = memberUserIds.filter((memberId) => memberId !== user.id).map((memberId) => `user:${memberId}`);
          if (recipientRooms.length) io.to(recipientRooms).emit("typing:update", { conversationId, userId: user.id, typing });
        } catch (error) {
          logChatSocketFailure(typing ? "typing:start" : "typing:stop", userId, error);
          if (error instanceof ChatServiceError && error.status === 401) socket.disconnect(true);
        }
      })();
    };
    socket.on("typing:start", (payload: unknown) => updateTyping(payload, true));
    socket.on("typing:stop", (payload: unknown) => updateTyping(payload, false));

    socket.on("conversation:read", (payload: unknown, acknowledge?: (result: unknown) => void) => {
      void (async () => {
        try {
          const user = await getCurrentUser();
          const data = typeof payload === "object" && payload !== null ? payload as { conversationId?: unknown; messageId?: unknown } : {};
          const conversationId = typeof data.conversationId === "string" ? data.conversationId : "";
          const messageId = typeof data.messageId === "string" ? data.messageId : "";
          const room = `conversation:${conversationId}`;
          if (!conversationId || !messageId || !socket.rooms.has(room)) throw new ChatServiceError(403, "Join this conversation before updating read status.");
          const { receipt } = await markSocketMessageRead(user.id, conversationId, messageId);
          const { memberUserIds } = await getChatRoomForSocket(user.id, conversationId);
          const receiptRooms = memberUserIds.map((memberId) => `user:${memberId}`);
          if (receiptRooms.length) io.to(receiptRooms).emit("conversation:read", receipt);
          acknowledge?.({ ok: true });
        } catch (error) {
          logChatSocketFailure("conversation:read", userId, error);
          if (error instanceof ChatServiceError && error.status === 401) socket.disconnect(true);
          acknowledge?.({ ok: false, error: error instanceof Error ? error.message : "Unable to update read status." });
        }
      })();
    });

    socket.on("disconnect", () => {
      const userSockets = onlineSockets.get(userId);
      userSockets?.delete(socket.id);
      for (const key of typingStarts.keys()) if (key.startsWith(`${userId}:`)) typingStarts.delete(key);
      if (userSockets?.size === 0) {
        onlineSockets.delete(userId);
        void getChatPresenceRecipientIds(userId).then((memberIds) => {
          const memberRooms = memberIds.map((memberId) => `user:${memberId}`);
          if (memberRooms.length) io.to(memberRooms).emit("presence:update", { userId, online: false });
        }).catch(() => undefined);
      }
    });
  });

  const server = httpServer;
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(env.port);
    });
  } catch (error) {
    const errorCode = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "UNKNOWN")
      : "UNKNOWN";
    if (errorCode === "EADDRINUSE") {
      logger.error("SustainX API could not start because its configured port is already in use.", {
        port: env.port,
        errorCode,
        hint: "Stop the existing API process or set PORT to a free port.",
      });
    } else {
      logger.error("SustainX API failed to bind its HTTP port.", { port: env.port, errorCode });
    }
    process.exit(1);
  }
  logger.info("SustainX API listening", { port: env.port, environment: env.nodeEnv });

  const initializeDatabase = async () => {
    if (stopping) return;
    try {
      await connectToMongoDB();
      await ensureOfficialSdgs();
      await ensureAuthIndexes();
      await ensureChatIndexes();
      await ensureAdminAuditIndex();
      await ensureEnvironmentalIndexes();
      await ensureEcoGuardMonitoringIndexes();
      await ensureDatabaseIndexes();
      await ensureRewardIndexes();
      await markKnownDemoFixtures();
      app.locals.databaseReady = true;
      logger.info("SustainX database initialization complete");
    } catch (error) {
      app.locals.databaseReady = false;
      const fields: Record<string, unknown> = {};
      if (error instanceof Error) {
        fields.errorName = error.name;
        fields.errorMessage = error.message
          .replace(/mongodb(?:\+srv)?:\/\/\S+/gi, "[redacted MongoDB URI]")
          .slice(0, 1000);
      }
      if (typeof error === "object" && error !== null && "code" in error) fields.errorCode = (error as { code?: unknown }).code;
      logger.error("SustainX database initialization failed; retrying.", fields);
      if (!stopping) {
        databaseRetryTimer = setTimeout(() => { void initializeDatabase(); }, 10000);
        databaseRetryTimer.unref();
      }
    }
  };
  void initializeDatabase();

  const shutdown = () => {
    stopping = true;
    if (databaseRetryTimer) clearTimeout(databaseRetryTimer);
    server.close(async () => {
      await closeMongoDB();
      process.exit(0);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

start().catch((error) => {
  logger.error("Failed to start SustainX API", logger.formatError(error));
  process.exit(1);
});
