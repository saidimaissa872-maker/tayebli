"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const root = __dirname;

const demoProviders = [
  { id: "demo-food", email: "food-demo@tayebli.invalid", business: "Tayebli Cuisine", city: "Alger", category: "food" },
  { id: "demo-stay", email: "stay-demo@tayebli.invalid", business: "Tayebli Séjours", city: "Oran", category: "stay" },
  { id: "demo-event", email: "event-demo@tayebli.invalid", business: "Tayebli Événements", city: "Constantine", category: "event" }
];

const demoServices = [
  ["chorba", "demo-food", "food", "Table de Yasmine", "مائدة ياسمين", "Cuisine maison · Couscous & plats traditionnels", "طبخ منزلي · كسكس وأطباق تقليدية", "Alger", "Alger", 1800, "plat", "photo-1547592180-85f173990554"],
  ["grill", "demo-food", "food", "Le Jardin des Saveurs", "حديقة النكهات", "Restaurant familial · Grillades & salades", "مطعم عائلي · مشاوي وسلطات", "Alger", "Alger", 2400, "personne", "photo-1555939594-58d7cb561ad1"],
  ["cuisine", "demo-food", "food", "Les Saveurs du Bled", "نكهات البلاد", "Cuisine algérienne · Livraison & retrait", "مأكولات جزائرية · توصيل واستلام", "Sétif", "Sétif", 1500, "plat", "photo-1547592180-85f173990554"],
  ["hotel", "demo-stay", "stay", "Dar El Bahia", "دار الباهية", "Maison d'hôtes · Jardin & petit-déjeuner", "دار ضيافة · حديقة وفطور", "Oran", "Oran", 12500, "nuit", "photo-1611892440504-42a792e24d32"],
  ["stay2", "demo-stay", "stay", "Les Dunes de Zéralda", "كثبان زرالدة", "Hôtel & spa · Au bord de la mer", "فندق وسبا · على شاطئ البحر", "Alger", "Alger", 18000, "nuit", "photo-1571896349842-33c89424de2d"],
  ["event", "demo-event", "event", "Les Noces d'Or", "ليالي الذهب", "Décoration florale · Mariages & fiançailles", "تنسيق الزهور · أعراس وخطوبة", "Constantine", "Constantine", 45000, "prestation", "photo-1519225421980-715cb0215aed"],
  ["cake", "demo-event", "event", "Douceurs de Lina", "حلويات لينا", "Pâtisserie artisanale · Gâteaux sur mesure", "حلويات تقليدية · كعكات حسب الطلب", "Tizi Ouzou", "Tizi Ouzou", 8500, "gâteau", "photo-1488477181946-6428a0291777"],
  ["photo", "demo-event", "event", "Lumière Studio", "استوديو لوميار", "Photographie & vidéo · Vos plus beaux instants", "تصوير فوتوغرافي وفيديو · أجمل لحظاتك", "Annaba", "Annaba", 32000, "prestation", "photo-1511285560929-80b456fea0bc"]
];

function openDatabase(databasePath, options = {}) {
  const resolvedPath = path.isAbsolute(databasePath)
    ? databasePath
    : path.resolve(root, databasePath || "./data/tayebli.sqlite3");
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  const sqlite = new DatabaseSync(resolvedPath);
  sqlite.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  sqlite.exec(fs.readFileSync(path.join(root, "schema.sql"), "utf8"));

  const db = {
    all(sql, ...params) {
      return sqlite.prepare(sql).all(...params);
    },
    get(sql, ...params) {
      return sqlite.prepare(sql).get(...params);
    },
    run(sql, ...params) {
      return sqlite.prepare(sql).run(...params);
    },
    transaction(callback) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const result = callback();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    close() {
      sqlite.close();
    },
    path: resolvedPath
  };

  seedCategories(db);
  if (options.seedDemo) seedDemo(db);
  return db;
}

function seedCategories(db) {
  const rows = [
    ["food", "Restaurants & cuisine", "مطاعم ومأكولات", 10],
    ["stay", "Hôtels & hébergements", "فنادق وإقامات", 10],
    ["event", "Événements & prestations", "مناسبات وخدمات", 12]
  ];
  for (const [id, nameFr, nameAr, commission] of rows) {
    db.run(
      "INSERT INTO categories (id, name_fr, name_ar, commission_percent) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
      id,
      nameFr,
      nameAr,
      commission
    );
  }
}

function seedDemo(db) {
  const now = new Date().toISOString();
  for (const provider of demoProviders) {
    db.run(
      "INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'provider', ?, ?) ON CONFLICT(id) DO NOTHING",
      provider.id,
      provider.business,
      provider.email,
      "+21300000000" + (demoProviders.indexOf(provider) + 1),
      "disabled-demo-account",
      now,
      now
    );
    db.run(
      "INSERT INTO provider_profiles (user_id, business_name, bio, city, wilaya, contact_phone, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?) ON CONFLICT(user_id) DO NOTHING",
      provider.id,
      provider.business,
      "Profil de démonstration — remplacez ces exemples par vos partenaires.",
      provider.city,
      provider.city,
      "+21300000000" + (demoProviders.indexOf(provider) + 1),
      now,
      now
    );
  }

  for (const service of demoServices) {
    const [id, providerId, category, titleFr, titleAr, descriptionFr, descriptionAr, city, wilaya, price, unit, image] = service;
    db.run(
      "INSERT INTO services (id, provider_id, category_id, title_fr, title_ar, description_fr, description_ar, city, wilaya, price_dzd, unit, image_url, status, is_demo, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', 1, ?, ?) ON CONFLICT(id) DO NOTHING",
      id,
      providerId,
      category,
      titleFr,
      titleAr,
      descriptionFr,
      descriptionAr,
      city,
      wilaya,
      price,
      unit,
      "https://images.unsplash.com/" + image + "?auto=format&fit=crop&w=700&q=80",
      now,
      now
    );
  }
}

function createAdmin(db, { name, email, phone, passwordHash }) {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  db.run(
    "INSERT INTO users (id, name, email, phone, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'admin', ?, ?)",
    id,
    name,
    email.toLowerCase(),
    phone,
    passwordHash,
    now,
    now
  );
  return id;
}

module.exports = { openDatabase, createAdmin };
