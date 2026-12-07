"use strict";

const crypto = require("node:crypto");
const webPush = require("web-push");

function createNotifications(db, config) {
  const pushEnabled = Boolean(config.vapidPublicKey && config.vapidPrivateKey && config.vapidSubject);
  if (pushEnabled) {
    webPush.setVapidDetails(config.vapidSubject, config.vapidPublicKey, config.vapidPrivateKey);
  }

  function notify(userId, message, href = "") {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.run(
      "INSERT INTO notifications (id, user_id, title_fr, title_ar, body_fr, body_ar, href, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      userId,
      message.titleFr,
      message.titleAr,
      message.bodyFr,
      message.bodyAr,
      href,
      now
    );

    if (pushEnabled) {
      const rows = db.all("SELECT id, subscription_json FROM push_subscriptions WHERE user_id = ?", userId);
      for (const row of rows) {
        let subscription;
        try {
          subscription = JSON.parse(row.subscription_json);
        } catch (error) {
          console.error("Invalid stored push subscription", row.id, error.message);
          continue;
        }
        webPush.sendNotification(subscription, JSON.stringify({
          title: message.titleFr,
          body: message.bodyFr,
          url: href || "/client.html"
        })).catch((error) => {
          if (error.statusCode === 404 || error.statusCode === 410) {
            db.run("DELETE FROM push_subscriptions WHERE id = ?", row.id);
            return;
          }
          console.error("Push notification delivery failed", error.statusCode || "unknown");
        });
      }
    }
    return id;
  }

  function saveSubscription(userId, subscription) {
    if (!pushEnabled) {
      const error = new Error("Push notifications are not configured.");
      error.statusCode = 503;
      throw error;
    }
    if (!subscription || typeof subscription !== "object" || typeof subscription.endpoint !== "string" ||
        !subscription.endpoint.startsWith("https://") || !subscription.keys ||
        typeof subscription.keys.p256dh !== "string" || typeof subscription.keys.auth !== "string") {
      const error = new Error("Invalid push subscription.");
      error.statusCode = 400;
      throw error;
    }
    const id = crypto.randomUUID();
    db.run(
      "INSERT INTO push_subscriptions (id, user_id, endpoint, subscription_json, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, subscription_json = excluded.subscription_json",
      id,
      userId,
      subscription.endpoint,
      JSON.stringify(subscription),
      new Date().toISOString()
    );
  }

  return { notify, saveSubscription, pushEnabled };
}

module.exports = { createNotifications };
