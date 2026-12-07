# TAYEBLI

TAYEBLI is a bilingual French/Arabic services marketplace with separate client, provider and administrator workspaces. The backend and data store are independent from the other applications in the parent folder.

## Requirements and local start

- Node.js 22.5 or later (the server uses Node's built-in SQLite driver).
- Copy `.env.example` to `.env`, choose a `SESSION_SECRET` of at least 32 random bytes, then run:

  ```powershell
  Copy-Item .env.example .env
  npm install
  npm start
  ```

- Open `http://127.0.0.1:8080/`.
- The development database is created at `data/tayebli.sqlite3`. Demo listings are seeded only in development; no demo user or default password is created.

## Separate pages

- `/` — public marketplace
- `/login.html` — registration and login
- `/client.html` — client reservations, favourites, notifications and payments
- `/provider.html` — provider profile, services, availability and booking requests
- `/admin.html` — users, provider/service moderation, category commissions, disputes and statistics

The app uses one central relational database for consistent users, bookings, payments and commissions. It is a dedicated TAYEBLI database, not a separate database per role.

## First administrator

Create the first administrator interactively; the password is read without echo and is never placed in shell history:

```powershell
npm run admin:create
```

The command refuses to overwrite an existing account. Do not expose the administrator registration through the public sign-up page.

## Payments

Chargily Pay is the checkout provider for CIB/Edahabia. Create a Chargily account, use **test** API keys first, and set `CHARGILY_MODE=test` and `CHARGILY_SECRET_KEY` in the server environment. The backend creates checkouts and only marks a reservation as paid after validating Chargily's HMAC-signed webhook against the stored checkout and amount. A browser redirect is not proof of payment.

Before accepting real payments, complete Chargily merchant verification, switch to the matching live key and `CHARGILY_MODE=live`, register `https://your-domain/api/payments/webhook` in Chargily, and confirm the success/failure URLs. Provider payouts are not automated; commission and provider amounts are recorded for settlement.

## Notifications

In-app notifications are stored in SQLite. Optional browser push requires HTTPS and VAPID keys. Generate a key pair with:

```powershell
npx web-push generate-vapid-keys
```

Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and a real `VAPID_SUBJECT` (for example `mailto:ops@your-domain.dz`). Push delivery requires the user to grant browser permission.

## Production deployment

1. Use a single application instance with a persistent disk mounted at `/app/data`; SQLite is suitable for a single-node launch, not horizontally scaled multi-instance traffic.
2. Put the service behind an HTTPS reverse proxy. Set `APP_ENV=production`, `APP_BASE_URL` to the canonical HTTPS origin, `SESSION_SECRET` to a cryptographically random value, `SEED_DEMO_DATA=false`, and `CHARGILY_MODE`/keys.
3. Keep secrets in the hosting provider's secret manager, not in source control or an image. Back up `data/tayebli.sqlite3` regularly and test restoration.
4. Configure Chargily's webhook and test the full checkout and webhook flow in test mode before switching to live.
5. Run `npm test` before deployment.

Example secret generation:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

## Security and scope

Passwords are stored as scrypt hashes; sessions use HttpOnly cookies, CSRF protection, role checks and login throttling. Admin accounts are created only by the local bootstrap command. Never trust client-provided prices or payment-return URLs.

This repository does not include merchant credentials, a production domain, TLS certificates, Chargily account verification, or a hosting account. Those must be supplied/configured by the operator before live launch. Legal/privacy terms, business verification requirements, dispute policies and provider payout procedures should be reviewed before opening registrations publicly.
