import antigravityIcon from "../assets/logos/antigravity-icon.svg";
import claudeIcon from "../assets/logos/claude-code-icon.svg";
import grokIcon from "../assets/logos/grok-icon.svg";
import { agentLabel } from "../lib/agent";
import type { AgentKind } from "../lib/protocol";

const AGENT_ICON: Record<AgentKind, string> = {
  claudeCode: claudeIcon,
  grok: grokIcon,
  antigravity: antigravityIcon,
};

/**
 * Identity mark for a session or feed row. Each provider uses an icon in
 * `src/assets/logos/`; the letter fallback in `agentMark` is for text-only surfaces.
 */
export default function AgentMark({
  agent,
  className = "",
}: {
  agent: AgentKind;
  className?: string;
}) {
  const src = AGENT_ICON[agent];
  return (
    <img
      src={src}
      alt=""
      title={agentLabel(agent)}
      className={`inline-block h-3 w-3 shrink-0 object-contain ${
        agent === "grok" ? "agent-mark-grok" : ""
      } ${className}`.trim()}
    />
  );
}
