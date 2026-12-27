require("dotenv").config();
const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
const Stripe = require("stripe");
const multer = require("multer");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { fromNodeHeaders, toNodeHandler } = require("better-auth/node");
const { createAuth } = require("./auth");
const { isValidHttpUrl, validateProductMedia, validateSellerApplication } = require("./validation");

const app = express();
const clientOrigins=(process.env.CLIENT_URL||"http://localhost:3000").split(",").map(origin=>origin.trim()).filter(Boolean);
app.use(cors({ origin(origin,callback){
  if(!origin||clientOrigins.includes(origin))return callback(null,true);
  return callback(new Error("Origin is not allowed by CORS"));
},credentials:true }));
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
let auth;
app.all("/api/auth/{*path}", (req, res) => {
  if (!auth) return res.status(503).json({ message: "Authentication service is starting" });
  return toNodeHandler(auth)(req, res);
});

const userSchema = new mongoose.Schema({
  name: { type: String, required: true }, email: { type: String, required: true, lowercase: true },
  passwordHash: String, image: String, role: { type: String, enum: ["Buyer","Seller","Admin"], default: "Buyer" },
  status: { type: String, enum: ["active","blocked"], default: "active" }, phone: String, bio: String
}, { timestamps: true });
userSchema.index({ role: 1, status: 1 });
const productSchema = new mongoose.Schema({
  name: { type: String, required: true }, category: String, shortDescription: String, description: String,
  thumbnail: String, price: Number, discountPrice: Number, tags: [String], fileType: String, fileSize: String,
  previewImages: [String], storageKey: String,
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, sellerName: String,
  status: { type: String, enum:["Pending","Approved","Rejected","Archived"], default:"Pending" },
  rejectionReason: String, totalSales: { type:Number, default:0 }, rating: { type:Number, default:0 }
}, { timestamps:true });
productSchema.index({status:1,category:1,createdAt:-1});
productSchema.index({status:1,totalSales:-1});
productSchema.index({sellerId:1,status:1,createdAt:-1});
const orderSchema = new mongoose.Schema({
  buyerId: mongoose.Schema.Types.ObjectId, buyerEmail:String, items:[{ productId:mongoose.Schema.Types.ObjectId, name:String, sellerId:mongoose.Schema.Types.ObjectId, price:Number }],
  amount:Number, paymentStatus:{type:String, enum:["Paid","Pending","Failed","Cancelled"], default:"Pending"},
  orderStatus:{type:String, enum:["Completed","Processing","Cancelled"], default:"Processing"},
  transactionId:String, checkoutSessionId:String, gateway:String, validatedAt:Date
}, { timestamps:true });
orderSchema.index({buyerId:1,createdAt:-1});
orderSchema.index({paymentStatus:1,"items.sellerId":1,createdAt:-1});
orderSchema.index({transactionId:1},{sparse:true});
const reviewSchema = new mongoose.Schema({
  buyerId:mongoose.Schema.Types.ObjectId, buyerName:String, productId:mongoose.Schema.Types.ObjectId, productName:String,
  rating:{type:Number,min:1,max:5}, comment:String,
  status:{type:String,enum:["active","removed"],default:"active"}, moderationReason:String
}, { timestamps:true });
reviewSchema.index({ buyerId: 1, productId: 1 }, { unique: true });
reviewSchema.index({ productId: 1, status: 1, createdAt: -1 });
const applicationSchema = new mongoose.Schema({
  userId:mongoose.Schema.Types.ObjectId, storeName:String, storeDescription:String,
  status:{type:String, enum:["Pending","Approved","Rejected"], default:"Pending"}, rejectionReason:String
}, { timestamps:true });
applicationSchema.index({userId:1},{unique:true});
applicationSchema.index({status:1,createdAt:-1});
const assetSchema = new mongoose.Schema({
  key: { type:String, required:true, unique:true }, uploaderId: { type:mongoose.Schema.Types.ObjectId, required:true },
  productId: mongoose.Schema.Types.ObjectId, size:Number, originalName:String, createdAt:{type:Date,default:Date.now}
});
const [User,Product,Order,Review,Application,Asset] = [
  mongoose.model("User", userSchema), mongoose.model("Product", productSchema), mongoose.model("Order", orderSchema),
  mongoose.model("Review", reviewSchema), mongoose.model("SellerApplication", applicationSchema), mongoose.model("DigitalAsset",assetSchema)
];

async function settlePaidOrder(orderId, checkoutSession) {
  if(checkoutSession.payment_status!=="paid")return null;
  const order=await Order.findOneAndUpdate(
    {_id:orderId,paymentStatus:{$ne:"Paid"}},
    {$set:{paymentStatus:"Paid",orderStatus:"Completed",transactionId:checkoutSession.payment_intent?.toString()||checkoutSession.id,validatedAt:new Date()}},
    {new:true}
  );
  if(order)await Promise.all(order.items.map(item=>Product.updateOne({_id:item.productId},{$inc:{totalSales:1}})));
  return order;
}

const uploadDirectory = path.resolve(process.env.PRIVATE_UPLOAD_DIR || path.join(__dirname, "..", "private-uploads"));
const allowedFileExtensions = new Set([".zip",".pdf",".fig",".sketch",".psd",".ai",".svg",".png",".jpg",".jpeg",".webp"]);
const upload = multer({
  storage:multer.diskStorage({
    destination:(_req,_file,callback)=>fs.mkdir(uploadDirectory,{recursive:true},error=>callback(error,uploadDirectory)),
    filename:(_req,file,callback)=>callback(null,`${crypto.randomUUID()}${path.extname(file.originalname).toLowerCase()}`)
  }),
  limits:{fileSize:50*1024*1024,files:1},
  fileFilter:(_req,file,callback)=>{
    if(!allowedFileExtensions.has(path.extname(file.originalname).toLowerCase())) return callback(new Error("Unsupported product file type"));
    callback(null,true);
  }
});

app.post("/api/payments/webhook",express.raw({type:"application/json"}),async(req,res)=>{
  if(!stripe||!process.env.STRIPE_WEBHOOK_SECRET) return res.status(503).send("Stripe webhook is not configured");
  let event;
  try {
    event=stripe.webhooks.constructEvent(req.body,req.headers["stripe-signature"],process.env.STRIPE_WEBHOOK_SECRET);
  } catch(error) {
    return res.status(400).send(`Invalid Stripe webhook: ${error.message}`);
  }
  try {
    if(event.type==="checkout.session.completed"||event.type==="checkout.session.async_payment_succeeded"){
      const checkoutSession=event.data.object;
      const orderId=checkoutSession.metadata?.orderId;
      if(orderId&&mongoose.isValidObjectId(orderId))await settlePaidOrder(orderId,checkoutSession);
    }else if(event.type==="checkout.session.expired"){
      const checkoutSession=event.data.object;
      const orderId=checkoutSession.metadata?.orderId;
      if(orderId&&mongoose.isValidObjectId(orderId)){
        await Order.updateOne({_id:orderId,paymentStatus:"Pending"},{$set:{paymentStatus:"Cancelled",orderStatus:"Cancelled"}});
      }
    }
    res.json({received:true});
  } catch(error) {
    console.error("Stripe webhook processing failed:",error);
    res.status(500).json({message:"Webhook processing failed"});
  }
});
app.use(express.json({ limit: "10mb" }));

const demoProducts = [
  { name:"Nova Dashboard Kit",category:"UI Kit",shortDescription:"A complete modern dashboard system.",description:"Responsive components and dashboard screens for ambitious SaaS products.",thumbnail:"https://images.unsplash.com/photo-1558655146-d09347e92766?auto=format&fit=crop&w=900&q=80",price:48,discountPrice:38,tags:["dashboard","figma","ui"],fileType:"Figma",fileSize:"240 MB",sellerName:"Studio North",status:"Approved",totalSales:1240,rating:4.9 },
  { name:"Luma Brand Templates",category:"Presentation",shortDescription:"Sharp presentation templates.",description:"A polished collection of editable brand and pitch deck templates.",thumbnail:"https://images.unsplash.com/photo-1542744094-3a31f272c490?auto=format&fit=crop&w=900&q=80",price:32,tags:["presentation","brand","slides"],fileType:"PPT",fileSize:"80 MB",sellerName:"Luma Studio",status:"Approved",totalSales:980,rating:4.8 },
  { name:"Mono Icon Library",category:"Graphics",shortDescription:"800 consistent monochrome icons.",description:"Pixel-perfect SVG icons for web and mobile interfaces.",thumbnail:"https://images.unsplash.com/photo-1552664730-d307ca884978?auto=format&fit=crop&w=900&q=80",price:24,tags:["icons","svg","graphics"],fileType:"SVG",fileSize:"45 MB",sellerName:"Mono Works",status:"Approved",totalSales:760,rating:4.7 },
  { name:"Aurora React Boilerplate",category:"Source Code",shortDescription:"Production-ready React starter.",description:"A clean Next.js and TypeScript foundation with auth-ready structure.",thumbnail:"https://images.unsplash.com/photo-1461749280684-dccba630e2f6?auto=format&fit=crop&w=900&q=80",price:69,tags:["react","nextjs","code"],fileType:"ZIP",fileSize:"320 MB",sellerName:"Vector Labs",status:"Approved",totalSales:620,rating:4.9 }
];

function verifyToken(req, res, next) {
  if (!auth) return res.status(503).json({ message: "Authentication service is unavailable" });
  const origin=req.headers.origin;
  if(origin&&["POST","PUT","PATCH","DELETE"].includes(req.method)&&!clientOrigins.includes(origin)){
    return res.status(403).json({message:"Request origin is not allowed"});
  }
  auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
    .then(async (session) => {
      if (!session) return res.status(401).json({ message: "Authentication required" });
      const user = await User.findById(session.user.id).select("role status");
      if (!user) return res.status(401).json({ message: "Account not found" });
      if (user.status === "blocked") return res.status(403).json({ message: "Account blocked" });
      req.auth = { sub: String(session.user.id), email: session.user.email, role: user.role };
      next();
    })
    .catch(next);
}
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.auth) return res.status(401).json({ message: "Authentication required" });
    if (!roles.includes(req.auth.role)) return res.status(403).json({ message: "Forbidden" });
    next();
  };
}

app.get("/api/health",(_,res)=>res.json({status:"ok"}));
app.get("/api/account", verifyToken, async (req, res) => {
  const user = await User.findById(req.auth.sub).select("-passwordHash");
  res.json(user);
});
app.patch("/api/account",verifyToken,async(req,res)=>{
  const updates={};
  for(const field of ["name","image","phone","bio"])if(req.body[field]!==undefined)updates[field]=String(req.body[field]).trim();
  if(updates.name!==undefined&&(!updates.name||updates.name.length>100))return res.status(400).json({message:"Name is required and must be under 100 characters"});
  if(updates.phone!==undefined&&updates.phone.length>30)return res.status(400).json({message:"Phone must be under 30 characters"});
  if(updates.bio!==undefined&&updates.bio.length>1000)return res.status(400).json({message:"Bio must be under 1000 characters"});
  if(updates.image&&!isValidHttpUrl(updates.image))return res.status(400).json({message:"Profile photo must be an HTTP or HTTPS URL"});
  const user=await User.findByIdAndUpdate(req.auth.sub,{$set:updates},{new:true,runValidators:true}).select("-passwordHash");
  res.json(user);
});

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

app.get("/api/products",async(req,res)=>{
  const {search,category,minPrice,maxPrice,rating,fileType,sort="recent",page=1,limit=12}=req.query;
  const filter={status:"Approved"};
  if(search) {
    const keyword=escapeRegex(String(search).slice(0,100));
    filter.$or=[{name:new RegExp(keyword,"i")},{description:new RegExp(keyword,"i")},{tags:new RegExp(keyword,"i")},{sellerName:new RegExp(keyword,"i")}];
  }
  if(category) filter.category=category;
  if(fileType) filter.fileType=fileType;
  if(minPrice!==undefined||maxPrice!==undefined) {
    const price={};
    if(minPrice!==undefined){price.$gte=Number(minPrice);if(!Number.isFinite(price.$gte)||price.$gte<0)return res.status(400).json({message:"Minimum price must be a non-negative number"})}
    if(maxPrice!==undefined){price.$lte=Number(maxPrice);if(!Number.isFinite(price.$lte)||price.$lte<0)return res.status(400).json({message:"Maximum price must be a non-negative number"})}
    if(price.$gte!==undefined&&price.$lte!==undefined&&price.$gte>price.$lte)return res.status(400).json({message:"Minimum price cannot exceed maximum price"});
    filter.price=price;
  }
  if(rating){const minimumRating=Number(rating);if(!Number.isFinite(minimumRating)||minimumRating<0||minimumRating>5)return res.status(400).json({message:"Rating must be between 0 and 5"});filter.rating={$gte:minimumRating}}
  let sortStage={createdAt:-1};
  if(sort==="priceAsc") sortStage={price:1}; else if(sort==="priceDesc") sortStage={price:-1}; else if(sort==="popular") sortStage={totalSales:-1};
  else if(sort!=="recent") return res.status(400).json({message:"Unsupported product sorting"});
  const currentPage=Math.max(1,Number.parseInt(page,10)||1);
  const pageSize=Math.min(48,Math.max(1,Number.parseInt(limit,10)||12));
  const [items,total] = await Promise.all([Product.find(filter).sort(sortStage).skip((currentPage-1)*pageSize).limit(pageSize).lean(),Product.countDocuments(filter)]);
  res.json({items,total,page:currentPage,totalPages:Math.ceil(total/pageSize),pageSize});
});
app.get("/api/homepage",async(_req,res)=>{
  const [featured,trending,recent,creators,reviews]=await Promise.all([
    Product.find({status:"Approved"}).sort({createdAt:-1}).limit(6).lean(),
    Product.find({status:"Approved"}).sort({totalSales:-1}).limit(6).lean(),
    Product.find({status:"Approved"}).sort({createdAt:-1}).limit(6).lean(),
    Product.aggregate([
      {$match:{status:"Approved",sellerId:{$ne:null}}},
      {$group:{_id:"$sellerId",productCount:{$sum:1}}},
      {$sort:{productCount:-1}},{$limit:4},
      {$lookup:{from:"users",localField:"_id",foreignField:"_id",as:"seller"}},
      {$unwind:"$seller"},
      {$match:{"seller.role":"Seller","seller.status":"active"}},
      {$project:{_id:"$seller._id",name:"$seller.name",image:"$seller.image",productCount:1}}
    ]),
    Review.find({status:"active"}).sort({createdAt:-1}).limit(4).lean()
  ]);
  res.json({featured,trending,recent,creators,reviews});
});
app.get("/api/products/:id",async(req,res)=>{
  if(!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({message:"Invalid product ID"});
  const product=await Product.findOne({_id:req.params.id,status:"Approved"});
  if(!product) return res.status(404).json({message:"Product not found"});
  const [seller,reviews]=await Promise.all([
    User.findById(product.sellerId).select("name image bio").lean(),
    Review.find({productId:product._id,status:{$ne:"removed"}}).sort({createdAt:-1}).lean()
  ]);
  res.json({...product,seller:seller||{name:product.sellerName},reviews});
});
app.get("/api/categories",async(_,res)=>{
  const categories=await Product.distinct("category",{status:"Approved"});
  res.json(categories);
});
app.get("/api/sellers/:id",async(req,res)=>{
  if(!mongoose.isValidObjectId(req.params.id))return res.status(400).json({message:"Invalid seller ID"});
  const seller=await User.findOne({_id:req.params.id,role:"Seller",status:"active"}).select("name image bio").lean();
  if(!seller)return res.status(404).json({message:"Seller not found"});
  const products=await Product.find({sellerId:seller._id,status:"Approved"}).sort({createdAt:-1}).lean();
  res.json({seller,products,productCount:products.length});
});
app.post("/api/seller/assets",verifyToken,requireRole("Seller"),(req,res,next)=>{
  upload.single("file")(req,res,async(error)=>{
    if(error)return res.status(error.code==="LIMIT_FILE_SIZE"?413:400).json({message:error.message});
    if(!req.file)return res.status(400).json({message:"Select a product file to upload"});
    try{
      const asset=await Asset.create({
        key:req.file.filename,uploaderId:req.auth.sub,size:req.file.size,
        originalName:path.basename(req.file.originalname).slice(0,255)
      });
      res.status(201).json({assetId:String(asset._id),fileName:asset.originalName,size:asset.size});
    }catch(saveError){
      await fs.promises.unlink(req.file.path).catch(()=>{});
      next(saveError);
    }
  });
});
app.post("/api/products",verifyToken,requireRole("Seller"),async(req,res)=>{
  const {name,category,shortDescription,description,thumbnail,previewImages=[],price,discountPrice,tags=[],fileType,fileSize,assetId}=req.body;
  if(!name||!category||!shortDescription||!description||!thumbnail||!fileType||!fileSize||!assetId){
    return res.status(400).json({message:"Complete all required product fields and upload its private file"});
  }
  const mediaError=validateProductMedia(thumbnail,previewImages);
  if(mediaError)return res.status(400).json({message:mediaError});
  const regularPrice=Number(price),salePrice=discountPrice===""||discountPrice==null?undefined:Number(discountPrice);
  if(!Number.isFinite(regularPrice)||regularPrice<=0||salePrice!==undefined&&(!Number.isFinite(salePrice)||salePrice<0||salePrice>=regularPrice)){
    return res.status(400).json({message:"Enter a valid price and a discount below the regular price"});
  }
  if(!mongoose.isValidObjectId(assetId))return res.status(400).json({message:"Invalid uploaded file"});
  const activeCategories=await Product.distinct("category",{status:{$ne:"Archived"}});
  if(!activeCategories.includes(category))return res.status(400).json({message:"Choose an active marketplace category"});
  const seller=await User.findById(req.auth.sub).select("name");
  const claim=await Asset.updateOne({_id:assetId,uploaderId:req.auth.sub,productId:{$exists:false}},{$set:{productId:null}});
  if(!claim.modifiedCount)return res.status(400).json({message:"Uploaded file is invalid or already used"});
  try{
    const product=await Product.create({
      name:String(name).trim().slice(0,120),category,shortDescription:String(shortDescription).trim().slice(0,300),
      description:String(description).trim().slice(0,10000),thumbnail,previewImages:Array.isArray(previewImages)?previewImages.slice(0,8):[],
      price:regularPrice,discountPrice:salePrice,tags:Array.isArray(tags)?tags.map(String).slice(0,20):[],
      fileType:String(fileType).slice(0,30),fileSize:String(fileSize).slice(0,50),storageKey:(await Asset.findById(assetId).select("key")).key,
      sellerId:req.auth.sub,sellerName:seller.name,status:"Pending"
    });
    await Asset.updateOne({_id:assetId,uploaderId:req.auth.sub},{$set:{productId:product._id}});
    res.status(201).json(product);
  }catch(error){
    await Asset.updateOne({_id:assetId,uploaderId:req.auth.sub,productId:null},{$unset:{productId:1}});
    throw error;
  }
});
app.get("/api/seller/products",verifyToken,requireRole("Seller"),async(req,res)=>{
  const products=await Product.find({sellerId:req.auth.sub}).sort({createdAt:-1}).lean();
  res.json(products);
});
app.patch("/api/seller/products/:id",verifyToken,requireRole("Seller"),async(req,res)=>{
  const product=await Product.findOne({_id:req.params.id,sellerId:req.auth.sub});
  if(!product)return res.status(404).json({message:"Product not found"});
  const editable=["name","category","shortDescription","description","thumbnail","previewImages","price","discountPrice","tags","fileType","fileSize"];
  const mediaError=validateProductMedia(req.body.thumbnail??product.thumbnail,req.body.previewImages??product.previewImages);
  if(mediaError)return res.status(400).json({message:mediaError});
  for(const field of editable)if(req.body[field]!==undefined)product[field]=req.body[field];
  if(product.discountPrice!==undefined&&product.discountPrice!==null&&product.discountPrice>=product.price)return res.status(400).json({message:"Discount price must be lower than regular price"});
  product.status="Pending";
  product.rejectionReason=undefined;
  await product.save();
  res.json(product);
});
app.delete("/api/seller/products/:id",verifyToken,requireRole("Seller"),async(req,res)=>{
  const product=await Product.findOneAndUpdate({_id:req.params.id,sellerId:req.auth.sub},{$set:{status:"Archived"}},{new:true});
  if(!product)return res.status(404).json({message:"Product not found"});
  res.json({message:"Product archived"});
});
app.get("/api/products/:id/download",verifyToken,requireRole("Buyer"),async(req,res)=>{
  if(!mongoose.isValidObjectId(req.params.id))return res.status(400).json({message:"Invalid product ID"});
  const product=await Product.findOne({_id:req.params.id,status:"Approved"}).select("storageKey name");
  if(!product)return res.status(404).json({message:"Product not found"});
  const paidOrder=await Order.exists({buyerId:req.auth.sub,paymentStatus:"Paid","items.productId":product._id});
  if(!paidOrder)return res.status(403).json({message:"A completed purchase is required to download this product"});
  const asset=await Asset.findOne({key:product.storageKey,productId:product._id});
  if(!asset)return res.status(404).json({message:"Product file is unavailable"});
  res.download(path.join(uploadDirectory,asset.key),path.basename(asset.originalName));
});
app.post("/api/products/:id/reviews",verifyToken,requireRole("Buyer"),async(req,res)=>{
  if(!mongoose.isValidObjectId(req.params.id))return res.status(400).json({message:"Invalid product ID"});
  const product=await Product.findOne({_id:req.params.id,status:"Approved"}).select("name sellerId");
  if(!product)return res.status(404).json({message:"Product not found"});
  if(String(product.sellerId)===req.auth.sub)return res.status(403).json({message:"Sellers cannot review their own products"});
  const purchased=await Order.exists({buyerId:req.auth.sub,paymentStatus:"Paid","items.productId":product._id});
  if(!purchased)return res.status(403).json({message:"Only verified purchasers can review this product"});
  const rating=Number(req.body.rating),comment=String(req.body.comment||"").trim();
  if(!Number.isInteger(rating)||rating<1||rating>5||!comment||comment.length>2000)return res.status(400).json({message:"Provide a 1-5 rating and a comment under 2000 characters"});
  const user=await User.findById(req.auth.sub).select("name");
  try{
    const review=await Review.create({buyerId:req.auth.sub,buyerName:user.name,productId:product._id,productName:product.name,rating,comment});
    const [aggregate]=await Review.aggregate([{$match:{productId:product._id,status:"active"}},{$group:{_id:null,rating:{$avg:"$rating"}}}]);
    await Product.updateOne({_id:product._id},{$set:{rating:aggregate?.rating||0}});
    res.status(201).json(review);
  }catch(error){if(error.code===11000)return res.status(409).json({message:"You have already reviewed this product"});throw error}
});
app.get("/api/buyer/reviews",verifyToken,requireRole("Buyer"),async(req,res)=>res.json(await Review.find({buyerId:req.auth.sub,status:"active"}).sort({createdAt:-1}).lean()));
app.patch("/api/reviews/:id",verifyToken,requireRole("Buyer"),async(req,res)=>{
  const review=await Review.findOne({_id:req.params.id,buyerId:req.auth.sub,status:"active"});
  if(!review)return res.status(404).json({message:"Review not found"});
  if(req.body.rating!==undefined){const rating=Number(req.body.rating);if(!Number.isInteger(rating)||rating<1||rating>5)return res.status(400).json({message:"Rating must be between 1 and 5"});review.rating=rating}
  if(req.body.comment!==undefined){const comment=String(req.body.comment).trim();if(!comment||comment.length>2000)return res.status(400).json({message:"Comment is required and must be under 2000 characters"});review.comment=comment}
  await review.save();
  const [aggregate]=await Review.aggregate([{$match:{productId:review.productId,status:"active"}},{$group:{_id:null,rating:{$avg:"$rating"}}}]);
  await Product.updateOne({_id:review.productId},{$set:{rating:aggregate?.rating||0}});
  res.json(review);
});
app.delete("/api/reviews/:id",verifyToken,requireRole("Buyer"),async(req,res)=>{
  const review=await Review.findOneAndDelete({_id:req.params.id,buyerId:req.auth.sub,status:"active"});
  if(!review)return res.status(404).json({message:"Review not found"});
  const [aggregate]=await Review.aggregate([{$match:{productId:review.productId,status:"active"}},{$group:{_id:null,rating:{$avg:"$rating"}}}]);
  await Product.updateOne({_id:review.productId},{$set:{rating:aggregate?.rating||0}});
  res.json({message:"Review deleted"});
});
app.post("/api/payments/checkout",verifyToken,requireRole("Buyer"),async(req,res)=>{
  if(!stripe)return res.status(503).json({message:"Online payments are not configured yet"});
  const ids=Array.isArray(req.body.productIds)?[...new Set(req.body.productIds.map(String))]:[];
  if(!ids.length||ids.length>20||ids.some(id=>!mongoose.isValidObjectId(id)))return res.status(400).json({message:"Choose between 1 and 20 valid products"});
  const products=await Product.find({_id:{$in:ids},status:"Approved"}).lean();
  if(products.length!==ids.length)return res.status(400).json({message:"One or more products are no longer available"});
  if(products.some(product=>String(product.sellerId)===req.auth.sub))return res.status(400).json({message:"Sellers cannot purchase their own products"});
  const user=await User.findById(req.auth.sub).select("email");
  const items=products.map(product=>({productId:product._id,name:product.name,sellerId:product.sellerId,price:product.discountPrice??product.price}));
  const amount=items.reduce((total,item)=>total+item.price,0);
  const order=await Order.create({buyerId:req.auth.sub,buyerEmail:user.email,items,amount,gateway:"Stripe",paymentStatus:"Pending",orderStatus:"Processing"});
  try{
    const frontend=(process.env.CLIENT_URL||"http://localhost:3000").split(",")[0].replace(/\/$/,"");
    const checkout=await stripe.checkout.sessions.create({
      mode:"payment",
      customer_email:user.email,
      client_reference_id:String(order._id),
      metadata:{orderId:String(order._id),buyerId:req.auth.sub},
      line_items:products.map(product=>({
        quantity:1,
        price_data:{currency:process.env.STRIPE_CURRENCY||"usd",unit_amount:Math.round((product.discountPrice??product.price)*100),product_data:{name:product.name}}
      })),
      success_url:`${frontend}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:`${frontend}/payment/cancelled?order_id=${order._id}`
    });
    order.checkoutSessionId=checkout.id;
    await order.save();
    res.status(201).json({orderId:String(order._id),checkoutUrl:checkout.url});
  }catch(error){
    order.paymentStatus="Failed";
    order.orderStatus="Cancelled";
    await order.save();
    throw error;
  }
});
app.get("/api/payments/session/:sessionId",verifyToken,requireRole("Buyer"),async(req,res)=>{
  if(!stripe)return res.status(503).json({message:"Online payments are not configured yet"});
  const order=await Order.findOne({buyerId:req.auth.sub,checkoutSessionId:req.params.sessionId});
  if(!order)return res.status(404).json({message:"Payment session not found"});
  if(order.paymentStatus!=="Paid"){
    const checkoutSession=await stripe.checkout.sessions.retrieve(req.params.sessionId);
    if(checkoutSession.metadata?.orderId!==String(order._id))return res.status(403).json({message:"Payment session does not match the order"});
    await settlePaidOrder(order._id,checkoutSession);
  }
  const current=await Order.findById(order._id).select("paymentStatus orderStatus amount items validatedAt");
  res.json(current);
});
app.post("/api/payments/orders/:id/cancel",verifyToken,requireRole("Buyer"),async(req,res)=>{
  const order=await Order.findOneAndUpdate({_id:req.params.id,buyerId:req.auth.sub,paymentStatus:"Pending"},{$set:{paymentStatus:"Cancelled",orderStatus:"Cancelled"}},{new:true});
  if(!order)return res.status(404).json({message:"Pending order not found"});
  res.json({message:"Pending order cancelled"});
});
app.get("/api/buyer/orders",verifyToken,requireRole("Buyer"),async(req,res)=>{
  const orders=await Order.find({buyerId:req.auth.sub}).sort({createdAt:-1}).lean();
  res.json(orders);
});
app.get("/api/buyer/orders/:id",verifyToken,requireRole("Buyer"),async(req,res)=>{
  const order=await Order.findOne({_id:req.params.id,buyerId:req.auth.sub}).lean();
  if(!order)return res.status(404).json({message:"Order not found"});
  res.json(order);
});
app.get("/api/seller/sales",verifyToken,requireRole("Seller"),async(req,res)=>{
  const orders=await Order.find({paymentStatus:"Paid","items.sellerId":req.auth.sub}).sort({createdAt:-1}).lean();
  res.json(orders.flatMap(order=>order.items.filter(item=>String(item.sellerId)===req.auth.sub).map(item=>({
    orderId:String(order._id),product:item.name,purchaseDate:order.createdAt,grossSale:item.price,
    commission:item.price*.1,netEarnings:item.price*.9,transactionId:order.transactionId
  }))));
});
app.get("/api/seller/earnings",verifyToken,requireRole("Seller"),async(req,res)=>{
  const orders=await Order.find({paymentStatus:"Paid","items.sellerId":req.auth.sub}).sort({createdAt:-1}).lean();
  const sales=orders.flatMap(order=>order.items.filter(item=>String(item.sellerId)===req.auth.sub).map(item=>({orderId:String(order._id),product:item.name,date:order.createdAt,gross:item.price,commission:item.price*.1,net:item.price*.9})));
  res.json({gross:sales.reduce((n,item)=>n+item.gross,0),commission:sales.reduce((n,item)=>n+item.commission,0),net:sales.reduce((n,item)=>n+item.net,0),history:sales});
});
app.get("/api/seller/reviews",verifyToken,requireRole("Seller"),async(req,res)=>{
  const products=await Product.find({sellerId:req.auth.sub}).select("_id name").lean();
  const filter={productId:{$in:products.map(product=>product._id)},status:"active"};
  if(req.query.productId&&mongoose.isValidObjectId(req.query.productId))filter.productId=req.query.productId;
  if(req.query.rating){const rating=Number(req.query.rating);if(rating<1||rating>5)return res.status(400).json({message:"Rating filter must be between 1 and 5"});filter.rating=rating}
  res.json(await Review.find(filter).sort({createdAt:-1}).lean());
});
app.get("/api/admin/products",verifyToken,requireRole("Admin"),async(req,res)=>{
  const filter={};
  if(["Pending","Approved","Rejected","Archived"].includes(req.query.status))filter.status=req.query.status;
  const products=await Product.find(filter).sort({createdAt:-1}).limit(200).lean();
  res.json(products);
});
app.patch("/api/admin/products/:id",verifyToken,requireRole("Admin"),async(req,res)=>{
  const {status,rejectionReason}=req.body;
  if(!["Approved","Rejected","Archived"].includes(status))return res.status(400).json({message:"Choose Approved, Rejected or Archived"});
  if(status==="Rejected"&&!String(rejectionReason||"").trim())return res.status(400).json({message:"A rejection reason is required"});
  const product=await Product.findByIdAndUpdate(req.params.id,{$set:{status,rejectionReason:status==="Rejected"?String(rejectionReason).trim():undefined}},{new:true,runValidators:true});
  if(!product)return res.status(404).json({message:"Product not found"});
  res.json(product);
});
app.delete("/api/admin/products/:id",verifyToken,requireRole("Admin"),async(req,res)=>{
  const product=await Product.findByIdAndDelete(req.params.id);
  if(!product)return res.status(404).json({message:"Product not found"});
  if(product.storageKey){
    const asset=await Asset.findOneAndDelete({key:product.storageKey});
    if(asset)await fs.promises.unlink(path.join(uploadDirectory,asset.key)).catch(error=>console.error("Unable to remove private asset:",error));
  }
  res.json({message:"Product deleted"});
});
app.get("/api/admin/orders",verifyToken,requireRole("Admin"),async(req,res)=>{
  const filter={};
  if(req.query.status&&["Paid","Pending","Failed","Cancelled"].includes(req.query.status))filter.paymentStatus=req.query.status;
  if(req.query.search){
    const term=String(req.query.search).trim().slice(0,100);
    const parts=[];
    if(mongoose.isValidObjectId(term))parts.push({_id:new mongoose.Types.ObjectId(term)});
    parts.push({buyerEmail:new RegExp(escapeRegex(term),"i")});
    filter.$or=parts;
  }
  const orders=await Order.find(filter).sort({createdAt:-1}).limit(200).select("-__v").lean();
  res.json(orders);
});
app.get("/api/admin/payments",verifyToken,requireRole("Admin"),async(req,res)=>{
  const filter={};
  if(req.query.status&&["Paid","Pending","Failed","Cancelled"].includes(req.query.status))filter.paymentStatus=req.query.status;
  if(req.query.search)filter.transactionId=new RegExp(escapeRegex(String(req.query.search).slice(0,100)),"i");
  const payments=await Order.find(filter).sort({createdAt:-1}).limit(200)
    .select("transactionId _id buyerEmail gateway amount paymentStatus validatedAt createdAt").lean();
  res.json(payments);
});
app.get("/api/admin/reviews",verifyToken,requireRole("Admin"),async(req,res)=>res.json(await Review.find().sort({createdAt:-1}).limit(200).lean()));
app.patch("/api/admin/reviews/:id/remove",verifyToken,requireRole("Admin"),async(req,res)=>{
  const reason=String(req.body.reason||"").trim();
  if(!reason||reason.length>1000)return res.status(400).json({message:"A moderation reason (max 1000 characters) is required"});
  const review=await Review.findByIdAndUpdate(req.params.id,{$set:{status:"removed",moderationReason:reason}},{new:true});
  if(!review)return res.status(404).json({message:"Review not found"});
  const [aggregate]=await Review.aggregate([{$match:{productId:review.productId,status:"active"}},{$group:{_id:null,rating:{$avg:"$rating"}}}]);
  await Product.updateOne({_id:review.productId},{$set:{rating:aggregate?.rating||0}});
  res.json({message:"Review removed",review});
});
app.post("/api/recommendations",async(req,res)=>{
  const query=typeof req.body.query==="string"?req.body.query.trim().slice(0,500):"";
  if(!query)return res.status(400).json({message:"Enter what kind of digital product you are looking for"});
  if(!process.env.AI_API_KEY)return res.status(503).json({message:"AI recommendations are not configured yet"});
  const products=await Product.find({status:"Approved"}).select("name category shortDescription tags price rating totalSales").limit(100).lean();
  try{
    const response=await fetch("https://api.openai.com/v1/chat/completions",{
      method:"POST",
      headers:{Authorization:`Bearer ${process.env.AI_API_KEY}`,"Content-Type":"application/json"},
      body:JSON.stringify({
        model:process.env.AI_MODEL||"gpt-4o-mini",
        temperature:0.2,
        response_format:{type:"json_object"},
        messages:[
          {role:"system",content:"Recommend relevant products using only the supplied catalog. Return JSON with an ids array, in relevance order, containing only supplied product IDs."},
          {role:"user",content:JSON.stringify({query,catalog:products.map(product=>({id:String(product._id),name:product.name,category:product.category,description:product.shortDescription,tags:product.tags,price:product.discountPrice||product.price,rating:product.rating}))})}
        ]
      })
    });
    if(!response.ok){
      console.error("AI provider returned status",response.status);
      return res.status(502).json({message:"Recommendations are temporarily unavailable"});
    }
    const result=await response.json();
    const content=JSON.parse(result.choices?.[0]?.message?.content||"{}");
    const ids=Array.isArray(content.ids)?content.ids.filter(id=>products.some(product=>String(product._id)===id)).slice(0,6):[];
    const byId=new Map(products.map(product=>[String(product._id),product]));
    return res.json({items:ids.map(id=>byId.get(id)),message:ids.length?"Recommendations based on your request.":"No relevant products found."});
  }catch(error){
    console.error("AI recommendation request failed:",error);
    return res.status(502).json({message:"Recommendations are temporarily unavailable"});
  }
});
app.post("/api/applications",verifyToken,requireRole("Buyer"),async(req,res)=>{
  const validated=validateSellerApplication(req.body);
  if(validated.error)return res.status(400).json({message:validated.error});
  const existing=await Application.findOne({userId:req.auth.sub});
  if(existing) return res.status(409).json(existing);
  const application=await Application.create({userId:req.auth.sub,...validated.data});
  res.status(201).json(application);
});
app.get("/api/applications/me",verifyToken,requireRole("Buyer","Seller"),async(req,res)=>res.json(await Application.findOne({userId:req.auth.sub})||null));

app.get("/api/dashboard/buyer",verifyToken,requireRole("Buyer","Admin"),async(req,res)=>{
  const buyerId=req.auth.sub;
  const [orders,reviews]=await Promise.all([
    Order.aggregate([{$match:{buyerId:new mongoose.Types.ObjectId(buyerId)}},{$facet:{
      stats:[{$group:{_id:null,purchases:{$sum:1},amountSpent:{$sum:{$cond:[{$eq:["$paymentStatus","Paid"]},"$amount",0]}},downloads:{$sum:{$size:{$ifNull:["$items",[]]}}}}}],
      recent:[{$sort:{createdAt:-1}},{$limit:5}]
    }}]),
    Review.countDocuments({buyerId})
  ]);
  const stats=orders[0]?.stats[0]||{purchases:0,amountSpent:0,downloads:0};
  res.json({...stats,reviews,recentPurchases:orders[0]?.recent||[]});
});
app.get("/api/dashboard/seller",verifyToken,requireRole("Seller","Admin"),async(req,res)=>{
  const sellerId=new mongoose.Types.ObjectId(req.auth.sub);
  const [productStats,orderStats,bestSelling,monthly]=await Promise.all([
    Product.aggregate([{$match:{sellerId}},{$group:{
      _id:null,totalProducts:{$sum:1},approved:{$sum:{$cond:[{$eq:["$status","Approved"]},1,0]}},
      pending:{$sum:{$cond:[{$eq:["$status","Pending"]},1,0]}},rejected:{$sum:{$cond:[{$eq:["$status","Rejected"]},1,0]}},
      averageRating:{$avg:"$rating"}
    }}]),
    Order.aggregate([{$match:{paymentStatus:"Paid","items.sellerId":sellerId}},{$unwind:"$items"},{$match:{"items.sellerId":sellerId}},{$group:{_id:null,gross:{$sum:"$items.price"}}}]),
    Product.find({sellerId,status:"Approved"}).sort({totalSales:-1}).limit(5).lean(),
    Order.aggregate([{$match:{paymentStatus:"Paid","items.sellerId":sellerId}},{$unwind:"$items"},{$match:{"items.sellerId":sellerId}},{$group:{_id:{$dateToString:{format:"%Y-%m",date:"$createdAt"}},sales:{$sum:1},gross:{$sum:"$items.price"}}},{$sort:{_id:1}},{$limit:12}])
  ]);
  const gross=orderStats[0]?.gross||0;
  res.json({...productStats[0],gross,commission:gross*.1,earnings:gross*.9,bestSelling,monthlySales:monthly});
});
app.get("/api/dashboard/admin",verifyToken,requireRole("Admin"),async(req,res)=>{
  const [users,products,orders,registrations,categoryDistribution]=await Promise.all([
    User.aggregate([{$group:{_id:null,totalUsers:{$sum:1},totalSellers:{$sum:{$cond:[{$eq:["$role","Seller"]},1,0]}},totalBuyers:{$sum:{$cond:[{$eq:["$role","Buyer"]},1,0]}}}}]),
    Product.aggregate([{$group:{_id:null,totalProducts:{$sum:1},pendingApprovals:{$sum:{$cond:[{$eq:["$status","Pending"]},1,0]}}}}]),
    Order.aggregate([{$facet:{
      stats:[{$group:{_id:null,totalOrders:{$sum:1},grossRevenue:{$sum:{$cond:[{$eq:["$paymentStatus","Paid"]},"$amount",0]}}}}],
      monthly:[{$match:{paymentStatus:"Paid"}},{$group:{_id:{$dateToString:{format:"%Y-%m",date:"$createdAt"}},sales:{$sum:1},revenue:{$sum:"$amount"}}},{$sort:{_id:1}},{$limit:12}]
    }}]),
    User.aggregate([{$group:{_id:{$dateToString:{format:"%Y-%m",date:"$createdAt"}},users:{$sum:1}}},{$sort:{_id:1}},{$limit:12}]),
    Product.aggregate([{$group:{_id:"$category",count:{$sum:1}}},{$sort:{count:-1}}])
  ]);
  res.json({...users[0],...products[0],...orders[0]?.stats[0],monthlySales:orders[0]?.monthly||[],registrations,categoryDistribution});
});
app.get("/api/admin/users",verifyToken,requireRole("Admin"),async(_,res)=>res.json(await User.find().select("-passwordHash")));
app.get("/api/admin/applications",verifyToken,requireRole("Admin"),async(_,res)=>res.json(await Application.find().sort({createdAt:-1}).lean()));
app.patch("/api/admin/applications/:id",verifyToken,requireRole("Admin"),async(req,res)=>{
  const { status, rejectionReason } = req.body;
  if (!["Approved", "Rejected"].includes(status)) return res.status(400).json({ message: "Status must be Approved or Rejected" });
  if (status === "Rejected" && !String(rejectionReason || "").trim()) {
    return res.status(400).json({ message: "A rejection reason is required" });
  }
  const application = await Application.findById(req.params.id);
  if (!application) return res.status(404).json({ message: "Application not found" });
  if (application.status !== "Pending") return res.status(409).json({ message: "Application has already been reviewed" });
  const user = await User.findById(application.userId);
  if (!user || user.status === "blocked") return res.status(409).json({ message: "Applicant account is unavailable" });
  if (status === "Approved" && user.role !== "Buyer") return res.status(409).json({ message: "Only a Buyer can be approved as a Seller" });
  application.status = status;
  application.rejectionReason = status === "Rejected" ? String(rejectionReason).trim() : undefined;
  await application.save();
  if (status === "Approved") {
    const promotion=await User.updateOne({ _id: user._id, role: "Buyer", status: "active" }, { $set: { role: "Seller" } });
    if(!promotion.modifiedCount)return res.status(409).json({message:"Applicant role changed before approval"});
  }
  res.json(application);
});
app.patch("/api/admin/users/:id",verifyToken,requireRole("Admin"),async(req,res)=>{
  const target = await User.findById(req.params.id).select("role status");
  if (!target) return res.status(404).json({ message: "User not found" });
  const role = req.body.role;
  const status = req.body.status;
  if (role !== undefined && !["Admin", "Seller", "Buyer"].includes(role)) {
    return res.status(400).json({ message: "Role must be Admin, Seller or Buyer" });
  }
  if (status !== undefined && !["active", "blocked"].includes(status)) {
    return res.status(400).json({ message: "Status must be active or blocked" });
  }
  const removesActiveAdmin = target.role === "Admin" && target.status === "active" &&
    (role !== undefined && role !== "Admin" || status === "blocked");
  if (removesActiveAdmin) {
    const activeAdmins = await User.countDocuments({ role: "Admin", status: "active" });
    if (activeAdmins <= 1) return res.status(409).json({ message: "The only active admin cannot be demoted or blocked" });
  }
  const updated = await User.findByIdAndUpdate(req.params.id, { ...(role && { role }), ...(status && { status }) }, { new: true, runValidators: true }).select("-passwordHash");
  res.json(updated);
});

app.post("/api/seed",async(_,res)=>{
  if(await Product.countDocuments()===0) await Product.insertMany(demoProducts);
  res.json({message:"Demo data seeded"});
});

app.use((req,res)=>res.status(404).json({message:"API route not found"}));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error("Request failed:", error);
  res.status(error.status || 500).json({ message: "Request failed" });
});

async function start(){
  const uri=process.env.MONGODB_URI;
  if(!uri) throw new Error("MONGODB_URI is required");
  if(!process.env.BETTER_AUTH_SECRET || process.env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
  }
  await mongoose.connect(uri);
  auth = createAuth(mongoose.connection.db);
  const port=process.env.PORT||5000;
  app.listen(port,()=>console.log(`PixelMart API listening on port ${port}`));
}
start().catch(err=>{console.error(err);process.exit(1)});
