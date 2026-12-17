// Realtime updates (DIT-AISA-SRS-001 FR-M06-04, AC-M06-03, AC-M21-03, Section 10 "WebSockets").
// Socket.IO on the web server, path /api/v1/socket. A socket is authenticated by the same HttpOnly session cookie, joins only
// its tenant's room, and gets missed events from a cursor (aisa_outbox.sequence) on connect. Every 10 s each socket's session,
// membership and workspace are checked again: a revoked person is disconnected and gets nothing more.
const M = require("../models");
const { runSystem } = require("../lib/tenant");

const EVENTS = ["message.created", "message.status", "conversation.updated", "order.updated", "usage.updated", "notification.created"];
let io = null, timer = null, counter = 0;
const seq = () => Date.now() * 1000 + (counter = (counter + 1) % 1000); // ordered cursor: ms × 1000 + counter
let lastSeq = seq();

async function who(socket) {
  const { currentUser } = require("../middleware/auth");
  const w = await currentUser({ headers: { cookie: socket.handshake.headers.cookie || "" } });
  if (!w || w.mfaPending || w.blocked) return null;
  return w;
}

// Missed events after a cursor (the client sends the last sequence it saw)
async function catchUp(org, cursor, limit = 200) {
  const seq = Number(cursor) || 0;
  return runSystem(() => M.AisaOutbox.find({ organizationId: String(org), sequence: { $gt: seq }, eventType: { $in: EVENTS } }).sort({ sequence: 1 }).limit(limit).select("eventType aggregateType aggregateId payload sequence createdAt").lean());
}
const toWire = (e) => ({ type: e.eventType, entity: e.aggregateType, id: e.aggregateId, data: e.payload || {}, cursor: e.sequence, at: e.createdAt });

function attach(server) {
  const { Server } = require("socket.io");
  io = new Server(server, { path: "/api/v1/socket", serveClient: true, // /api/v1/socket/socket.io.min.js for the browser
    cors: { origin: false }, pingInterval: 25000 });
  io.use(async (socket, next) => {
    try {
      const w = await who(socket);
      if (!w) return next(new Error("LOGIN_REQUIRED"));
      if (!(require("../platform/permissions").allows(w.perms || [], "inbox.view"))) return next(new Error("NO_PERMISSION"));
      socket.data = { org: w.org, userId: w.user.id, sessionId: w.sessionId };
      next();
    } catch { next(new Error("LOGIN_REQUIRED")); }
  });
  io.on("connection", async (socket) => {
    socket.join(`t:${socket.data.org}`);
    for (const e of await catchUp(socket.data.org, socket.handshake.auth?.cursor).catch(() => [])) socket.emit("event", toWire(e));
    socket.emit("ready", { cursor: Date.now() });
  });
  // revocation: sessions are checked again, without the cache
  setInterval(async () => {
    if (!io.of("/").sockets.size) return;
    require("../middleware/auth").forgetSessions(); // re-checks read the database, not the 15 s cache
    for (const [, socket] of io.of("/").sockets) {
      const w = await who(socket).catch(() => null);
      if (!w || w.org !== socket.data.org) { socket.emit("revoked", { reason: "access changed" }); socket.disconnect(true); }
    }
  }, 10000).unref();
  // fan-out of new outbox events to the tenant rooms
  timer = setInterval(async () => {
    try {
      const rows = await runSystem(() => M.AisaOutbox.find({ sequence: { $gt: lastSeq }, eventType: { $in: EVENTS } }).sort({ sequence: 1 }).limit(500).select("organizationId eventType aggregateType aggregateId payload sequence createdAt").lean());
      for (const e of rows) { io.to(`t:${e.organizationId}`).emit("event", toWire(e)); lastSeq = Math.max(lastSeq, e.sequence); }
    } catch (e) { console.warn("realtime:", e.message); }
  }, 1500);
  timer.unref();
  return io;
}

// Writes an event for the realtime feed (and anybody reading the outbox). sequence = time in ms + a counter for order.
async function publish(org, eventType, aggregateType, aggregateId, payload = {}, operationKey = null) {
  const sequence = seq();
  return M.AisaOutbox.create({ organizationId: String(org), eventType, aggregateType, aggregateId: aggregateId ? String(aggregateId) : null, payload, operationKey: operationKey || `rt:${sequence}:${Math.random().toString(36).slice(2, 8)}`, sequence, state: "sent" }).catch((e) => console.warn("realtime publish:", e.message));
}

const stats = () => ({ attached: !!io, sockets: io ? io.of("/").sockets.size : 0 });
module.exports = { attach, publish, catchUp, stats, seq, EVENTS };
