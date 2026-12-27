require("dotenv").config();
const mongoose=require("mongoose");
const demoProducts=require("./demo-products");
const { seedDemoProducts }=require("./seed-demo-products");

async function seed(){
  if(!process.env.MONGODB_URI)throw new Error("MONGODB_URI is required");
  await mongoose.connect(process.env.MONGODB_URI);
  try{
    const inserted=await seedDemoProducts(mongoose.connection.db.collection("products"),demoProducts);
    console.log(inserted?`Seeded ${inserted} demo products`:"Products already exist; no changes made");
  }finally{
    await mongoose.disconnect();
  }
}

seed().catch(error=>{console.error("Demo seeding failed:",error);process.exitCode=1});
