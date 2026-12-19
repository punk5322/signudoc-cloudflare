import assert from "node:assert/strict";
import test from "node:test";

import { suggestFieldLabels } from "./field-label-suggestions.ts";

// CFO-20 piece 14: type-ahead for the labels of medical and legal forms.
test("typing Pat suggests Patient name first", () => {
  assert.equal(suggestFieldLabels("Pat")[0], "Patient name");
  assert.equal(suggestFieldLabels("pat")[0], "Patient name");
});

test("labels that only contain the text come after those that start with it", () => {
  const result = suggestFieldLabels("number");

  assert.ok(result.includes("Claim number"));
  // "Medical record number" comes earlier in the list but only contains "re".
  assert.equal(suggestFieldLabels("re")[0], "Relationship to patient");
  assert.equal(suggestFieldLabels("Phone")[0], "Phone number");
});

test("a label that is already complete and unknown text offer nothing", () => {
  assert.deepEqual(suggestFieldLabels("Date of birth"), []);
  assert.deepEqual(suggestFieldLabels("zzz"), []);
});

test("an empty box offers a short starter list", () => {
  assert.equal(suggestFieldLabels("").length, 8);
});
