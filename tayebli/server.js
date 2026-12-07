"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { openDatabase, createAdmin } = require("./database");
const {
  hashPassword,
  verifyPassword,
  hashToken,
  createCsrfToken,
  verifyCsrfToken,
  verifyWebhookSignature,
  DUMMY_PASSWORD_HASH
} = require("./security");
const { createNotifications } = require("./notifications");
const { chargilyBaseUrl, createChargilyCheckout } = require("./payments");

const root = __dirname;
const sessionCookieName = "tayebli_session";
const csrfCookieName = "tayebli_csrf";
const sessionDurationMs = 7 * 24 * 60 * 60 * 1000;
const staticPages = new Set(["index.html", "login.html", "client.html", "provider.html", "admin.html", "dashboard.css", "dashboard.js", "service-worker.js", "manifest.webmanifest", "icon.svg"]);

function loadEnvironmentFile() {
  const file = path.join(root, ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || Object.prototype.hasOwnProperty.call(process.env, match[1])) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}

function readConfig(env = process.env) {
  const appEnv = env.APP_ENV || "development";
  const appBaseUrl = env.APP_BASE_URL || "http://127.0.0.1:8080";
  let base;
  try {
    base = new URL(appBaseUrl);
  } catch {
    throw new Error("APP_BASE_URL must be an absolute URL.");
  }
  if (appEnv === "production" && base.protocol !== "https:") {
    throw new Error("APP_BASE_URL must use HTTPS in production.");
  }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
    throw new Error("APP_BASE_URL must be an HTTP(S) origin.");
  }
  const sessionSecret = env.SESSION_SECRET || (appEnv === "production" ? "" : crypto.randomBytes(48).toString("base64url"));
  if (Buffer.byteLength(sessionSecret) < 32) {
    throw new Error("SESSION_SECRET must contain at least 32 bytes.");
  }
  const chargilyMode = env.CHARGILY_MODE || "test";
  if (!["test", "live"].includes(chargilyMode)) throw new Error("CHARGILY_MODE must be test or live.");
  if (appEnv === "production" && chargilyMode === "live" && !env.CHARGILY_SECRET_KEY) {
    throw new Error("A live Chargily API key is required when CHARGILY_MODE=live.");
  }
  return {
    appEnv,
    appBaseUrl: base.origin,
    sessionSecret,
    secureCookies: appEnv === "production",
    port: Number(env.PORT || 8080),
    host: env.HOST || (appEnv === "production" ? "0.0.0.0" : "127.0.0.1"),
    databasePath: env.DATABASE_PATH || "./data/tayebli.sqlite3",
    seedDemo: appEnv !== "production" && env.SEED_DEMO_DATA !== "false",
    chargilyMode,
    chargilySecretKey: env.CHARGILY_SECRET_KEY || "",
    vapidPublicKey: env.VAPID_PUBLIC_KEY || "",
    vapidPrivateKey: env.VAPID_PRIVATE_KEY || "",
    vapidSubject: env.VAPID_SUBJECT || ""
  };
}

function apiError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function parseCookies(header = "") {
  const cookies = {};
  for (const item of header.split(";")) {
    const index = item.indexOf("=");
    if (index < 0) continue;
    const key = item.slice(0, index).trim();
    const value = item.slice(index + 1).trim();
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = "";
    }
  }
  return cookies;
}

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function setCookie(res, name, value, options = {}) {
  const pieces = [name + "=" + encodeURIComponent(value), "Path=/", "SameSite=Lax"];
  if (options.httpOnly) pieces.push("HttpOnly");
  if (options.maxAge != null) pieces.push("Max-Age=" + options.maxAge);
  if (options.secure) pieces.push("Secure");
  const current = res.getHeader("Set-Cookie") || [];
  res.setHeader("Set-Cookie", [...(Array.isArray(current) ? current : [current]), pieces.join("; ")]);
}

function clearCookie(res, name, options = {}) {
  setCookie(res, name, "", { ...options, maxAge: 0 });
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  res.end(payload);
}

async function readRawBody(req, maxBytes = 65536) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw apiError(413, "Request body is too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const contentType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") throw apiError(415, "Content-Type must be application/json.");
  const raw = await readRawBody(req);
  try {
    const value = JSON.parse(raw.toString("utf8"));
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("Expected an object.");
    return value;
  } catch {
    throw apiError(400, "Invalid JSON request.");
  }
}

function requireText(value, label, min, max) {
  if (typeof value !== "string") throw apiError(400, label + " is required.");
  const clean = value.trim();
  if (clean.length < min || clean.length > max) throw apiError(400, label + " must contain " + min + " to " + max + " characters.");
  return clean;
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T12:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function dayDifference(start, end) {
  return Math.round((Date.parse(end + "T12:00:00Z") - Date.parse(start + "T12:00:00Z")) / 86400000);
}

function todayInAlgeria() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Algiers", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}

function publicService(row) {
  return {
    id: row.id,
    category: row.category_id,
    title: { fr: row.title_fr, ar: row.title_ar || row.title_fr },
    description: { fr: row.description_fr, ar: row.description_ar || row.description_fr },
    city: row.city,
    wilaya: row.wilaya,
    price: row.price_dzd,
    unit: row.unit,
    image: row.image_url,
    rating: row.rating ? Number(row.rating).toFixed(1) : null,
    reviewCount: Number(row.review_count || 0),
    provider: { id: row.provider_id, name: row.business_name || row.provider_name },
    categoryName: { fr: row.category_name_fr, ar: row.category_name_ar },
    isDemo: Boolean(row.is_demo)
  };
}

function createServer({ db, config }) {
  const notifications = createNotifications(db, config);
  const paymentCreations = new Set();

  function getCurrentUser(req) {
    const token = parseCookies(req.headers.cookie)[sessionCookieName];
    if (!token) return null;
    const session = db.get(
      "SELECT u.id, u.name, u.email, u.phone, u.role, u.status, p.business_name, p.city, p.wilaya, p.status AS profile_status FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN provider_profiles p ON p.user_id = u.id WHERE s.token_hash = ? AND s.expires_at > ?",
      hashToken(token),
      Date.now()
    );
    if (!session || session.status !== "active") return null;
    return session;
  }

  function requireUser(req, roles) {
    const user = getCurrentUser(req);
    if (!user) throw apiError(401, "Please sign in to continue.");
    if (roles && !roles.includes(user.role)) throw apiError(403, "You do not have permission to perform this action.");
    return user;
  }

  function verifyRequestCsrf(req, url) {
    if (url.pathname === "/api/payments/webhook") return;
    const origin = req.headers.origin;
    if (origin && origin !== config.appBaseUrl) throw apiError(403, "Request origin is not allowed.");
    const cookies = parseCookies(req.headers.cookie);
    const token = req.headers["x-csrf-token"];
    if (!safeEqual(token, cookies[csrfCookieName]) || !verifyCsrfToken(token, config.sessionSecret)) {
      throw apiError(403, "Your security token has expired. Refresh and try again.");
    }
  }

  function rateLimit(req, identifier, max, windowMs) {
    const remote = String(req.socket.remoteAddress || "unknown");
    const keyHash = crypto.createHash("sha256").update(remote + "\0" + identifier.toLowerCase()).digest("hex");
    const since = Date.now() - windowMs;
    db.run("DELETE FROM login_attempts WHERE attempted_at < ?", since - 24 * 60 * 60 * 1000);
    const recent = db.get("SELECT COUNT(*) AS count FROM login_attempts WHERE key_hash = ? AND attempted_at > ?", keyHash, since).count;
    if (recent >= max) throw apiError(429, "Too many attempts. Please wait and try again.");
    db.run("INSERT INTO login_attempts (key_hash, attempted_at) VALUES (?, ?)", keyHash, Date.now());
    return keyHash;
  }

  function clearRateLimit(keyHash) {
    db.run("DELETE FROM login_attempts WHERE key_hash = ?", keyHash);
  }

  function createSession(userId, res) {
    const token = crypto.randomBytes(32).toString("base64url");
    const now = new Date().toISOString();
    const expiresAt = Date.now() + sessionDurationMs;
    db.run("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", hashToken(token), userId, expiresAt, now);
    setCookie(res, sessionCookieName, token, { httpOnly: true, secure: config.secureCookies, maxAge: Math.floor(sessionDurationMs / 1000) });
  }

  function audit(actorId, action, targetType, targetId, details = {}) {
    db.run(
      "INSERT INTO audit_log (id, actor_id, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      crypto.randomUUID(),
      actorId,
      action,
      targetType,
      targetId,
      JSON.stringify(details),
      new Date().toISOString()
    );
  }

  function notifyBookingChange(booking, kind) {
    const providerMessage = kind === "new"
      ? { titleFr: "Nouvelle demande", titleAr: "طلب حجز جديد", bodyFr: "Une nouvelle réservation attend votre réponse.", bodyAr: "لديك طلب حجز جديد بانتظار ردك." }
      : kind === "paid"
        ? { titleFr: "Paiement confirmé", titleAr: "تم تأكيد الدفع", bodyFr: "Le paiement de la réservation a été confirmé.", bodyAr: "تم تأكيد دفع قيمة الحجز." }
        : { titleFr: "Réservation mise à jour", titleAr: "تم تحديث الحجز", bodyFr: "Le prestataire a répondu à votre demande.", bodyAr: "رد مقدم الخدمة على طلبك." };
    const clientMessage = kind === "confirmed"
      ? { titleFr: "Réservation confirmée", titleAr: "تم تأكيد الحجز", bodyFr: "Vous pouvez maintenant procéder au paiement.", bodyAr: "يمكنك الآن إتمام الدفع." }
      : kind === "rejected"
        ? { titleFr: "Demande non disponible", titleAr: "الخدمة غير متاحة", bodyFr: "Le prestataire ne peut pas accepter cette demande.", bodyAr: "تعذر على مقدم الخدمة قبول هذا الطلب." }
        : { titleFr: "Paiement confirmé", titleAr: "تم تأكيد الدفع", bodyFr: "Votre réservation est maintenant payée.", bodyAr: "تم دفع قيمة الحجز." };
    if (kind === "new" || kind === "paid") notifications.notify(booking.provider_id, providerMessage, "/provider.html");
    if (kind !== "new") notifications.notify(booking.client_id, clientMessage, "/client.html");
  }

  function categoryRows() {
    return db.all("SELECT id, name_fr, name_ar, commission_percent FROM categories WHERE active = 1 ORDER BY name_fr");
  }

  async function handleWebhook(req, res) {
    if (!config.chargilySecretKey) throw apiError(503, "Payment webhooks are not configured.");
    const raw = await readRawBody(req, 256 * 1024);
    if (!verifyWebhookSignature(raw, req.headers.signature, config.chargilySecretKey)) {
      throw apiError(403, "Invalid payment signature.");
    }
    let event;
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch {
      throw apiError(400, "Invalid payment event.");
    }
    if (!event || event.entity !== "event" || typeof event.id !== "string" || typeof event.type !== "string" || !event.data) {
      throw apiError(400, "Invalid payment event.");
    }
    const isLive = event.livemode === true || event.livemode === "true";
    if (isLive !== (config.chargilyMode === "live")) throw apiError(403, "Payment mode does not match.");
    const checkout = event.data;
    if (typeof checkout.id !== "string") throw apiError(400, "Invalid checkout event.");

    const currentPayment = db.get("SELECT * FROM payments WHERE checkout_id = ?", checkout.id);
    db.transaction(() => {
      const inserted = db.run(
        "INSERT INTO webhook_events (event_id, event_type, received_at) VALUES (?, ?, ?) ON CONFLICT(event_id) DO NOTHING",
        event.id,
        event.type,
        new Date().toISOString()
      );
      if (inserted.changes === 0 || !currentPayment) return;

      const booking = db.get("SELECT * FROM bookings WHERE id = ?", currentPayment.booking_id);
      if (!booking || Number(checkout.amount) !== currentPayment.amount_dzd ||
          String(checkout.currency || "").toLowerCase() !== "dzd" ||
          Number(checkout.amount) !== booking.total_dzd ||
          checkout.metadata?.booking_id !== booking.id) {
        console.error("Chargily webhook does not match the stored booking", event.id);
        return;
      }
      const now = new Date().toISOString();
      if (event.type === "checkout.paid" && checkout.status === "paid" && booking.status === "confirmed") {
        db.run("UPDATE payments SET status = 'paid', updated_at = ? WHERE id = ?", now, currentPayment.id);
        db.run("UPDATE bookings SET status = 'paid', updated_at = ? WHERE id = ?", now, booking.id);
        audit(booking.client_id, "payment.confirmed", "booking", booking.id, { paymentId: currentPayment.id, amountDzd: booking.total_dzd });
        notifyBookingChange(booking, "paid");
      } else if (event.type === "checkout.failed") {
        db.run("UPDATE payments SET status = 'failed', updated_at = ? WHERE id = ?", now, currentPayment.id);
      }
    });
    sendJson(res, 200, { received: true });
  }

  async function routeApi(req, res, url) {
    const pathname = url.pathname;
    const method = req.method;

    if (pathname === "/api/health" && method === "GET") {
      sendJson(res, 200, { status: "ok", database: "connected" });
      return;
    }
    if (pathname === "/api/admin/categories" && method === "POST") {
      verifyRequestCsrf(req, url);
      const admin = requireUser(req, ["admin"]);
      const body = await readJson(req);
      const id = requireText(body.id, "Category identifier", 2, 40).toLowerCase();
      if (!/^[a-z0-9-]+$/.test(id)) throw apiError(400, "Category identifier may contain lowercase letters, numbers and hyphens.");
      const nameFr = requireText(body.nameFr, "French category name", 2, 100);
      const nameAr = requireText(body.nameAr, "Arabic category name", 2, 100);
      const commission = Number(body.commissionPercent);
      if (!Number.isFinite(commission) || commission < 0 || commission > 50) throw apiError(400, "Commission must be between 0 and 50 percent.");
      try {
        db.run("INSERT INTO categories (id, name_fr, name_ar, commission_percent) VALUES (?, ?, ?, ?)", id, nameFr, nameAr, commission);
      } catch (error) {
        if (String(error.message).includes("UNIQUE constraint failed")) throw apiError(409, "This category identifier already exists.");
        throw error;
      }
      audit(admin.id, "category.created", "category", id);
      sendJson(res, 201, { category: db.get("SELECT * FROM categories WHERE id = ?", id) });
      return;
    }
    const categoryMatch = pathname.match(/^\/api\/admin\/categories\/([^/]+)$/);
    if (categoryMatch && method === "PATCH") {
      verifyRequestCsrf(req, url);
      const admin = requireUser(req, ["admin"]);
      const body = await readJson(req);
      const nameFr = requireText(body.nameFr, "French category name", 2, 100);
      const nameAr = requireText(body.nameAr, "Arabic category name", 2, 100);
      if (typeof body.active !== "boolean") throw apiError(400, "Category visibility must be enabled or disabled.");
      const id = decodeURIComponent(categoryMatch[1]);
      const result = db.run("UPDATE categories SET name_fr = ?, name_ar = ?, active = ? WHERE id = ?", nameFr, nameAr, body.active ? 1 : 0, id);
      if (!result.changes) throw apiError(404, "Category not found.");
      audit(admin.id, "category.updated", "category", id, { active: body.active });
      sendJson(res, 200, { category: db.get("SELECT * FROM categories WHERE id = ?", id) });
      return;
    }
    if (pathname === "/api/auth/csrf" && method === "GET") {
      const token = createCsrfToken(config.sessionSecret);
      setCookie(res, csrfCookieName, token, { secure: config.secureCookies, maxAge: 24 * 60 * 60 });
      sendJson(res, 200, { csrfToken: token });
      return;
    }
    if (pathname === "/api/payments/webhook" && method === "POST") {
      await handleWebhook(req, res);
      return;
    }
    if (pathname === "/api/public/config" && method === "GET") {
      sendJson(res, 200, { pushEnabled: notifications.pushEnabled, vapidPublicKey: notifications.pushEnabled ? config.vapidPublicKey : "" });
      return;
    }
    if (pathname === "/api/categories" && method === "GET") {
      sendJson(res, 200, { categories: categoryRows() });
      return;
    }
    if (pathname === "/api/services" && method === "GET") {
      const rows = db.all(
        "SELECT s.*, c.name_fr AS category_name_fr, c.name_ar AS category_name_ar, p.business_name, u.name AS provider_name, COALESCE(AVG(r.rating), 0) AS rating, COUNT(r.id) AS review_count FROM services s JOIN categories c ON c.id = s.category_id JOIN provider_profiles p ON p.user_id = s.provider_id JOIN users u ON u.id = s.provider_id LEFT JOIN reviews r ON r.service_id = s.id WHERE s.status = 'approved' AND p.status = 'approved' AND c.active = 1 GROUP BY s.id ORDER BY s.created_at DESC LIMIT 100"
      );
      const category = url.searchParams.get("category");
      const city = (url.searchParams.get("city") || "").trim().toLocaleLowerCase();
      const query = (url.searchParams.get("q") || "").trim().toLocaleLowerCase();
      const services = rows.map(publicService).filter((service) => {
        return (!category || category === "all" || service.category === category) &&
          (!city || (service.city + " " + service.wilaya).toLocaleLowerCase().includes(city)) &&
          (!query || (service.title.fr + " " + service.title.ar + " " + service.description.fr + " " + service.description.ar).toLocaleLowerCase().includes(query));
      });
      sendJson(res, 200, { services });
      return;
    }
    if (pathname === "/api/auth/register" && method === "POST") {
      verifyRequestCsrf(req, url);
      const body = await readJson(req);
      const name = requireText(body.name, "Name", 2, 120);
      const email = requireText(body.email, "Email", 5, 254).toLowerCase();
      const phone = requireText(body.phone, "Phone number", 8, 24);
      if (typeof body.password !== "string" || body.password.length < 12 || body.password.length > 128) {
        throw apiError(400, "Password must contain 12 to 128 characters.");
      }
      const password = body.password;
      const role = body.role;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw apiError(400, "Enter a valid email address.");
      if (!/^\+?[0-9][0-9 ()-]{6,22}$/.test(phone)) throw apiError(400, "Enter a valid phone number.");
      if (!["client", "provider"].includes(role)) throw apiError(400, "Choose a client or provider account.");
      const keyHash = rateLimit(req, "register:" + email, 5, 60 * 60 * 1000);
      const existing = db.get("SELECT id FROM users WHERE email = ?", email);
      if (existing) throw apiError(409, "An account with this email already exists.");
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const passwordHash = await hashPassword(password);
      try {
        db.transaction(() => {
          db.run(
            "INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            id, name, email, phone, passwordHash, role, now, now
          );
          if (role === "provider") {
            db.run(
              "INSERT INTO provider_profiles (user_id, contact_phone, created_at, updated_at) VALUES (?, ?, ?, ?)",
              id, phone, now, now
            );
          }
          clearRateLimit(keyHash);
        });
      } catch (error) {
        if (String(error.message).includes("UNIQUE constraint failed")) throw apiError(409, "An account with this email already exists.");
        throw error;
      }
      createSession(id, res);
      sendJson(res, 201, { user: { id, name, email, phone, role, profileStatus: role === "provider" ? "pending" : null } });
      return;
    }
    if (pathname === "/api/auth/login" && method === "POST") {
      verifyRequestCsrf(req, url);
      const body = await readJson(req);
      const identifier = requireText(body.identifier, "Email or phone", 3, 254).toLowerCase();
      if (typeof body.password !== "string" || body.password.length < 1 || body.password.length > 128) {
        throw apiError(400, "Password is required.");
      }
      const password = body.password;
      const keyHash = rateLimit(req, "login:" + identifier, 8, 15 * 60 * 1000);
      const user = db.get(
        "SELECT id, name, email, phone, password_hash, role, status FROM users WHERE lower(email) = ? OR phone = ?",
        identifier,
        identifier
      );
      const validPassword = await verifyPassword(password, user?.password_hash || DUMMY_PASSWORD_HASH);
      if (!user || !validPassword || user.status !== "active") throw apiError(401, "Email/phone or password is incorrect.");
      clearRateLimit(keyHash);
      db.run("DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?", user.id, Date.now());
      createSession(user.id, res);
      const profile = user.role === "provider" ? db.get("SELECT status FROM provider_profiles WHERE user_id = ?", user.id) : null;
      sendJson(res, 200, {
        user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role, profileStatus: profile?.status || null }
      });
      return;
    }
    if (pathname === "/api/auth/me" && method === "GET") {
      const user = requireUser(req);
      sendJson(res, 200, { user });
      return;
    }
    if (pathname === "/api/auth/logout" && method === "POST") {
      verifyRequestCsrf(req, url);
      const token = parseCookies(req.headers.cookie)[sessionCookieName];
      if (token) db.run("DELETE FROM sessions WHERE token_hash = ?", hashToken(token));
      clearCookie(res, sessionCookieName, { httpOnly: true, secure: config.secureCookies });
      clearCookie(res, csrfCookieName, { secure: config.secureCookies });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/client/bookings" && method === "GET") {
      const user = requireUser(req, ["client"]);
      const bookings = db.all(
        "SELECT b.*, s.image_url, s.city, p.business_name FROM bookings b JOIN services s ON s.id = b.service_id JOIN provider_profiles p ON p.user_id = b.provider_id WHERE b.client_id = ? ORDER BY b.created_at DESC",
        user.id
      );
      sendJson(res, 200, { bookings });
      return;
    }
    if (pathname === "/api/bookings" && method === "POST") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req, ["client"]);
      const body = await readJson(req);
      const serviceId = requireText(body.serviceId, "Service", 1, 80);
      const service = db.get(
        "SELECT s.*, c.commission_percent, p.status AS profile_status FROM services s JOIN categories c ON c.id = s.category_id JOIN provider_profiles p ON p.user_id = s.provider_id WHERE s.id = ? AND s.status = 'approved' AND c.active = 1",
        serviceId
      );
      if (!service || service.profile_status !== "approved") throw apiError(404, "This service is not currently available.");
      const bookingDate = body.date;
      if (!validDate(bookingDate) || bookingDate < todayInAlgeria()) throw apiError(400, "Choose a valid future date.");
      if (typeof body.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time)) throw apiError(400, "Choose a valid time.");
      const quantity = Number(body.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) throw apiError(400, "Choose a quantity between 1 and 100.");
      const isStay = service.category_id === "stay";
      let endDate = null;
      let total = service.price_dzd * quantity;
      if (isStay) {
        if (!validDate(body.endDate) || body.endDate <= bookingDate) throw apiError(400, "Choose a departure date after arrival.");
        const nights = dayDifference(bookingDate, body.endDate);
        if (nights > 90) throw apiError(400, "A stay cannot exceed 90 nights.");
        endDate = body.endDate;
        total = service.price_dzd * nights;
      }
      const weekday = new Date(bookingDate + "T12:00:00Z").getUTCDay();
      const schedule = db.all("SELECT weekday, start_time, end_time, is_available FROM availability WHERE provider_id = ?", service.provider_id);
      if (schedule.length) {
        const day = schedule.find((item) => item.weekday === weekday);
        if (!day || !day.is_available || body.time < day.start_time || body.time >= day.end_time) {
          throw apiError(409, "The provider is not available at that date and time.");
        }
      }
      if (!Number.isSafeInteger(total) || total < 1 || total > 2_000_000_000) throw apiError(400, "The booking total is out of range.");
      const message = typeof body.message === "string" ? body.message.trim().slice(0, 1000) : "";
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      db.run(
        "INSERT INTO bookings (id, client_id, provider_id, service_id, service_title, service_category, booking_date, end_date, booking_time, quantity, message, total_dzd, commission_percent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, user.id, service.provider_id, service.id, service.title_fr, service.category_id, bookingDate, endDate, body.time, quantity, message, total, service.commission_percent, now, now
      );
      const booking = db.get("SELECT * FROM bookings WHERE id = ?", id);
      notifyBookingChange(booking, "new");
      sendJson(res, 201, { booking });
      return;
    }
    const favoriteMatch = pathname.match(/^\/api\/client\/favorites\/([^/]+)$/);
    if (favoriteMatch && ["POST", "DELETE"].includes(method)) {
      verifyRequestCsrf(req, url);
      const user = requireUser(req, ["client"]);
      const serviceId = decodeURIComponent(favoriteMatch[1]);
      if (method === "POST") {
        const service = db.get("SELECT id FROM services WHERE id = ? AND status = 'approved'", serviceId);
        if (!service) throw apiError(404, "Service not found.");
        db.run("INSERT INTO favorites (user_id, service_id, created_at) VALUES (?, ?, ?) ON CONFLICT(user_id, service_id) DO NOTHING", user.id, serviceId, new Date().toISOString());
      } else {
        db.run("DELETE FROM favorites WHERE user_id = ? AND service_id = ?", user.id, serviceId);
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/api/client/favorites" && method === "GET") {
      const user = requireUser(req, ["client"]);
      const rows = db.all(
        "SELECT s.*, c.name_fr AS category_name_fr, c.name_ar AS category_name_ar, p.business_name, u.name AS provider_name, COALESCE(AVG(r.rating), 0) AS rating, COUNT(r.id) AS review_count FROM favorites f JOIN services s ON s.id = f.service_id JOIN categories c ON c.id = s.category_id JOIN provider_profiles p ON p.user_id = s.provider_id JOIN users u ON u.id = s.provider_id LEFT JOIN reviews r ON r.service_id = s.id WHERE f.user_id = ? AND s.status = 'approved' GROUP BY s.id ORDER BY f.created_at DESC",
        user.id
      );
      sendJson(res, 200, { services: rows.map(publicService) });
      return;
    }
    const reviewMatch = pathname.match(/^\/api\/client\/bookings\/([^/]+)\/review$/);
    if (reviewMatch && method === "POST") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req, ["client"]);
      const body = await readJson(req);
      const booking = db.get("SELECT * FROM bookings WHERE id = ? AND client_id = ?", decodeURIComponent(reviewMatch[1]), user.id);
      if (!booking || !["paid", "completed"].includes(booking.status)) throw apiError(403, "A review is available after a paid service.");
      const rating = Number(body.rating);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw apiError(400, "Choose a rating from 1 to 5.");
      const comment = typeof body.comment === "string" ? body.comment.trim().slice(0, 1500) : "";
      try {
        db.run("INSERT INTO reviews (id, booking_id, client_id, service_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", crypto.randomUUID(), booking.id, user.id, booking.service_id, rating, comment, new Date().toISOString());
      } catch (error) {
        if (String(error.message).includes("UNIQUE constraint failed")) throw apiError(409, "A review was already submitted for this booking.");
        throw error;
      }
      sendJson(res, 201, { ok: true });
      return;
    }
    const disputeMatch = pathname.match(/^\/api\/client\/bookings\/([^/]+)\/disputes$/);
    if (disputeMatch && method === "POST") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req, ["client"]);
      const body = await readJson(req);
      const reason = requireText(body.reason, "Reason", 10, 2000);
      const bookingId = decodeURIComponent(disputeMatch[1]);
      const booking = db.get("SELECT id FROM bookings WHERE id = ? AND client_id = ?", bookingId, user.id);
      if (!booking) throw apiError(404, "Booking not found.");
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      db.run("INSERT INTO disputes (id, booking_id, client_id, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", id, bookingId, user.id, reason, now, now);
      sendJson(res, 201, { dispute: { id, status: "open" } });
      return;
    }

    if (pathname === "/api/provider/profile" && method === "GET") {
      const user = requireUser(req, ["provider"]);
      sendJson(res, 200, { profile: db.get("SELECT * FROM provider_profiles WHERE user_id = ?", user.id) });
      return;
    }
    if (pathname === "/api/provider/profile" && method === "PUT") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req, ["provider"]);
      const body = await readJson(req);
      const businessName = requireText(body.businessName, "Business name", 2, 140);
      const city = requireText(body.city, "City", 2, 100);
      const wilaya = requireText(body.wilaya, "Wilaya", 2, 100);
      const bio = typeof body.bio === "string" ? body.bio.trim().slice(0, 2000) : "";
      const address = typeof body.address === "string" ? body.address.trim().slice(0, 250) : "";
      const contactPhone = typeof body.contactPhone === "string" ? body.contactPhone.trim().slice(0, 24) : user.phone;
      const existing = db.get("SELECT status FROM provider_profiles WHERE user_id = ?", user.id);
      const status = existing?.status === "approved" ? "pending" : (existing?.status || "pending");
      const now = new Date().toISOString();
      db.run(
        "UPDATE provider_profiles SET business_name = ?, bio = ?, city = ?, wilaya = ?, address = ?, contact_phone = ?, status = ?, updated_at = ? WHERE user_id = ?",
        businessName, bio, city, wilaya, address, contactPhone, status, now, user.id
      );
      sendJson(res, 200, { profile: db.get("SELECT * FROM provider_profiles WHERE user_id = ?", user.id) });
      return;
    }
    if (pathname === "/api/provider/services" && method === "GET") {
      const user = requireUser(req, ["provider"]);
      sendJson(res, 200, { services: db.all("SELECT s.*, c.name_fr AS category_name_fr FROM services s JOIN categories c ON c.id = s.category_id WHERE s.provider_id = ? ORDER BY s.created_at DESC", user.id) });
      return;
    }
    if (pathname === "/api/provider/stats" && method === "GET") {
      const user = requireUser(req, ["provider"]);
      const stats = db.get(
        "SELECT COUNT(*) AS bookings, SUM(status = 'pending') AS pending, SUM(status IN ('paid', 'completed')) AS paid, COALESCE(SUM(CASE WHEN status IN ('paid', 'completed') THEN total_dzd ELSE 0 END), 0) AS gross_dzd, COALESCE(SUM(CASE WHEN status IN ('paid', 'completed') THEN ROUND(total_dzd * commission_percent / 100) ELSE 0 END), 0) AS commission_dzd, COALESCE(SUM(CASE WHEN status IN ('paid', 'completed') THEN total_dzd - ROUND(total_dzd * commission_percent / 100) ELSE 0 END), 0) AS provider_net_dzd FROM bookings WHERE provider_id = ?",
        user.id
      );
      sendJson(res, 200, { stats });
      return;
    }
    if (pathname === "/api/provider/services" && method === "POST") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req, ["provider"]);
      const body = await readJson(req);
      const categoryId = requireText(body.categoryId, "Category", 2, 40);
      if (!db.get("SELECT id FROM categories WHERE id = ? AND active = 1", categoryId)) throw apiError(400, "Choose an active category.");
      const titleFr = requireText(body.titleFr, "Service title", 2, 140);
      const titleAr = typeof body.titleAr === "string" ? body.titleAr.trim().slice(0, 140) : "";
      const descriptionFr = typeof body.descriptionFr === "string" ? body.descriptionFr.trim().slice(0, 2000) : "";
      const descriptionAr = typeof body.descriptionAr === "string" ? body.descriptionAr.trim().slice(0, 2000) : "";
      const price = Number(body.priceDzd);
      if (!Number.isSafeInteger(price) || price < 1 || price > 100_000_000) throw apiError(400, "Enter a valid price in DZD.");
      const unit = typeof body.unit === "string" ? body.unit.trim().slice(0, 50) || "prestation" : "prestation";
      const imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() : "";
      if (imageUrl && (!/^https:\/\//i.test(imageUrl) || imageUrl.length > 2000)) throw apiError(400, "Service image must use a secure HTTPS URL.");
      const profile = db.get("SELECT city, wilaya FROM provider_profiles WHERE user_id = ?", user.id);
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      db.run(
        "INSERT INTO services (id, provider_id, category_id, title_fr, title_ar, description_fr, description_ar, city, wilaya, price_dzd, unit, image_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, user.id, categoryId, titleFr, titleAr, descriptionFr, descriptionAr, profile.city, profile.wilaya, price, unit, imageUrl, now, now
      );
      sendJson(res, 201, { service: db.get("SELECT * FROM services WHERE id = ?", id), message: "Service submitted for administrator review." });
      return;
    }
    const providerServiceMatch = pathname.match(/^\/api\/provider\/services\/([^/]+)$/);
    if (providerServiceMatch && method === "PATCH") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req, ["provider"]);
      const body = await readJson(req);
      const serviceId = decodeURIComponent(providerServiceMatch[1]);
      const service = db.get("SELECT * FROM services WHERE id = ? AND provider_id = ? AND is_demo = 0", serviceId, user.id);
      if (!service) throw apiError(404, "Service not found.");
      const titleFr = requireText(body.titleFr, "Service title", 2, 140);
      const price = Number(body.priceDzd);
      if (!Number.isSafeInteger(price) || price < 1 || price > 100_000_000) throw apiError(400, "Enter a valid price in DZD.");
      const now = new Date().toISOString();
      db.run("UPDATE services SET title_fr = ?, price_dzd = ?, description_fr = ?, status = 'pending', updated_at = ? WHERE id = ? AND provider_id = ?", titleFr, price, String(body.descriptionFr || "").trim().slice(0, 2000), now, serviceId, user.id);
      sendJson(res, 200, { service: db.get("SELECT * FROM services WHERE id = ?", serviceId) });
      return;
    }
    if (pathname === "/api/provider/availability" && method === "GET") {
      const user = requireUser(req, ["provider"]);
      sendJson(res, 200, { availability: db.all("SELECT weekday, start_time, end_time, is_available FROM availability WHERE provider_id = ? ORDER BY weekday", user.id) });
      return;
    }
    if (pathname === "/api/provider/availability" && method === "PUT") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req, ["provider"]);
      const body = await readJson(req);
      if (!Array.isArray(body.availability) || body.availability.length > 7) throw apiError(400, "Provide up to seven weekly availability entries.");
      const normalized = body.availability.map((item) => {
        const weekday = Number(item.weekday);
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6 ||
            !/^([01]\d|2[0-3]):[0-5]\d$/.test(item.startTime) ||
            !/^([01]\d|2[0-3]):[0-5]\d$/.test(item.endTime) || item.endTime <= item.startTime) {
          throw apiError(400, "Availability contains an invalid day or time range.");
        }
        return { weekday, startTime: item.startTime, endTime: item.endTime, isAvailable: item.isAvailable === false ? 0 : 1 };
      });
      if (new Set(normalized.map((item) => item.weekday)).size !== normalized.length) throw apiError(400, "Each weekday can only be listed once.");
      db.transaction(() => {
        db.run("DELETE FROM availability WHERE provider_id = ?", user.id);
        for (const item of normalized) {
          db.run("INSERT INTO availability (id, provider_id, weekday, start_time, end_time, is_available) VALUES (?, ?, ?, ?, ?, ?)", crypto.randomUUID(), user.id, item.weekday, item.startTime, item.endTime, item.isAvailable);
        }
      });
      sendJson(res, 200, { availability: normalized });
      return;
    }
    if (pathname === "/api/provider/bookings" && method === "GET") {
      const user = requireUser(req, ["provider"]);
      sendJson(res, 200, {
        bookings: db.all(
          "SELECT b.*, u.name AS client_name, u.phone AS client_phone, s.image_url FROM bookings b JOIN users u ON u.id = b.client_id JOIN services s ON s.id = b.service_id WHERE b.provider_id = ? ORDER BY CASE b.status WHEN 'pending' THEN 0 WHEN 'confirmed' THEN 1 ELSE 2 END, b.created_at DESC",
          user.id
        )
      });
      return;
    }
    const providerBookingMatch = pathname.match(/^\/api\/provider\/bookings\/([^/]+)$/);
    if (providerBookingMatch && method === "PATCH") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req, ["provider"]);
      const body = await readJson(req);
      if (!["confirmed", "rejected", "completed"].includes(body.status)) throw apiError(400, "Choose confirmed, rejected or completed.");
      const booking = db.get("SELECT * FROM bookings WHERE id = ? AND provider_id = ?", decodeURIComponent(providerBookingMatch[1]), user.id);
      if (!booking) throw apiError(404, "Booking not found.");
      if (body.status === "completed" ? booking.status !== "paid" : booking.status !== "pending") {
        throw apiError(409, "This request has already been processed.");
      }
      const now = new Date().toISOString();
      db.run("UPDATE bookings SET status = ?, updated_at = ? WHERE id = ? AND status = ?", body.status, now, booking.id, body.status === "completed" ? "paid" : "pending");
      const updated = db.get("SELECT * FROM bookings WHERE id = ?", booking.id);
      if (body.status !== "completed") notifyBookingChange(updated, body.status);
      sendJson(res, 200, { booking: updated });
      return;
    }

    if (pathname === "/api/notifications" && method === "GET") {
      const user = requireUser(req);
      sendJson(res, 200, { notifications: db.all("SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50", user.id) });
      return;
    }
    const notificationMatch = pathname.match(/^\/api\/notifications\/([^/]+)\/read$/);
    if (notificationMatch && method === "POST") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req);
      db.run("UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?", new Date().toISOString(), decodeURIComponent(notificationMatch[1]), user.id);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/api/push-subscriptions" && method === "POST") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req);
      const body = await readJson(req);
      notifications.saveSubscription(user.id, body.subscription);
      sendJson(res, 201, { ok: true });
      return;
    }
    if (pathname === "/api/payments/configured" && method === "GET") {
      requireUser(req, ["client"]);
      sendJson(res, 200, { configured: Boolean(config.chargilySecretKey), mode: config.chargilyMode });
      return;
    }
    const paymentMatch = pathname.match(/^\/api\/payments\/bookings\/([^/]+)$/);
    if (paymentMatch && method === "POST") {
      verifyRequestCsrf(req, url);
      const user = requireUser(req, ["client"]);
      const booking = db.get("SELECT * FROM bookings WHERE id = ? AND client_id = ?", decodeURIComponent(paymentMatch[1]), user.id);
      if (!booking) throw apiError(404, "Booking not found.");
      if (booking.status !== "confirmed") throw apiError(409, "The provider must confirm this booking before payment.");
      const existingPayment = db.get("SELECT * FROM payments WHERE booking_id = ?", booking.id);
      if (existingPayment?.status === "paid") throw apiError(409, "This booking has already been paid.");
      if (existingPayment?.status === "pending") {
        sendJson(res, 200, { checkoutUrl: existingPayment.checkout_url, checkoutId: existingPayment.checkout_id });
        return;
      }
      if (paymentCreations.has(booking.id)) throw apiError(409, "A checkout is already being created for this booking.");
      paymentCreations.add(booking.id);
      let checkout;
      try {
        checkout = await createChargilyCheckout({ booking, existingPayment, config, db });
      } catch (error) {
        if (error.statusCode) throw error;
        console.error("Chargily checkout request failed", error.message);
        throw apiError(502, "The payment provider is temporarily unavailable.");
      } finally {
        paymentCreations.delete(booking.id);
      }
      sendJson(res, 201, checkout);
      return;
    }

    if (pathname === "/api/admin/stats" && method === "GET") {
      requireUser(req, ["admin"]);
      const users = db.get("SELECT COUNT(*) AS total, SUM(role = 'client') AS clients, SUM(role = 'provider') AS providers FROM users WHERE status = 'active'");
      const bookings = db.get("SELECT COUNT(*) AS total, SUM(status = 'pending') AS pending, SUM(status = 'paid') AS paid, COALESCE(SUM(CASE WHEN status = 'paid' THEN total_dzd ELSE 0 END), 0) AS gross_dzd, COALESCE(SUM(CASE WHEN status = 'paid' THEN ROUND(total_dzd * commission_percent / 100) ELSE 0 END), 0) AS commission_dzd FROM bookings");
      const providerReviews = db.get("SELECT COUNT(*) AS count FROM provider_profiles WHERE status = 'pending'");
      const serviceReviews = db.get("SELECT COUNT(*) AS count FROM services WHERE status = 'pending' AND is_demo = 0");
      sendJson(res, 200, { users, bookings, pendingProviders: providerReviews.count, pendingServices: serviceReviews.count });
      return;
    }
    if (pathname === "/api/admin/providers" && method === "GET") {
      requireUser(req, ["admin"]);
      sendJson(res, 200, {
        providers: db.all(
          "SELECT p.*, u.name, u.email, u.phone, u.status AS account_status, (SELECT COUNT(*) FROM services s WHERE s.provider_id = p.user_id) AS service_count FROM provider_profiles p JOIN users u ON u.id = p.user_id ORDER BY CASE p.status WHEN 'pending' THEN 0 ELSE 1 END, p.created_at DESC LIMIT 200"
        )
      });
      return;
    }
    const adminProviderMatch = pathname.match(/^\/api\/admin\/providers\/([^/]+)$/);
    if (adminProviderMatch && method === "PATCH") {
      verifyRequestCsrf(req, url);
      const admin = requireUser(req, ["admin"]);
      const body = await readJson(req);
      if (!["approved", "rejected", "pending"].includes(body.status)) throw apiError(400, "Choose an available review status.");
      const providerId = decodeURIComponent(adminProviderMatch[1]);
      const profile = db.get("SELECT user_id FROM provider_profiles WHERE user_id = ?", providerId);
      if (!profile) throw apiError(404, "Provider profile not found.");
      db.run("UPDATE provider_profiles SET status = ?, updated_at = ? WHERE user_id = ?", body.status, new Date().toISOString(), providerId);
      audit(admin.id, "provider." + body.status, "provider", providerId);
      notifications.notify(providerId, {
        titleFr: body.status === "approved" ? "Profil validé" : "Profil mis à jour",
        titleAr: body.status === "approved" ? "تمت الموافقة على الملف" : "تم تحديث الملف",
        bodyFr: body.status === "approved" ? "Votre profil professionnel est maintenant validé." : "Le statut de votre profil a été mis à jour.",
        bodyAr: body.status === "approved" ? "تم التحقق من ملفك المهني." : "تم تحديث حالة ملفك."
      }, "/provider.html");
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/api/admin/services" && method === "GET") {
      requireUser(req, ["admin"]);
      const status = url.searchParams.get("status");
      const where = ["pending", "approved", "rejected"].includes(status) ? "WHERE s.status = ?" : "";
      const services = db.all(
        "SELECT s.*, p.business_name FROM services s JOIN provider_profiles p ON p.user_id = s.provider_id " + where + " ORDER BY s.is_demo, s.created_at DESC LIMIT 200",
        ...(where ? [status] : [])
      );
      sendJson(res, 200, { services });
      return;
    }
    const adminServiceMatch = pathname.match(/^\/api\/admin\/services\/([^/]+)$/);
    if (adminServiceMatch && method === "PATCH") {
      verifyRequestCsrf(req, url);
      const admin = requireUser(req, ["admin"]);
      const body = await readJson(req);
      if (!["approved", "rejected", "pending"].includes(body.status)) throw apiError(400, "Choose an available review status.");
      const serviceId = decodeURIComponent(adminServiceMatch[1]);
      const service = db.get("SELECT id, provider_id FROM services WHERE id = ? AND is_demo = 0", serviceId);
      if (!service) throw apiError(404, "Service not found.");
      db.run("UPDATE services SET status = ?, updated_at = ? WHERE id = ?", body.status, new Date().toISOString(), serviceId);
      audit(admin.id, "service." + body.status, "service", serviceId);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/api/admin/categories" && method === "GET") {
      requireUser(req, ["admin"]);
      sendJson(res, 200, { categories: db.all("SELECT * FROM categories ORDER BY name_fr") });
      return;
    }
    const commissionMatch = pathname.match(/^\/api\/admin\/categories\/([^/]+)\/commission$/);
    if (commissionMatch && method === "PATCH") {
      verifyRequestCsrf(req, url);
      const admin = requireUser(req, ["admin"]);
      const body = await readJson(req);
      const commission = Number(body.commissionPercent);
      if (!Number.isFinite(commission) || commission < 0 || commission > 50) throw apiError(400, "Commission must be between 0 and 50 percent.");
      const categoryId = decodeURIComponent(commissionMatch[1]);
      const result = db.run("UPDATE categories SET commission_percent = ? WHERE id = ?", commission, categoryId);
      if (!result.changes) throw apiError(404, "Category not found.");
      audit(admin.id, "commission.updated", "category", categoryId, { commissionPercent: commission });
      sendJson(res, 200, { ok: true, commissionPercent: commission });
      return;
    }
    if (pathname === "/api/admin/bookings" && method === "GET") {
      requireUser(req, ["admin"]);
      sendJson(res, 200, {
        bookings: db.all(
          "SELECT b.*, u.name AS client_name, p.business_name FROM bookings b JOIN users u ON u.id = b.client_id JOIN provider_profiles p ON p.user_id = b.provider_id ORDER BY b.created_at DESC LIMIT 300"
        )
      });
      return;
    }
    if (pathname === "/api/admin/users" && method === "GET") {
      requireUser(req, ["admin"]);
      sendJson(res, 200, { users: db.all("SELECT id, name, email, phone, role, status, created_at FROM users ORDER BY created_at DESC LIMIT 300") });
      return;
    }
    const adminUserMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (adminUserMatch && method === "PATCH") {
      verifyRequestCsrf(req, url);
      const admin = requireUser(req, ["admin"]);
      const body = await readJson(req);
      if (!["active", "suspended"].includes(body.status)) throw apiError(400, "Choose active or suspended.");
      const userId = decodeURIComponent(adminUserMatch[1]);
      if (userId === admin.id && body.status === "suspended") throw apiError(400, "You cannot suspend your own account.");
      const result = db.run("UPDATE users SET status = ?, updated_at = ? WHERE id = ?", body.status, new Date().toISOString(), userId);
      if (!result.changes) throw apiError(404, "Account not found.");
      audit(admin.id, "user." + body.status, "user", userId);
      if (body.status === "suspended") db.run("DELETE FROM sessions WHERE user_id = ?", userId);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === "/api/admin/disputes" && method === "GET") {
      requireUser(req, ["admin"]);
      sendJson(res, 200, { disputes: db.all("SELECT d.*, u.name AS client_name, b.service_title FROM disputes d JOIN users u ON u.id = d.client_id JOIN bookings b ON b.id = d.booking_id ORDER BY d.status, d.created_at DESC") });
      return;
    }
    const disputeAdminMatch = pathname.match(/^\/api\/admin\/disputes\/([^/]+)$/);
    if (disputeAdminMatch && method === "PATCH") {
      verifyRequestCsrf(req, url);
      const admin = requireUser(req, ["admin"]);
      const body = await readJson(req);
      const resolution = requireText(body.resolution, "Resolution", 5, 2000);
      const disputeId = decodeURIComponent(disputeAdminMatch[1]);
      const result = db.run("UPDATE disputes SET status = 'resolved', resolution = ?, updated_at = ? WHERE id = ? AND status = 'open'", resolution, new Date().toISOString(), disputeId);
      if (!result.changes) throw apiError(404, "Open dispute not found.");
      audit(admin.id, "dispute.resolved", "dispute", disputeId);
      sendJson(res, 200, { ok: true });
      return;
    }

    throw apiError(404, "API route not found.");
  }

  async function handler(req, res) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)");
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; script-src 'self' 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    if (config.secureCookies) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    try {
      const url = new URL(req.url, config.appBaseUrl);
      if (url.pathname.startsWith("/api/")) {
        await routeApi(req, res, url);
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") throw apiError(405, "Method not allowed.");
      const requested = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
      if (!staticPages.has(requested)) throw apiError(404, "Page not found.");
      const filePath = path.join(root, requested);
      let content;
      try {
        content = fs.readFileSync(filePath);
      } catch (error) {
        if (error.code === "ENOENT") throw apiError(404, "Page not found.");
        throw error;
      }
      const extension = path.extname(filePath);
      const type = extension === ".html" ? "text/html; charset=utf-8"
        : extension === ".css" ? "text/css; charset=utf-8"
          : extension === ".js" ? "text/javascript; charset=utf-8"
            : extension === ".webmanifest" ? "application/manifest+json; charset=utf-8" : "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": type,
        "Cache-Control": extension === ".html" ? "no-cache" : "public, max-age=3600"
      });
      res.end(req.method === "HEAD" ? undefined : content);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = error.statusCode || 500;
      if (status >= 500) console.error("Request failed", req.method, req.url, error.message);
      sendJson(res, status, { error: status >= 500 ? "An unexpected server error occurred." : error.message });
    }
  }

  return http.createServer(handler);
}

async function bootstrapAdmin(db) {
  const readline = require("node:readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question) => new Promise((resolve) => rl.question(question, resolve));
  const name = (await ask("Administrator name: ")).trim();
  const email = (await ask("Administrator email: ")).trim().toLowerCase();
  const phone = (await ask("Administrator phone: ")).trim();
  rl.close();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email address.");
  if (!name || !phone) throw new Error("Name and phone are required.");
  if (db.get("SELECT id FROM users WHERE role = 'admin'")) throw new Error("An administrator already exists.");
  const password = await readHiddenPassword();
  if (password.length < 12 || password.length > 128) throw new Error("Password must contain 12 to 128 characters.");
  const id = createAdmin(db, { name, email, phone, passwordHash: await hashPassword(password) });
  console.log("Administrator created:", id);
}

function readHiddenPassword() {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
    return Promise.reject(new Error("Run the administrator bootstrap from an interactive terminal."));
  }
  const readline = require("node:readline");
  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write("Administrator password (hidden): ");
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error) => {
      process.stdin.removeListener("keypress", onKeypress);
      process.stdin.setRawMode(false);
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onKeypress = (character, key) => {
      if (key && key.ctrl && key.name === "c") {
        finish(new Error("Administrator creation cancelled."));
      } else if (key && key.name === "return") {
        finish();
      } else if (key && key.name === "backspace") {
        value = value.slice(0, -1);
      } else if (character && !key.ctrl && !key.meta && character.length === 1) {
        value += character;
      }
    };
    process.stdin.on("keypress", onKeypress);
  });
}

if (require.main === module) {
  loadEnvironmentFile();
  let config;
  let db;
  try {
    config = readConfig();
    db = openDatabase(config.databasePath, { seedDemo: config.seedDemo });
    if (process.argv.includes("--create-admin")) {
      bootstrapAdmin(db)
        .catch((error) => { console.error(error.message); process.exitCode = 1; })
        .finally(() => db.close());
    } else {
      if (config.appEnv !== "production" && !process.env.SESSION_SECRET) {
        console.warn("Using a temporary development session secret; sessions expire when the server restarts.");
      }
      const server = createServer({ db, config });
      server.listen(config.port, config.host, () => {
        console.log("TAYEBLI listening on http://" + config.host + ":" + config.port);
        console.log("Database:", db.path);
      });
      const shutdown = () => server.close(() => { db.close(); process.exit(0); });
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    }
  } catch (error) {
    console.error(error.message);
    if (db) db.close();
    process.exitCode = 1;
  }
}

module.exports = { createServer, readConfig, loadEnvironmentFile };
