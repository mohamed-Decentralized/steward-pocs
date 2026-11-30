import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { manifestProblems, rc2RegistrationProblem } from "@pente-ai-inc/module-sdk";

const regPath = join(import.meta.dirname, "..", "registration.json");
const reg = JSON.parse(readFileSync(regPath, "utf8")) as Record<string, unknown>;

describe("POC 3 registration & manifest validation", () => {
  it("passes Steward manifestProblems without errors", () => {
    assert.deepEqual(manifestProblems(reg), []);
  });

  it("passes RC2 registration checks without errors", () => {
    assert.equal(rc2RegistrationProblem(reg), null);
  });
});
