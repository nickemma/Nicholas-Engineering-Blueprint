import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { passwordProblem } from "../src/lib/password.ts";

test("a password with all four kinds passes, and a missing kind is named", () => {
  assert.equal(passwordProblem("Blueprint2026@"), undefined);
  assert.equal(passwordProblem("Aa1~aaaa"), undefined);
  assert.equal(passwordProblem("blueprint2026"), "Your password still needs a capital letter and a symbol such as @ or !.");
  assert.equal(passwordProblem("Blueprint2026"), "Your password still needs a symbol such as @ or !.");
  assert.equal(passwordProblem("BLUEPRINT@"), "Your password still needs a small letter and a number.");
  assert.equal(passwordProblem("Aa1@"), "Use at least 8 characters.");
});

test("letters and signs that the accounts service doesn't count aren't counted here", () => {
  assert.match(passwordProblem("Blueprint 2026€")!, /a symbol/);
  assert.match(passwordProblem("éÉ20262026@")!, /a small letter and a capital letter/);
});

test("the form and the accounts service ask for the same", () => {
  const config = readFileSync(new URL("../supabase/config.jsonc", import.meta.url), "utf8");
  assert.match(config, /"password_requirements": "lower_upper_letters_digits_symbols"/);
  assert.match(config, /"minimum_password_length": 8,/);
});
