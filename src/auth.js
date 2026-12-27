const { betterAuth } = require("better-auth");
const { APIError, createAuthMiddleware } = require("better-auth/api");
const { mongodbAdapter } = require("better-auth/adapters/mongodb");

function createAuth(db) {
  const clientUrl = process.env.CLIENT_URL || "http://localhost:3000";
  const trustedOrigins = clientUrl.split(",").map((origin) => origin.trim()).filter(Boolean);
  const isProduction = process.env.NODE_ENV === "production";
  const socialProviders = {};

  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    socialProviders.google = {
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET
    };
  }

  return betterAuth({
    appName: "PixelMart",
    baseURL: process.env.BETTER_AUTH_URL || "http://localhost:5000",
    basePath: "/api/auth",
    trustedOrigins,
    database: mongodbAdapter(db),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
      maxPasswordLength: 128
    },
    socialProviders,
    user: {
      modelName: "users",
      additionalFields: {
        role: { type: "string", required: false, defaultValue: "Buyer", input: false },
        status: { type: "string", required: false, defaultValue: "active", input: false },
        phone: { type: "string", required: false, input: true },
        bio: { type: "string", required: false, input: true }
      }
    },
    session: {
      modelName: "sessions",
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24
    },
    account: { modelName: "accounts" },
    verification: { modelName: "verifications" },
    advanced: {
      defaultCookieAttributes: {
        sameSite: isProduction ? "none" : "lax",
        secure: isProduction,
        httpOnly: true
      }
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-up/email") return;
        const body = ctx.body || {};
        const password = typeof body.password === "string" ? body.password : "";
        if (password.length < 6 || !/[A-Z]/.test(password) || !/[a-z]/.test(password)) {
          throw new APIError("BAD_REQUEST", {
            message: "Password needs at least 6 characters, including uppercase and lowercase letters."
          });
        }
        if (typeof body.image !== "string" || !body.image.trim()) {
          throw new APIError("BAD_REQUEST", { message: "Profile photo URL is required." });
        }
        try {
          const imageUrl = new URL(body.image);
          if (imageUrl.protocol !== "https:" && imageUrl.protocol !== "http:") throw new Error("Unsupported protocol");
        } catch {
          throw new APIError("BAD_REQUEST", { message: "Enter a valid profile photo URL." });
        }
      })
    }
  });
}

module.exports = { createAuth };
