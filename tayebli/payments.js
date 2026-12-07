"use strict";

const { randomUUID } = require("node:crypto");

function chargilyBaseUrl(mode) {
  if (mode === "test") return "https://pay.chargily.net/test/api/v2";
  if (mode === "live") return "https://pay.chargily.net/api/v2";
  throw new Error("CHARGILY_MODE must be test or live.");
}

async function createChargilyCheckout({ booking, existingPayment, config, db }) {
  if (!config.chargilySecretKey) {
    const error = new Error("Online payment is not configured.");
    error.statusCode = 503;
    throw error;
  }
  const baseUrl = chargilyBaseUrl(config.chargilyMode);
  const locale = config.paymentLocale === "ar" ? "ar" : "fr";
  const response = await fetch(baseUrl + "/checkouts", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + config.chargilySecretKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      amount: booking.total_dzd,
      currency: "dzd",
      description: "TAYEBLI - réservation " + booking.id,
      success_url: config.appBaseUrl + "/client.html?payment=return",
      failure_url: config.appBaseUrl + "/client.html?payment=failed",
      webhook_endpoint: config.appBaseUrl + "/api/payments/webhook",
      locale,
      metadata: {
        booking_id: booking.id,
        client_id: booking.client_id
      }
    }),
    signal: AbortSignal.timeout(15000)
  });

  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    console.error("Chargily returned a non-JSON response", response.status);
    const invalidResponse = new Error("The payment provider returned an invalid response.");
    invalidResponse.statusCode = 502;
    throw invalidResponse;
  }
  if (!response.ok) {
    console.error("Chargily checkout request failed", response.status, payload?.message || payload?.errors || "");
    const providerError = new Error("The payment provider could not create a checkout.");
    providerError.statusCode = 502;
    throw providerError;
  }

  let checkoutUrl;
  try {
    checkoutUrl = new URL(payload.checkout_url);
  } catch (error) {
    const invalidCheckout = new Error("The payment provider returned an invalid checkout URL.");
    invalidCheckout.statusCode = 502;
    throw invalidCheckout;
  }
  if (checkoutUrl.protocol !== "https:" || !["pay.chargily.dz", "pay.chargily.net"].includes(checkoutUrl.hostname) ||
      typeof payload.id !== "string" || Number(payload.amount) !== booking.total_dzd || String(payload.currency).toLowerCase() !== "dzd") {
    const invalidCheckout = new Error("The payment provider returned a mismatched checkout.");
    invalidCheckout.statusCode = 502;
    throw invalidCheckout;
  }

  const now = new Date().toISOString();
  if (existingPayment) {
    db.run(
      "UPDATE payments SET checkout_id = ?, checkout_url = ?, amount_dzd = ?, status = 'pending', updated_at = ? WHERE id = ?",
      payload.id,
      checkoutUrl.toString(),
      booking.total_dzd,
      now,
      existingPayment.id
    );
  } else {
    db.run(
      "INSERT INTO payments (id, booking_id, checkout_id, checkout_url, amount_dzd, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
      randomUUID(),
      booking.id,
      payload.id,
      checkoutUrl.toString(),
      booking.total_dzd,
      now,
      now
    );
  }

  return { checkoutUrl: checkoutUrl.toString(), checkoutId: payload.id };
}

module.exports = { chargilyBaseUrl, createChargilyCheckout };
