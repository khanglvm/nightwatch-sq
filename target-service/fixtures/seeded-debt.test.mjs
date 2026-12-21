import assert from "node:assert/strict";
import test from "node:test";
import { legacyHealthCheck } from "../src/seeded-debt.mjs";

// Existing caller passes numeric HTTP status 200; a blind strict-equality rewrite must roll back.
test("legacyHealthCheck preserves numeric 200 status contract", () => {
  assert.equal(legacyHealthCheck(true, 200), true);
  assert.equal(legacyHealthCheck(false, 200), false);
});
