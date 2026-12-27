require("dotenv").config();
const mongoose=require("mongoose");
async function seed(){
  await mongoose.connect(process.env.MONGODB_URI);
  console.log("Connected. Use POST /api/seed to seed the marketplace.");
  await mongoose.disconnect();
}
seed().catch(console.error);
