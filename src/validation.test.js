const test = require("node:test");
const assert = require("node:assert/strict");
const { isValidHttpUrl, isValidObjectId, validateProductMedia, validateSellerApplication } = require("./validation");

test("image URLs must use HTTP or HTTPS", () => {
  assert.equal(isValidHttpUrl("https://images.example.com/product.png"), true);
  assert.equal(isValidHttpUrl("http://images.example.com/product.png"), true);
  assert.equal(isValidHttpUrl("javascript:alert(1)"), false);
  assert.equal(isValidHttpUrl("not a URL"), false);
  assert.equal(isValidHttpUrl(null), false);
  assert.equal(isValidHttpUrl(`https://${"a".repeat(2040)}.com`), false);
});

test("MongoDB document IDs must be 24 hexadecimal characters", () => {
  assert.equal(isValidObjectId("507f1f77bcf86cd799439011"), true);
  assert.equal(isValidObjectId("not-an-id"), false);
  assert.equal(isValidObjectId("507f1f77bcf86cd79943901"), false);
  assert.equal(isValidObjectId(null), false);
});

test("product media requires a valid thumbnail and at most eight valid previews", () => {
  assert.equal(validateProductMedia("https://images.example.com/main.png", []), null);
  assert.match(validateProductMedia("", []), /Thumbnail/);
  assert.match(validateProductMedia("https://images.example.com/main.png", ["data:image/png;base64,abc"]), /Preview images/);
  assert.match(validateProductMedia("https://images.example.com/main.png", Array(9).fill("https://images.example.com/preview.png")), /at most 8/);
});

test("seller applications validate and normalize store details", () => {
  assert.deepEqual(validateSellerApplication({ storeName: "  Pixel Studio ", storeDescription: "  Digital assets  " }), {
    data: { storeName: "Pixel Studio", storeDescription: "Digital assets" }
  });
  assert.match(validateSellerApplication({ storeName: "", storeDescription: "Description" }).error, /Store name/);
  assert.match(validateSellerApplication({ storeName: "Studio", storeDescription: " " }).error, /Store description/);
  assert.match(validateSellerApplication({ storeName: "x".repeat(101), storeDescription: "Description" }).error, /Store name/);
});
