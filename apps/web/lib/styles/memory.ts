/** Pure view logic for "What Claude remembers" on Edit styles. No DB, no React. */
import type { CloudNote, CloudRule, RuleScope } from "@autopilot/media/src/cloud-memory.js";

const LABEL: Record<RuleScope, string> = { all: "Every video", gym: "Gym videos", talking: "Talking videos" };

/** The rules that count on this tab, in groups; empty groups left out. */
export function ruleGroups(rules: readonly CloudRule[], scope: Exclude<RuleScope, "all">): Array<{ label: string; rules: CloudRule[] }> {
  return ([scope, "all"] as const).map((s) => ({ label: LABEL[s], rules: rules.filter((r) => r.scope === s) })).filter((g) => g.rules.length > 0);
}

/** Where the creator said it. */
export function noteSource(n: Pick<CloudNote, "kind" | "about">): string {
  if (n.kind === "told") return "You told Claude";
  const what = n.kind === "discard" ? "Discarded" : "Redo";
  return n.about ? `${what}: ${n.about}` : what;
}

export const unsortedLine = (n: number): string => (n === 1 ? "1 new note from you. Claude sorts it into short rules next session." : `${n} new notes from you. Claude sorts them into short rules next session.`);
