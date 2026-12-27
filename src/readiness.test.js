const test = require("node:test");
const assert = require("node:assert/strict");
const { isDatabaseReady } = require("./readiness");

test("database readiness only passes for an active MongoDB connection", () => {
  assert.equal(isDatabaseReady(1), true);
  assert.equal(isDatabaseReady(0), false);
  assert.equal(isDatabaseReady(2), false);
  assert.equal(isDatabaseReady(3), false);
});
