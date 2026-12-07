/**
 * lib/doubt-media.js
 * Pure image sanitization and HMAC token helpers for the Study Doubt Community.
 *
 * Security invariants:
 * - Only JPEG, PNG, GIF, and BMP magic bytes are accepted (rejects SVG, HTML, PDF, scripts).
 * - Images are decoded through Jimp, bounded against decompression bombs, composited on white
 *   (for transparent PNGs), resized to <= 1200px, and re-encoded as clean JPEG (strips EXIF/polyglots).
 * - Upload tokens bind { userId, fileId, channelMsgId } so clients cannot attach someone else's fileId.
 * - Media delivery URLs carry a short-lived HMAC signature so BOT_TOKEN is never exposed to browsers.
 */
const crypto = require("crypto");
const security = require("../security");

let JimpLib = null;
try {
  JimpLib = require("jimp").Jimp;
} catch (_) {
  JimpLib = null;
}

const MAX_RAW_BYTES = 2 * 1024 * 1024;
const MAX_DIMENSION = 1200;
const MAX_INPUT_PIXEL_SIDE = 8000;
const MAX_INPUT_PIXELS = 25_000_000;

function hmacHex(purpose, payload) {
  return crypto.createHmac("sha256", security.deriveKey(`doubt-${purpose}-v1`)).update(payload).digest("hex");
}

function timingSafeHexEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!/^[0-9a-f]+$/i.test(sa) || sa.length !== sb.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sa, "hex"), Buffer.from(sb, "hex"));
}

function detectImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return "png";
  const head6 = buf.subarray(0, 6).toString("ascii");
  if (head6 === "GIF87a" || head6 === "GIF89a") return "gif";
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "bmp";
  return null;
}

function decodeImageBase64(input, maxRawBytes = MAX_RAW_BYTES) {
  const raw = String(input || "").trim();
  if (!raw) throw Object.assign(new Error("Image is empty"), { status: 400 });

  let b64 = raw;
  if (raw.startsWith("data:")) {
    const m = /^data:(image\/(?:jpeg|jpg|png|gif|bmp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw);
    if (!m) throw Object.assign(new Error("Unsupported image format. Use JPEG, PNG, GIF, or BMP."), { status: 400 });
    b64 = m[2];
  } else if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) {
    throw Object.assign(new Error("Invalid image encoding"), { status: 400 });
  }

  const cleanB64 = b64.replace(/\s+/g, "");
  const estimatedBytes = Math.floor((cleanB64.length * 3) / 4);
  if (estimatedBytes > maxRawBytes + 4) {
    throw Object.assign(new Error("Image exceeds 2 MB limit"), { status: 413 });
  }

  const buf = Buffer.from(cleanB64, "base64");
  if (buf.length < 12 || buf.length > maxRawBytes) {
    throw Object.assign(new Error(buf.length > maxRawBytes ? "Image exceeds 2 MB limit" : "Invalid image file"), {
      status: buf.length > maxRawBytes ? 413 : 400,
    });
  }
  if (!detectImageMagic(buf)) {
    throw Object.assign(new Error("File content is not a valid JPEG, PNG, GIF, or BMP image"), { status: 400 });
  }
  return buf;
}

// Parse image dimensions from raw header bytes BEFORE invoking Jimp so
// decompression bombs are rejected before any pixel buffer allocation.
function inspectImageDimensions(buf, fmt) {
  if (!Buffer.isBuffer(buf)) return null;
  if (fmt === "png") {
    if (buf.length < 24 || buf.subarray(12, 16).toString("ascii") !== "IHDR") return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (fmt === "gif") {
    if (buf.length < 10) return null;
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (fmt === "bmp") {
    if (buf.length < 26) return null;
    const dibSize = buf.readUInt32LE(14);
    if (dibSize === 12 && buf.length >= 22) {
      return { width: buf.readUInt16LE(18), height: buf.readUInt16LE(20) };
    }
    return { width: Math.abs(buf.readInt32LE(18)), height: Math.abs(buf.readInt32LE(22)) };
  }
  if (fmt === "jpeg") {
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (i + 1 >= buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buf.length) break;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        if (segLen < 7 || i + 6 >= buf.length) return null;
        return { width: buf.readUInt16BE(i + 5), height: buf.readUInt16BE(i + 3) };
      }
      i += segLen;
    }
    return null;
  }
  return null;
}

async function sanitizeImageBuffer(input, maxRawBytes = MAX_RAW_BYTES, jimpOverride = null) {
  const Jimp = jimpOverride || JimpLib;
  if (!Jimp) throw Object.assign(new Error("Image processor unavailable on server"), { status: 503 });

  const buf = Buffer.isBuffer(input) ? input : decodeImageBase64(input, maxRawBytes);
  if (buf.length > maxRawBytes) throw Object.assign(new Error("Image exceeds 2 MB limit"), { status: 413 });
  const fmt = detectImageMagic(buf);
  if (!fmt) throw Object.assign(new Error("Invalid image file"), { status: 400 });

  const dims = inspectImageDimensions(buf, fmt);
  if (dims) {
    if (dims.width < 1 || dims.height < 1 || dims.width > MAX_INPUT_PIXEL_SIDE || dims.height > MAX_INPUT_PIXEL_SIDE || dims.width * dims.height > MAX_INPUT_PIXELS) {
      throw Object.assign(new Error("Image dimensions out of bounds"), { status: 400 });
    }
  } else if (!jimpOverride) {
    throw Object.assign(new Error("Could not read image header dimensions"), { status: 400 });
  }

  let img;
  try {
    img = await Jimp.read(buf);
  } catch (_) {
    throw Object.assign(new Error("Could not decode image"), { status: 400 });
  }

  const w0 = Number(img?.bitmap?.width || 0);
  const h0 = Number(img?.bitmap?.height || 0);
  if (w0 < 1 || h0 < 1 || w0 > MAX_INPUT_PIXEL_SIDE || h0 > MAX_INPUT_PIXEL_SIDE || w0 * h0 > MAX_INPUT_PIXELS) {
    throw Object.assign(new Error("Image dimensions out of bounds"), { status: 400 });
  }

  let targetW = w0;
  let targetH = h0;
  if (w0 > MAX_DIMENSION || h0 > MAX_DIMENSION) {
    const scale = Math.min(MAX_DIMENSION / w0, MAX_DIMENSION / h0);
    targetW = Math.max(1, Math.round(w0 * scale));
    targetH = Math.max(1, Math.round(h0 * scale));
    img.resize({ w: targetW, h: targetH });
  }

  const canvas = new Jimp({ width: targetW, height: targetH, color: 0xffffffff });
  canvas.composite(img, 0, 0);
  return canvas.getBuffer("image/jpeg", { quality: 82 });
}

function signMediaToken({ userId, fileId, channelMsgId = null }, ttlSec = 1800) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payloadObj = { u: String(userId), f: String(fileId), m: channelMsgId ? Number(channelMsgId) : null, e: exp };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  const sig = hmacHex("token", payloadB64);
  return `${payloadB64}.${sig}`;
}

function verifyMediaToken(token, expectedUserId) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const expectedSig = hmacHex("token", payloadB64);
  if (!timingSafeHexEqual(sig, expectedSig)) return null;
  try {
    const data = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (!data || String(data.u) !== String(expectedUserId)) return null;
    if (!data.f || typeof data.f !== "string") return null;
    if (Number(data.e || 0) < Math.floor(Date.now() / 1000)) return null;
    return {
      fileId: data.f,
      channelMsgId: typeof data.m === "number" && Number.isFinite(data.m) ? data.m : null,
    };
  } catch (_) {
    return null;
  }
}

function signMediaQuery(fileId, ttlSec = 7200) {
  // Snap expiry to fixed 1-hour windows so identical images keep identical URLs
  // across live polls and reuse the browser's private cache without flickering.
  const now = Math.floor(Date.now() / 1000);
  const windowSec = Math.max(60, Math.floor(ttlSec / 2));
  const exp = String((Math.floor(now / windowSec) + 2) * windowSec);
  const sig = hmacHex("url", `${String(fileId)}:${exp}`);
  return `exp=${encodeURIComponent(exp)}&sig=${encodeURIComponent(sig)}`;
}

function verifyMediaQuery(fileId, exp, sig) {
  const expNum = Number(exp || 0);
  if (!fileId || !Number.isFinite(expNum) || expNum < Math.floor(Date.now() / 1000)) return false;
  const expected = hmacHex("url", `${String(fileId)}:${String(exp)}`);
  return timingSafeHexEqual(sig, expected);
}

module.exports = {
  MAX_RAW_BYTES,
  MAX_DIMENSION,
  detectImageMagic,
  inspectImageDimensions,
  decodeImageBase64,
  sanitizeImageBuffer,
  signMediaToken,
  verifyMediaToken,
  signMediaQuery,
  verifyMediaQuery,
};
