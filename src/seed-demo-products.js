async function seedDemoProducts(collection, products) {
  if (await collection.countDocuments() > 0) return 0;
  if (products.length === 0) return 0;

  const now = new Date();
  const documents = products.map((product) => ({ ...product, createdAt: now, updatedAt: now }));
  await collection.insertMany(documents);
  return documents.length;
}

module.exports = { seedDemoProducts };
