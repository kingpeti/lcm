import { describe, expect, it } from "vitest";
import { compileCaptureRules, noCompactRule } from "../src/capture-exclusion.js";

const subagent = (subagentType: string | null, subagentDesc: string | null = null) => ({ subagentType, subagentDesc });

describe("noCompactRule", () => {
  it("lets * stop at a colon and ** span it", () => {
    const rules = compileCaptureRules([
      { name: "one-namespace", agentType: "plugin:*", action: "noCompact" },
      { name: "any-depth", agentType: "deep:**", action: "noCompact" },
    ]);
    expect(noCompactRule(rules, subagent("plugin:reviewer"))).toBe("one-namespace");
    expect(noCompactRule(rules, subagent("plugin:sub:reviewer"))).toBeUndefined();
    expect(noCompactRule(rules, subagent("deep:sub:reviewer"))).toBe("any-depth");
  });

  it("treats every other character literally", () => {
    const rules = compileCaptureRules([{ name: "dotted", agentType: "a.b+(c)", action: "noCompact" }]);
    expect(noCompactRule(rules, subagent("a.b+(c)"))).toBe("dotted");
    expect(noCompactRule(rules, subagent("axb+(c)"))).toBeUndefined();
    expect(noCompactRule(rules, subagent("a.b+(c)-more"))).toBeUndefined();
  });

  it("matches a description across lines with **", () => {
    const rules = compileCaptureRules([{ name: "verify", description: "Verify**", action: "noCompact" }]);
    expect(noCompactRule(rules, subagent(null, "Verify step: A\nand B"))).toBe("verify");
    expect(noCompactRule(rules, subagent(null, "Review step"))).toBeUndefined();
  });

  it("never matches a field the sidecar did not carry, and needs every field of a rule", () => {
    const rules = compileCaptureRules([
      { name: "both", agentType: "workflow-subagent", description: "check*", action: "noCompact" },
      { name: "described", description: "**", action: "noCompact" },
    ]);
    expect(noCompactRule(rules, subagent(null, null))).toBeUndefined();
    expect(noCompactRule(rules, null)).toBeUndefined();
    expect(noCompactRule(rules, subagent("workflow-subagent", null))).toBeUndefined();
    expect(noCompactRule(rules, subagent("workflow-subagent", "check links"))).toBe("both");
    expect(noCompactRule(rules, subagent("general-purpose", "check links"))).toBe("described");
  });

  it("matches nothing without rules", () => {
    expect(noCompactRule(compileCaptureRules([]), subagent("workflow-subagent", "anything"))).toBeUndefined();
  });
});

describe("compileCaptureRules", () => {
  it.each([
    ["a non-array", { name: "x" }, "capture.rules must be an array"],
    ["a non-object rule", ["wf"], "capture.rules[0] must be an object"],
    ["an unknown key", [{ name: "wf", agenttype: "x", action: "noCompact" }], 'capture.rules[0] has an unknown key "agenttype"'],
    ["an empty name", [{ name: " ", agentType: "x", action: "noCompact" }], "capture.rules[0].name must be a non-empty string"],
    ["a repeated name", [{ name: "wf", agentType: "x", action: "noCompact" }, { name: "wf", agentType: "y", action: "noCompact" }],
      'capture.rules[1].name "wf" is used by an earlier rule'],
    ["another action", [{ name: "wf", agentType: "x", action: "exclude" }], 'capture.rules[0].action must be "noCompact"'],
    ["an empty glob", [{ name: "wf", agentType: "", action: "noCompact" }], "capture.rules[0].agentType must be a non-empty string"],
    ["a non-string glob", [{ name: "wf", description: 3, action: "noCompact" }], "capture.rules[0].description must be a non-empty string"],
    ["no field to match", [{ name: "wf", action: "noCompact" }], "capture.rules[0] needs agentType or description"],
  ])("refuses %s", (_case, rules, message) => {
    expect(() => compileCaptureRules(rules)).toThrow(message);
  });
});
