# SCANTY MARKET

SCANTY MARKET is a Ghana-first, multi-vendor marketplace for digital products such as templates, source code, WhatsApp bot scripts, ebooks, graphics, courses and software tools. The repository contains a Next.js App Router frontend and a server-side TypeScript domain/API layer backed by MongoDB.

## Stack

- Next.js 15, React 19 and TypeScript
- MongoDB with server-side domain validation and indexes
- Paystack gateway integration with server-side verification and idempotent webhook settlement
- Private S3-compatible storage (AWS S3, Cloudflare R2 or another compatible provider)
- Resend-compatible email delivery
- Optional malware scanning service, required for production publication

## Local setup

```bash
npm install
cp .env.example .env.local
npm run typecheck
npm test
npm run lint
npm run build
npm run dev
```

Configure MongoDB and run `npm run db:setup`. To bootstrap an administrator, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` only in the environment and run `npm run db:seed-admin`.

## Required production configuration

Set `MONGODB_URI`, `MONGODB_DB`, `APP_URL`, `SESSION_SECRET` and `DOWNLOAD_TOKEN_SECRET`. Production requires `STORAGE_DRIVER=s3` with a private bucket and working S3 credentials. Do not put credentials in `NEXT_PUBLIC_*` variables or commit `.env` files.

Set `PAYSTACK_SECRET_KEY` before enabling paid checkout. The gateway callback is not treated as payment confirmation: the server verifies the reference, amount, currency and gateway status. Register `{APP_URL}/api/payments/webhook` in Paystack and preserve the signature header.

Set `RESEND_API_KEY` and `EMAIL_FROM` for verification and password-reset mail. Set `MALWARE_SCAN_URL` and `MALWARE_SCAN_TOKEN` for production uploads; unscanned files must not be published. Use a private object store and short-lived download links.

## API and security

The API is exposed through `/api/[...path]`. Product search, product details, authentication, checkout, orders, downloads, reviews, seller operations and admin operations are implemented in the existing service layer. Roles are enforced server-side. Seller products require approval, buyer orders are scoped to the buyer, and admin routes require an administrator actor.

Money is represented as integer pesewas. Seller commission is calculated on the server, wallet changes are recorded in an idempotent ledger, and withdrawal accounts require administrator approval. Private product file keys are removed from public responses.

## Routes

The storefront includes the homepage, catalogue, categories, product detail pages, login, registration, cart, orders, buyer dashboard, seller workspace, admin workspace, help and legal policy pages. The interactive shell loads catalogue data from the real API and intentionally does not fabricate sales, balances or review statistics.

## Verification

Run the full verification sequence before deployment:

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

The test suite covers authentication, authorization, seller isolation, product moderation, upload validation and malware rejection, secure downloads, payment verification and webhook replay protection, commissions, wallet consistency, withdrawals and refunds.
