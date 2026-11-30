/**
 * `capture.rules`: what lcm does with a subagent conversation its sidecar attribution
 * matches. `noCompact` keeps automatic compaction (the live leaf trigger, the SessionStart
 * sweep, any unforced `/compact`) off the conversation; its raw history is still captured,
 * and a forced `/compact` still summarizes it.
 */
export type CaptureRuleConfig = {
  name: string;
  /** Glob over the sidecar's `agentType`. */
  agentType?: string;
  /** Glob over the sidecar's `description`. */
  description?: string;
  action: "noCompact";
};

export type CaptureRule = { name: string; action: "noCompact"; agentType?: RegExp; description?: RegExp };

const RULE_KEYS = new Set(["name", "agentType", "description", "action"]);

/**
 * `*` stops at `:`, so `plugin:*` names one plugin's agents and not a deeper namespace;
 * `**` spans anything. Every other character is literal.
 */
function compileGlob(glob: string): RegExp {
  const literal = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const pattern = glob.split("**").map((part) => part.split("*").map(literal).join("[^:]*")).join(".*");
  return new RegExp(`^${pattern}$`, "s");
}

/** Validates `capture.rules` and compiles its globs; a bad rule throws, naming it. */
export function compileCaptureRules(rules: unknown): CaptureRule[] {
  if (!Array.isArray(rules)) throw new Error("capture.rules must be an array");
  const names = new Set<string>();
  return rules.map((rule: unknown, index) => {
    const at = `capture.rules[${index}]`;
    if (rule === null || typeof rule !== "object" || Array.isArray(rule)) throw new Error(`${at} must be an object`);
    const fields = rule as Record<string, unknown>;
    const unknownKey = Object.keys(fields).find((key) => !RULE_KEYS.has(key));
    if (unknownKey !== undefined) throw new Error(`${at} has an unknown key "${unknownKey}"`);
    const { name, agentType, description, action } = fields;
    if (typeof name !== "string" || !name.trim()) throw new Error(`${at}.name must be a non-empty string`);
    if (names.has(name)) throw new Error(`${at}.name "${name}" is used by an earlier rule`);
    names.add(name);
    if (action !== "noCompact") throw new Error(`${at}.action must be "noCompact"`);
    for (const [key, glob] of [["agentType", agentType], ["description", description]] as const) {
      if (glob !== undefined && (typeof glob !== "string" || !glob)) throw new Error(`${at}.${key} must be a non-empty string`);
    }
    // A rule with no field to match would hold every subagent of every project.
    if (agentType === undefined && description === undefined) throw new Error(`${at} needs agentType or description`);
    return {
      name,
      action,
      ...(typeof agentType === "string" ? { agentType: compileGlob(agentType) } : {}),
      ...(typeof description === "string" ? { description: compileGlob(description) } : {}),
    };
  });
}

/**
 * The first rule whose every field matches the conversation's sidecar attribution; a field
 * the sidecar did not carry never matches, so a conversation without one matches no rule.
 */
export function noCompactRule(
  rules: readonly CaptureRule[],
  conversation: { subagentType: string | null; subagentDesc: string | null } | null,
): string | undefined {
  if (!conversation) return undefined;
  const matches = (pattern: RegExp | undefined, value: string | null) => !pattern || (value !== null && pattern.test(value));
  return rules.find((rule) => matches(rule.agentType, conversation.subagentType)
    && matches(rule.description, conversation.subagentDesc))?.name;
}
