# PixelMart Server

Express and MongoDB API for PixelMart, with Better Auth sessions, role-based access control, Stripe checkout, and private digital-product file downloads.

## Local development

1. Install Node.js 20 or later.
2. Copy `.env.example` to `.env` and configure MongoDB and a random `BETTER_AUTH_SECRET` of at least 32 characters.
3. Set `BETTER_AUTH_URL` to the server origin and `CLIENT_URL` to the exact client origin.
4. Install dependencies and start the API:

   ```bash
   npm install
   npm run dev
   ```

The API listens on port 5000 by default. Configure the client with `NEXT_PUBLIC_API_URL=http://localhost:5000/api`. Use `/api/health/ready` as a deployment readiness check.

## Admin setup

Set `ADMIN_NAME`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` in the server environment, then run `npm run seed:admin` once after MongoDB is available. `ADMIN_IMAGE` is optional; the seed script uses a default avatar when it is unset.

## Demo products

After configuring `MONGODB_URI`, run `npm run seed` to insert the demo catalog once. It leaves a non-empty products collection unchanged.

## Stripe setup

Set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` in the server environment. Register `https://YOUR_API_HOST/api/payments/webhook` with Stripe and enable the checkout session completion and expiration events handled by the API. Keep Stripe secrets out of the client.

## Private product files

Uploads are stored outside the public web root. Configure `PRIVATE_UPLOAD_DIR` to a persistent private volume in production so product files survive server redeploys. Downloads require a paid order.

## Deployment

Deploy this directory to a Node.js host with persistent storage and configure the variables in `.env.example` in the host's secret environment settings. Set `CLIENT_URL` to the deployed client origin. Do not commit `.env` or `node_modules`.
