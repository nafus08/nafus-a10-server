require("dotenv").config();
const mongoose = require("mongoose");
const { createAuth } = require("./auth");

async function seedAdmin() {
  const { MONGODB_URI, BETTER_AUTH_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (!MONGODB_URI) throw new Error("MONGODB_URI is required");
  if (!BETTER_AUTH_SECRET || BETTER_AUTH_SECRET.length < 32) throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) throw new Error("Set ADMIN_EMAIL and ADMIN_PASSWORD in server/.env");

  await mongoose.connect(MONGODB_URI);
  const db = mongoose.connection.db;
  const auth = createAuth(db);
  const email = ADMIN_EMAIL.toLowerCase();
  const existing = await db.collection("users").findOne({ email });
  if (existing) {
    const credential = await db.collection("accounts").findOne({
      userId: { $in: [existing._id, String(existing._id)] },
      providerId: "credential"
    });
    if (!credential) {
      throw new Error("This email is from a legacy account. Choose a new ADMIN_EMAIL for Better Auth.");
    }
  }
  const result = existing
    ? await auth.api.signInEmail({ body: { email, password: ADMIN_PASSWORD } })
    : await auth.api.signUpEmail({
        body: {
          name: process.env.ADMIN_NAME || "PixelMart Admin",
          email,
          password: ADMIN_PASSWORD,
          image: process.env.ADMIN_IMAGE || "https://api.dicebear.com/9.x/initials/svg?seed=PixelMart"
        }
      });
  const userId = new mongoose.Types.ObjectId(result.user.id);
  await db.collection("users").updateOne({ _id: userId }, { $set: { role: "Admin", status: "active" } });
  console.log(`Admin account ready for ${email}`);
  await mongoose.disconnect();
}

seedAdmin().catch(async (error) => {
  console.error("Admin setup failed:", error.message);
  await mongoose.disconnect();
  process.exitCode = 1;
});
