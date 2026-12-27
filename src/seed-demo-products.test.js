const test = require("node:test");
const assert = require("node:assert/strict");
const { seedDemoProducts } = require("./seed-demo-products");

test("demo products are inserted once with timestamps", async () => {
  const stored = [];
  const collection = {
    countDocuments: async () => stored.length,
    insertMany: async (documents) => stored.push(...documents)
  };
  const products = [{ name: "Demo item" }];

  assert.equal(await seedDemoProducts(collection, products), 1);
  assert.equal(stored.length, 1);
  assert.ok(stored[0].createdAt instanceof Date);
  assert.equal(stored[0].updatedAt, stored[0].createdAt);
  assert.equal(await seedDemoProducts(collection, products), 0);
  assert.equal(stored.length, 1);
});
