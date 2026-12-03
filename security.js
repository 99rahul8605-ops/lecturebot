/**
 * security.js — shared security helpers (no external dependencies).
 *
 *  • verifyInitData / getTgUser   Telegram Mini App login check (HMAC, timing-safe, freshness window)
 *  • INTERNAL_TOKEN / isInternal  lets the bot call this server's own API (loopback + secret) without a Mini App login
 *  • rateLimit                    in-memory fixed-window limiter (per verified user, else per IP)
 *  • securityHeaders              nosniff, referrer policy, no-store for /api, HSTS on https
 *  • hideServerErrors             never send internal error text (5xx) to the browser
 *  • limitBody                    reject oversized bodies for a path before the JSON parser runs
 *  • cleanText                    strips control / bidi-override characters from user text
 *  • seal / open                  AES-256-GCM encryption of chat text at rest
 *  • memberHandle                 opaque per-group id, so Telegram user ids are never shown to other students
 */
const crypto = require("crypto");

const BOT_TOKEN = () => process.env.BOT_TOKEN || "";
const DEFAULT_MAX_AGE_SEC = 48 * 60 * 60;

// ── Telegram initData ───────────────────────────────────────────────────────
function verifyInitData(raw, maxAgeSec) {
  const token = BOT_TOKEN();
  if (!raw || !token) return null;
  try {
    const params = new URLSearchParams(String(raw));
    const hash = params.get("hash");
    if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;
    params.delete("hash");
    const check = Array.from(params.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
    const secret = crypto.createHmac("sha256", "WebAppData").update(token).digest();
    const expected = crypto.createHmac("sha256", secret).update(check).digest();
    const given = Buffer.from(hash, "hex");
    if (given.length !== expected.length || !crypto.timingSafeEqual(expected, given)) return null;
    const authDate = Number(params.get("auth_date") || 0), now = Math.floor(Date.now() / 1000);
    const maxAge = maxAgeSec || DEFAULT_MAX_AGE_SEC;
    if (!authDate || authDate < now - maxAge || authDate > now + 300) return null;       // stale or from the future => replay
    const user = JSON.parse(params.get("user") || "{}");
    return user && user.id ? user : null;
  } catch (_) { return null; }
}
/** Verified Telegram user of this request (cached on req for the default window), or null.
 *  Pass maxAgeSec to override the freshness window (e.g. 86400 = 24h for payment routes). */
function getTgUser(req, maxAgeSec) {
  if (!maxAgeSec) {
    if (req._tgChecked) return req._tgUser;        // only cache the default-window result
    req._tgChecked = true;
    req._tgUser = verifyInitData(req.headers["x-tg-init-data"]);
    return req._tgUser;
  }
  return verifyInitData(req.headers["x-tg-init-data"], maxAgeSec);    // custom window: no caching
}

// ── internal calls (the bot talking to its own API) ─────────────────────────
const INTERNAL_TOKEN = process.env.INTERNAL_API_TOKEN || (process.env.INTERNAL_API_TOKEN = crypto.randomBytes(24).toString("hex"));
function isLoopback(req) {
  const a = (req.socket && req.socket.remoteAddress) || "";
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}
function isInternal(req) {
  const t = String(req.headers["x-internal-token"] || "");
  if (!t || t.length !== INTERNAL_TOKEN.length || !isLoopback(req)) return false;
  return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(INTERNAL_TOKEN));
}

// ── rate limiting ───────────────────────────────────────────────────────────
function rateLimit(opts) {
  const windowMs = opts.windowMs || 60000, max = opts.max || 60, hits = new Map();
  const timer = setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset <= now) hits.delete(k); }, windowMs);
  if (timer.unref) timer.unref();
  const mw = function (req, res, next) {
    if (isInternal(req)) return next();
    const u = getTgUser(req);
    const key = (opts.name || "rl") + ":" + (opts.byIp ? "ip:" + req.ip : u ? "u:" + u.id : "ip:" + req.ip);
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset <= now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
    h.n++;
    if (h.n > max) {
      res.set("Retry-After", String(Math.ceil((h.reset - now) / 1000)));
      return res.status(429).json({ error: opts.message || "Too many requests. Please slow down." });
    }
    next();
  };
  mw._hits = hits;
  return mw;
}

// ── headers / errors / body size ────────────────────────────────────────────
function securityHeaders(req, res, next) {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  if (req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0] === "https") res.set("Strict-Transport-Security", "max-age=15552000");
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");                 // private data must never sit in a cache
  next();
}
function hideServerErrors(req, res, next) {
  const json = res.json.bind(res);
  res.json = function (body) {
    if (res.statusCode >= 500 && body && typeof body === "object" && typeof body.error === "string") {
      console.error("[server error]", req.method, req.path, body.error);
      body = Object.assign({}, body, { error: "Server error. Please try again." });
    }
    return json(body);
  };
  next();
}
function limitBody(maxBytes) {
  return function (req, res, next) {
    const len = Number(req.headers["content-length"] || 0);
    if (len > maxBytes) return res.status(413).json({ error: "Request too large" });
    next();
  };
}

// ── text ────────────────────────────────────────────────────────────────────
// control chars, zero-width and bidi-override characters (used to disguise text / spoof names)
const BAD_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const cleanText = (s) => String(s == null ? "" : s).replace(BAD_CHARS, "");

// ── chat encryption at rest (AES-256-GCM) ───────────────────────────────────
// Key: CHAT_ENC_KEY (any string) — falls back to a key derived from BOT_TOKEN so it works out of the box.
// Set a dedicated CHAT_ENC_KEY in production; changing it makes older messages unreadable.
function chatKey() {
  return crypto.createHash("sha256").update("edubot-chat-v1:" + (process.env.CHAT_ENC_KEY || BOT_TOKEN() || "dev-only")).digest();
}
const SEAL_PREFIX = "enc1:";
function seal(plain) {
  const text = String(plain == null ? "" : plain);
  if (!text) return text;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", chatKey(), iv);
  const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return SEAL_PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
function open(stored) {
  const s = String(stored == null ? "" : stored);
  if (!s.startsWith(SEAL_PREFIX)) return s;                                 // old plaintext messages stay readable
  try {
    const buf = Buffer.from(s.slice(SEAL_PREFIX.length), "base64");
    const d = crypto.createDecipheriv("aes-256-gcm", chatKey(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
  } catch (_) { return "[message unavailable]"; }                           // tampered / wrong key
}

// ── opaque member ids ───────────────────────────────────────────────────────
function memberHandle(groupId, userId) {
  return crypto.createHmac("sha256", chatKey()).update("member:" + String(groupId) + ":" + String(userId)).digest("hex").slice(0, 16);
}

module.exports = {
  verifyInitData, getTgUser, INTERNAL_TOKEN, isInternal, rateLimit, securityHeaders, hideServerErrors, limitBody,
  cleanText, seal, open, memberHandle,
};
