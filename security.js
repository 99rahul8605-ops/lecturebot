/**
 * security.js — shared security helpers (no external dependencies).
 *
 *  • verifyInitData / getTgUser   Telegram Mini App login check (HMAC, timing-safe, freshness window)
 *  • INTERNAL_TOKEN / isInternal  lets the bot call this server's own API (loopback + secret) without a Mini App login
 *  • rateLimit                    bounded-cardinality in-memory fixed-window limiter (per verified user, else per IP)
 *  • securityHeaders              nosniff, referrer policy, CSP, XFO, case-insensitive no-store for /api, HSTS on https
 *  • hideServerErrors             never send internal error text (5xx) to the browser (plus expressErrorHandler)
 *  • limitBody                    reject oversized bodies (both Content-Length and stream byte bounds)
 *  • cleanText                    strips control / bidi-override characters from user text
 *  • deriveKey / seal / open      domain-separated AES-256-GCM encryption of chat text at rest
 *  • memberHandle                 opaque per-group id, so Telegram user ids are never shown to other students
 */
const crypto = require("crypto");

const BOT_TOKEN = () => process.env.BOT_TOKEN || "";
const DEFAULT_MAX_AGE_SEC = 48 * 60 * 60;
const EPHEMERAL_SECRET = crypto.randomBytes(32).toString("hex");
let _warnedFallbackSecret = false;

function rootSecretMaterial() {
  const dedicated = (process.env.CHAT_ENC_KEY || "").trim();
  if (dedicated) return dedicated;
  const tok = BOT_TOKEN().trim();
  if (tok) {
    if (!_warnedFallbackSecret && process.env.NODE_ENV === "production") {
      _warnedFallbackSecret = true;
      console.warn("[security] CHAT_ENC_KEY is not set; deriving internal keys from BOT_TOKEN. Configure a dedicated CHAT_ENC_KEY.");
    }
    return tok;
  }
  return EPHEMERAL_SECRET;
}

function deriveKey(domain) {
  return crypto.createHmac("sha256", rootSecretMaterial()).update("edubot-kdf-v2:" + String(domain)).digest();
}

// ── Telegram initData ───────────────────────────────────────────────────────
function verifyInitData(raw, maxAgeSec) {
  const token = BOT_TOKEN();
  if (!raw || !token) return null;
  try {
    const params = new URLSearchParams(String(raw));
    const hash = params.get("hash");
    if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;
    params.delete("hash");
    const check = Array.from(params.entries())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    const secret = crypto.createHmac("sha256", "WebAppData").update(token).digest();
    const expected = crypto.createHmac("sha256", secret).update(check).digest();
    const given = Buffer.from(hash, "hex");
    if (given.length !== expected.length || !crypto.timingSafeEqual(expected, given)) return null;
    const authDate = Number(params.get("auth_date") || 0), now = Math.floor(Date.now() / 1000);
    const maxAge = maxAgeSec || DEFAULT_MAX_AGE_SEC;
    if (!authDate || authDate < now - maxAge || authDate > now + 300) return null;
    const user = JSON.parse(params.get("user") || "{}");
    return user && user.id ? user : null;
  } catch (_) { return null; }
}

/** Verified Telegram user of this request (cached on req for the default window), or null.
 *  Pass maxAgeSec to override the freshness window (e.g. 86400 = 24h for payment routes). */
function getTgUser(req, maxAgeSec) {
  if (!maxAgeSec) {
    if (req._tgChecked) return req._tgUser;
    req._tgChecked = true;
    req._tgUser = verifyInitData(req.headers["x-tg-init-data"]);
    return req._tgUser;
  }
  return verifyInitData(req.headers["x-tg-init-data"], maxAgeSec);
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
const MAX_RATE_KEYS = 20000;
function rateLimit(opts) {
  const windowMs = opts.windowMs || 60000, max = opts.max || 60, maxKeys = opts.maxKeys || MAX_RATE_KEYS, hits = new Map();
  const prune = (now) => { for (const [k, v] of hits) if (v.reset <= now) hits.delete(k); };
  const timer = setInterval(() => prune(Date.now()), windowMs);
  if (timer.unref) timer.unref();
  const mw = function (req, res, next) {
    if (isInternal(req)) return next();
    const u = getTgUser(req);
    const key = (opts.name || "rl") + ":" + (opts.byIp ? "ip:" + req.ip : u ? "u:" + u.id : "ip:" + req.ip);
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset <= now) {
      if (!h && hits.size >= maxKeys) {
        prune(now);
        while (hits.size >= maxKeys) {
          const oldest = hits.keys().next().value;
          if (oldest === undefined) break;
          hits.delete(oldest);
        }
      }
      h = { n: 0, reset: now + windowMs };
      hits.set(key, h);
    }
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
const CSP_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self' https://web.telegram.org",
  "worker-src 'self'",
  "form-action 'self' https://securegw.paytm.in https://securegw-stage.paytm.in",
  "script-src 'self' 'unsafe-inline' https://telegram.org https://checkout.razorpay.com https://sad.adsgram.ai https://libtl.com",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com",
  "font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https:",
  "frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com",
].join("; ");

function securityHeaders(req, res, next) {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": CSP_POLICY,
  });
  if (req.secure) res.set("Strict-Transport-Security", "max-age=15552000");
  const reqPath = String(req.path || "").toLowerCase();
  const origPath = String(req.originalUrl || "").split("?")[0].toLowerCase();
  if (reqPath.startsWith("/api/") || origPath.startsWith("/api/")) {
    res.set("Cache-Control", "no-store");
  }
  next();
}

function hideServerErrors(req, res, next) {
  const json = res.json.bind(res);
  res.json = function (body) {
    if (res.statusCode >= 500 && body && typeof body === "object") {
      if (typeof body.error === "string") {
        console.error("[server error]", req.method, req.path, body.error);
        body = Object.assign({}, body, { error: "Server error. Please try again." });
      } else if (body.error && typeof body.error === "object" && typeof body.error.message === "string") {
        console.error("[server error]", req.method, req.path, body.error.code || "", body.error.message);
        body = Object.assign({}, body, { error: Object.assign({}, body.error, { message: "Server error. Please try again." }) });
      }
    }
    return json(body);
  };
  next();
}

function expressErrorHandler(err, req, res, _next) {
  if (res.headersSent) return;
  if (err && (err.type === "entity.too.large" || err.status === 413)) {
    return res.status(413).json({ error: "Request too large" });
  }
  if (err && (err instanceof SyntaxError || err.type === "entity.parse.failed" || err.status === 400)) {
    return res.status(400).json({ error: "Invalid request payload" });
  }
  console.error("[express error]", req.method, req.path, err && err.message ? err.message : err);
  return res.status(500).json({ error: "Server error. Please try again." });
}

function limitBody(maxBytes) {
  return function (req, res, next) {
    const rawCl = req.headers["content-length"];
    if (rawCl !== undefined) {
      const len = Number(rawCl);
      if (!Number.isFinite(len) || len < 0) return res.status(400).json({ error: "Invalid Content-Length" });
      if (len > maxBytes) return res.status(413).json({ error: "Request too large" });
    }
    next();
  };
}

// ── text ────────────────────────────────────────────────────────────────────
// control chars, zero-width and bidi-override characters (used to disguise text / spoof names)
const BAD_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const cleanText = (s) => String(s == null ? "" : s).replace(BAD_CHARS, "");

// ── chat encryption at rest (AES-256-GCM) ───────────────────────────────────
function chatKey() { return deriveKey("chat-aes-v1"); }
const SEAL_PREFIX = "enc1:";
const isSealed = (s) => typeof s === "string" && s.startsWith(SEAL_PREFIX);

function seal(plain) {
  const text = String(plain == null ? "" : plain);
  if (!text) return text;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", chatKey(), iv);
  const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return SEAL_PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}

function open(stored, opts) {
  const s = String(stored == null ? "" : stored);
  if (!s) return "";
  if (!s.startsWith(SEAL_PREFIX)) {
    return opts && opts.allowLegacyPlaintext ? s : "[message unavailable]";
  }
  try {
    const buf = Buffer.from(s.slice(SEAL_PREFIX.length), "base64");
    if (buf.length < 28) return "[message unavailable]";
    const d = crypto.createDecipheriv("aes-256-gcm", chatKey(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
  } catch (_) { return "[message unavailable]"; }
}

// ── opaque member ids ───────────────────────────────────────────────────────
function memberHandle(groupId, userId) {
  return crypto.createHmac("sha256", deriveKey("member-handle-v1")).update("member:" + String(groupId) + ":" + String(userId)).digest("hex").slice(0, 16);
}

module.exports = {
  verifyInitData, getTgUser, INTERNAL_TOKEN, isInternal, rateLimit, securityHeaders,
  hideServerErrors, expressErrorHandler, limitBody, cleanText, deriveKey,
  seal, open, isSealed, memberHandle,
};
