require("dotenv").config();

const crypto = require("crypto");
const express = require("express");
const http = require("http");
const helmet = require("helmet");
const session = require("express-session");
const rateLimit = require("express-rate-limit");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 6 * 1024 * 1024,
  cors: { origin: process.env.PUBLIC_ORIGIN || false, credentials: true }
});

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || "";
const waiting = [];
const users = new Map();
const reports = [];
const banned = new Set();

if (process.env.NODE_ENV === "production") {
  if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 16) {
    throw new Error("Set a strong ADMIN_PASSWORD (at least 16 characters).");
  }
  if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
    throw new Error("Set a SESSION_SECRET with at least 32 characters.");
  }
}

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://cdn.socket.io"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "blob:", "data:"],
      mediaSrc: ["'self'", "blob:"],
      connectSrc: ["'self'", "ws:", "wss:"],
      frameAncestors: ["'none'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(express.json({ limit: "32kb" }));
app.use(session({
  name: "carmen_admin",
  secret: SESSION_SECRET || "development-only-change-me",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    maxAge: 8 * 60 * 60 * 1000
  }
}));
app.use(express.static("public"));

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false });
const reportLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });

function adminOnly(req, res, next) {
  if (req.session && req.session.isAdmin) return next();
  return res.status(401).json({ error: "Unauthorized" });
}
function cleanText(value, max = 1000) {
  return String(value || "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, max);
}
function blockedText(value) {
  const terms = [
    "porn", "xxx", "nude", "nudes", "onlyfans",
    "اباحي", "إباحي", "عاري", "عري", "سكس", "جنس"
  ];
  const normalized = value.toLowerCase();
  return terms.some(term => normalized.includes(term));
}
async function moderateImage(dataUrl) {
  // Fail closed: image sharing stays disabled until a moderation provider is configured.
  const endpoint = process.env.MODERATION_WEBHOOK_URL;
  if (!endpoint) return { allowed: false, reason: "Image moderation is not configured yet." };

  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) return { allowed: false, reason: "Unsupported image format." };

  const payload = { kind: "image", mimeType: match[1], base64: match[2] };
  const headers = { "content-type": "application/json" };
  if (process.env.MODERATION_WEBHOOK_SECRET) {
    headers.authorization = `Bearer ${process.env.MODERATION_WEBHOOK_SECRET}`;
  }
  try {
    const response = await fetch(endpoint, {
      method: "POST", headers, body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return { allowed: false, reason: "Moderation service unavailable." };
    const result = await response.json();
    return { allowed: result.allowed === true, reason: cleanText(result.reason || "Image rejected.", 180) };
  } catch {
    return { allowed: false, reason: "Moderation service unavailable." };
  }
}
function removeFromQueue(id) {
  const index = waiting.indexOf(id);
  if (index !== -1) waiting.splice(index, 1);
}
function leaveRoom(socket, reason = "peer-left") {
  removeFromQueue(socket.id);
  const user = users.get(socket.id);
  if (!user) return;
  if (user.partner) {
    const partner = io.sockets.sockets.get(user.partner);
    if (partner) {
      partner.emit("peer-left", { reason });
      const partnerUser = users.get(partner.id);
      if (partnerUser) partnerUser.partner = null;
    }
  }
  user.partner = null;
  user.room = null;
}
function publicStats() {
  let activeChats = 0;
  for (const user of users.values()) if (user.partner) activeChats++;
  return { online: users.size, activeChats: Math.floor(activeChats / 2), waiting: waiting.length, reports: reports.length };
}
function emitStats() {
  io.to("admins").emit("admin-stats", publicStats());
}
function pair(a, b) {
  const ua = users.get(a.id), ub = users.get(b.id);
  if (!ua || !ub || ua.partner || ub.partner || banned.has(a.id) || banned.has(b.id)) return false;
  const room = crypto.randomUUID();
  ua.partner = b.id; ub.partner = a.id;
  ua.room = room; ub.room = room;
  a.join(room); b.join(room);
  a.emit("matched", { initiator: true });
  b.emit("matched", { initiator: false });
  emitStats();
  return true;
}
function findPartner(socket) {
  const user = users.get(socket.id);
  if (!user || user.partner) return;
  while (waiting.length) {
    const otherId = waiting.shift();
    if (otherId === socket.id) continue;
    const other = io.sockets.sockets.get(otherId);
    if (other && pair(socket, other)) return;
  }
  if (!waiting.includes(socket.id)) waiting.push(socket.id);
  socket.emit("searching");
  emitStats();
}

io.use((socket, next) => {
  const origin = socket.handshake.headers.origin;
  const expected = process.env.PUBLIC_ORIGIN;
  if (expected && process.env.NODE_ENV === "production" && origin !== expected) {
    return next(new Error("Origin not allowed"));
  }
  next();
});

io.on("connection", socket => {
  users.set(socket.id, { partner: null, room: null, startedAt: Date.now() });
  socket.emit("welcome", { id: socket.id, rules: "No nudity, sexual content, harassment, or sharing personal information." });
  emitStats();

  socket.on("find-partner", () => findPartner(socket));
  socket.on("next", () => {
    leaveRoom(socket, "next");
    findPartner(socket);
    emitStats();
  });
  socket.on("stop", () => {
    leaveRoom(socket, "stopped");
    emitStats();
  });

  socket.on("chat-message", raw => {
    const user = users.get(socket.id);
    if (!user || !user.partner) return;
    const text = cleanText(raw, 1000);
    if (!text) return;
    if (blockedText(text)) {
      socket.emit("content-blocked", { message: "تم حجب الرسالة لأنها قد تخالف قواعد Carmen." });
      return;
    }
    io.to(user.room).emit("chat-message", { text, from: socket.id, at: Date.now() });
  });

  socket.on("image-message", async dataUrl => {
    const user = users.get(socket.id);
    if (!user || !user.partner) return;
    if (typeof dataUrl !== "string" || dataUrl.length > 4 * 1024 * 1024) {
      socket.emit("content-blocked", { message: "الصورة كبيرة جداً أو غير صالحة." });
      return;
    }
    const result = await moderateImage(dataUrl);
    if (!result.allowed) {
      socket.emit("content-blocked", { message: "لم تُرسل الصورة: " + result.reason });
      return;
    }
    io.to(user.room).emit("image-message", { dataUrl, from: socket.id, at: Date.now() });
  });

  socket.on("webrtc-offer", data => {
    const user = users.get(socket.id);
    if (user?.partner) io.to(user.partner).emit("webrtc-offer", data);
  });
  socket.on("webrtc-answer", data => {
    const user = users.get(socket.id);
    if (user?.partner) io.to(user.partner).emit("webrtc-answer", data);
  });
  socket.on("webrtc-ice", data => {
    const user = users.get(socket.id);
    if (user?.partner) io.to(user.partner).emit("webrtc-ice", data);
  });

  socket.on("report", raw => {
    const user = users.get(socket.id);
    const description = cleanText(raw?.description, 500);
    reports.unshift({
      id: crypto.randomUUID(), createdAt: new Date().toISOString(),
      reporter: socket.id, reportedUser: user?.partner || null,
      category: cleanText(raw?.category, 60) || "other",
      description, status: "pending"
    });
    if (reports.length > 500) reports.pop();
    socket.emit("report-received");
    io.to("admins").emit("admin-reports", reports.slice(0, 100));
    emitStats();
  });

  socket.on("disconnect", () => {
    leaveRoom(socket, "disconnected");
    users.delete(socket.id);
    emitStats();
  });
});

app.post("/api/admin/login", loginLimiter, (req, res) => {
  const password = String(req.body?.password || "");
  if (!ADMIN_PASSWORD || password.length > 200 ||
      !crypto.timingSafeEqual(
        Buffer.from(crypto.createHash("sha256").update(password).digest("hex")),
        Buffer.from(crypto.createHash("sha256").update(ADMIN_PASSWORD).digest("hex"))
      )) {
    return res.status(401).json({ error: "Invalid credentials" });
  }
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: "Session error" });
    req.session.isAdmin = true;
    res.json({ ok: true });
  });
});
app.post("/api/admin/logout", adminOnly, (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get("/api/admin/me", adminOnly, (req, res) => res.json({ ok: true }));
app.get("/api/admin/stats", adminOnly, (req, res) => res.json(publicStats()));
app.get("/api/admin/reports", adminOnly, (req, res) => res.json(reports.slice(0, 100)));
app.post("/api/admin/reports/:id/resolve", adminOnly, (req, res) => {
  const report = reports.find(item => item.id === req.params.id);
  if (!report) return res.status(404).json({ error: "Not found" });
  report.status = "reviewed";
  report.reviewedAt = new Date().toISOString();
  io.to("admins").emit("admin-reports", reports.slice(0, 100));
  res.json({ ok: true });
});
app.post("/api/admin/reports/:id/ban", adminOnly, (req, res) => {
  const report = reports.find(item => item.id === req.params.id);
  if (!report || !report.reportedUser) return res.status(404).json({ error: "Not found" });
  banned.add(report.reportedUser);
  const target = io.sockets.sockets.get(report.reportedUser);
  if (target) {
    leaveRoom(target, "moderation");
    target.emit("moderated", { message: "تم إنهاء اتصالك بسبب مخالفة قواعد Carmen." });
    target.disconnect(true);
  }
  report.status = "actioned";
  report.reviewedAt = new Date().toISOString();
  io.to("admins").emit("admin-reports", reports.slice(0, 100));
  emitStats();
  res.json({ ok: true });
});

io.on("connection", socket => {
  // Admin sockets authenticate using the same session cookie via polling handshake.
  socket.on("admin-auth", async () => {
    // The dashboard uses protected HTTP APIs for all admin data.
  });
});

app.get("/api/config", (req, res) => {
  const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  if (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    iceServers.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL
    });
  }
  res.json({ iceServers, imageSharingEnabled: Boolean(process.env.MODERATION_WEBHOOK_URL) });
});

server.listen(PORT, () => console.log(`Carmen listening on http://localhost:${PORT}`));
