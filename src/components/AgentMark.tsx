import claudeIcon from "../assets/logos/claude-code-icon.svg";
import grokIcon from "../assets/logos/grok-icon.svg";
import { agentLabel } from "../lib/agent";
import type { AgentKind } from "../lib/protocol";

/**
 * Identity mark for a session or feed row. Grok and Claude use the icons in
 * `src/assets/logos/`; the letter fallback in `agentMark` is for text-only surfaces.
 */
export default function AgentMark({
  agent,
  className = "",
}: {
  agent: AgentKind;
  className?: string;
}) {
  const src = agent === "grok" ? grokIcon : claudeIcon;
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
