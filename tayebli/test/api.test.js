"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { openDatabase, createAdmin } = require("../database");
const { hashPassword, createWebhookSignature } = require("../security");
const { createServer } = require("../server");

test("role-based marketplace, booking, moderation and verified payment webhook", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tayebli-test-"));
  const db = openDatabase(path.join(directory, "test.sqlite3"), { seedDemo: true });
  const adminId = createAdmin(db, {
    name: "Test Admin",
    email: "admin@example.test",
    phone: "+213555000001",
    passwordHash: await hashPassword("TestAdmin!Pass123")
  });
  const config = {
    appEnv: "test",
    appBaseUrl: "http://127.0.0.1",
    sessionSecret: crypto.randomBytes(48).toString("base64url"),
    secureCookies: false,
    chargilyMode: "test",
    chargilySecretKey: "test_secret_for_tests_only",
    vapidPublicKey: "",
    vapidPrivateKey: "",
    vapidSubject: ""
  };
  const server = createServer({ db, config });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const origin = "http://127.0.0.1:" + server.address().port;
  const cookies = new Map();
  let csrfToken = "";
  function rememberCookies(response) {
    const values = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get("set-cookie")].filter(Boolean);
    for (const value of values) {
      const pair = value.split(";")[0];
      const index = pair.indexOf("=");
      if (index < 0) continue;
      const name = pair.slice(0, index);
      if (value.includes("Max-Age=0")) cookies.delete(name);
      else cookies.set(name, pair);
    }
  }
  async function getCsrf() {
    const response = await fetch(origin + "/api/auth/csrf");
    rememberCookies(response);
    const data = await response.json();
    csrfToken = data.csrfToken;
  }
  async function request(route, options = {}) {
    const method = options.method || "GET";
    const headers = new Headers(options.headers || {});
    if (!["GET", "HEAD"].includes(method)) {
      if (!csrfToken) await getCsrf();
      headers.set("Content-Type", "application/json");
      headers.set("X-CSRF-Token", csrfToken);
    }
    if (cookies.size) headers.set("Cookie", Array.from(cookies.values()).join("; "));
    const response = await fetch(origin + route, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    });
    rememberCookies(response);
    return { response, data: await response.json() };
  }

  const health = await request("/api/health");
  assert.equal(health.response.status, 200);

  const client = await request("/api/auth/register", {
    method: "POST",
    body: { name: "Client Test", email: "client@example.test", phone: "+213555000010", password: "Client!Password123", role: "client" }
  });
  assert.equal(client.response.status, 201);
  assert.equal(client.data.user.role, "client");
  const forbidden = await request("/api/provider/bookings");
  assert.equal(forbidden.response.status, 403);

  const badCsrf = await fetch(origin + "/api/client/favorites/chorba", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: Array.from(cookies.values()).join("; "), "X-CSRF-Token": "invalid" },
    body: "{}"
  });
  assert.equal(badCsrf.status, 403);

  const booking = await request("/api/bookings", {
    method: "POST",
    body: { serviceId: "chorba", date: "2027-01-10", time: "12:30", quantity: 2 }
  });
  assert.equal(booking.response.status, 201);
  assert.equal(booking.data.booking.total_dzd, 3600);
  assert.equal(booking.data.booking.status, "pending");

  const invalidDate = await request("/api/bookings", {
    method: "POST",
    body: { serviceId: "hotel", date: "2027-01-12", endDate: "2027-01-11", time: "15:00", quantity: 2 }
  });
  assert.equal(invalidDate.response.status, 400);

  const provider = await request("/api/auth/register", {
    method: "POST",
    body: { name: "Provider Test", email: "provider@example.test", phone: "+213555000020", password: "Provider!Password123", role: "provider" }
  });
  assert.equal(provider.response.status, 201);
  assert.equal(provider.data.user.profileStatus, "pending");
  const profile = await request("/api/provider/profile", {
    method: "PUT",
    body: { businessName: "Atelier Test", city: "Alger", wilaya: "Alger", bio: "Prestataire de test", contactPhone: "+213555000020" }
  });
  assert.equal(profile.response.status, 200);

  const createdService = await request("/api/provider/services", {
    method: "POST",
    body: {
      categoryId: "food",
      titleFr: "Plat test",
      titleAr: "طبق تجريبي",
      descriptionFr: "Description de test",
      descriptionAr: "وصف تجريبي",
      priceDzd: 2500,
      unit: "plat",
      imageUrl: "https://images.unsplash.com/test"
    }
  });
  assert.equal(createdService.response.status, 201);
  assert.equal(createdService.data.service.status, "pending");
  let publicServices = await request("/api/services");
  assert.equal(publicServices.data.services.some((service) => service.id === createdService.data.service.id), false);

  const adminLogin = await request("/api/auth/login", {
    method: "POST",
    body: { identifier: "admin@example.test", password: "TestAdmin!Pass123" }
  });
  assert.equal(adminLogin.response.status, 200);
  assert.equal(adminLogin.data.user.id, adminId);
  const approveProvider = await request("/api/admin/providers/" + provider.data.user.id, { method: "PATCH", body: { status: "approved" } });
  assert.equal(approveProvider.response.status, 200);
  const approveService = await request("/api/admin/services/" + createdService.data.service.id, { method: "PATCH", body: { status: "approved" } });
  assert.equal(approveService.response.status, 200);
  const commission = await request("/api/admin/categories/food/commission", { method: "PATCH", body: { commissionPercent: 12.5 } });
  assert.equal(commission.response.status, 200);

  const loginProvider = await request("/api/auth/login", {
    method: "POST",
    body: { identifier: "provider@example.test", password: "Provider!Password123" }
  });
  assert.equal(loginProvider.response.status, 200);
  publicServices = await request("/api/services");
  assert.equal(publicServices.data.services.some((service) => service.id === createdService.data.service.id), true);

  const loginClient = await request("/api/auth/login", {
    method: "POST",
    body: { identifier: "client@example.test", password: "Client!Password123" }
  });
  assert.equal(loginClient.response.status, 200);
  const secondBooking = await request("/api/bookings", {
    method: "POST",
    body: { serviceId: createdService.data.service.id, date: "2027-02-01", time: "13:00", quantity: 2 }
  });
  assert.equal(secondBooking.data.booking.total_dzd, 5000);
  const loginProviderAgain = await request("/api/auth/login", {
    method: "POST",
    body: { identifier: "provider@example.test", password: "Provider!Password123" }
  });
  assert.equal(loginProviderAgain.response.status, 200);
  const providerStats = await request("/api/provider/stats");
  assert.equal(providerStats.response.status, 200);
  assert.equal(providerStats.data.stats.bookings, 1);
  const accept = await request("/api/provider/bookings/" + secondBooking.data.booking.id, { method: "PATCH", body: { status: "confirmed" } });
  assert.equal(accept.data.booking.status, "confirmed");
  db.run(
    "INSERT INTO payments (id, booking_id, checkout_id, checkout_url, amount_dzd, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
    crypto.randomUUID(), secondBooking.data.booking.id, "checkout_test_01", "https://pay.chargily.dz/test/checkouts/test", 5000, new Date().toISOString(), new Date().toISOString()
  );
  const event = {
    id: "event_test_01",
    entity: "event",
    livemode: false,
    type: "checkout.paid",
    data: {
      id: "checkout_test_01",
      entity: "checkout",
      status: "paid",
      amount: 5000,
      currency: "dzd",
      metadata: { booking_id: secondBooking.data.booking.id }
    }
  };
  const raw = JSON.stringify(event);
  const signature = createWebhookSignature(raw, config.chargilySecretKey);
  const invalidSignature = await fetch(origin + "/api/payments/webhook", {
    method: "POST",
    headers: { signature: "0".repeat(64) },
    body: raw
  });
  assert.equal(invalidSignature.status, 403);
  assert.equal(db.get("SELECT status FROM bookings WHERE id = ?", secondBooking.data.booking.id).status, "confirmed");
  const paid = await fetch(origin + "/api/payments/webhook", { method: "POST", headers: { signature }, body: raw });
  assert.equal(paid.status, 200);
  assert.equal(db.get("SELECT status FROM bookings WHERE id = ?", secondBooking.data.booking.id).status, "paid");
  const duplicate = await fetch(origin + "/api/payments/webhook", { method: "POST", headers: { signature }, body: raw });
  assert.equal(duplicate.status, 200);
  assert.equal(db.get("SELECT COUNT(*) AS count FROM webhook_events WHERE event_id = ?", event.id).count, 1);
});
