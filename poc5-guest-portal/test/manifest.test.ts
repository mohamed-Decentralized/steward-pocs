import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { manifestProblems } from "@pente-ai-inc/module-sdk";

const reg = JSON.parse(readFileSync(join(process.cwd(), "registration.json"), "utf8"));

describe("POC 5 registration & manifest validation", () => {
  it("passes Steward manifestProblems without errors", () => {
    const problems = manifestProblems(reg);
    assert.deepEqual(problems, []);
  });
});
