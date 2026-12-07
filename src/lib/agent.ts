import type { AgentActivity, AgentKind } from "./protocol";

export function agentLabel(agent: AgentKind): string {
  switch (agent) {
    case "claudeCode":
      return "Claude Code";
    case "grok":
      return "Grok";
    case "antigravity":
      return "Antigravity";
  }
}

export function agentMark(agent: AgentKind): string {
  switch (agent) {
    case "claudeCode":
      return "C";
    case "grok":
      return "G";
    case "antigravity":
      return "A";
  }
}

/** Identity colour — not activity state. */
export function agentTextClass(agent: AgentKind): string {
  switch (agent) {
    case "claudeCode":
      return "text-agent-claude";
    case "grok":
      return "text-agent-grok";
    case "antigravity":
      return "text-agent-antigravity";
  }
}

/** CSS colour token for activity state. Header chips and the session list share this. */
export function activityColor(activity: AgentActivity): string {
  switch (activity.kind) {
    case "working":
      return "var(--color-agent-working)";
    case "blocked":
      return "var(--color-agent-blocked)";
    case "idle":
      return "var(--color-agent-idle)";
    case "stale":
      return "var(--color-agent-stale)";
  }
}

/** Tailwind text class for activity state. */
export function activityTextClass(activity: AgentActivity): string {
  switch (activity.kind) {
    case "working":
      return "text-agent-working";
    case "blocked":
      return "text-agent-blocked";
    case "idle":
      return "text-text-muted";
    case "stale":
      return "text-agent-stale";
  }
}

export function activityIsLive(activity: AgentActivity): boolean {
  return activity.kind === "working" || activity.kind === "blocked";
}

/**
 * Last path segment of an MCP-style name (`mcp__github__search` → `search`).
 * Empty input is `tool` so the panel never renders a blank activity line.
 */
export function displayToolName(tool: string): string {
  const trimmed = tool.trim();
  if (!trimmed) return "tool";
  const parts = trimmed.split("__");
  return parts[parts.length - 1] || trimmed;
}

export function sessionChipTitle(session: {
  agent: AgentKind;
  title: string | null;
  activity: AgentActivity;
}): string {
  const name = agentLabel(session.agent);
  const title = session.title?.trim() || "untitled session";
  if (session.activity.kind === "working" && session.activity.detail) {
    return `${name} · ${title} · ${session.activity.detail}`;
  }
  return `${name} · ${title}`;
}
