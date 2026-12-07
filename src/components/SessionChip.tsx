import DotMatrix, { type DotMatrixVariant } from "./DotMatrix";
import { activityColor, activityIsLive, sessionChipTitle } from "../lib/agent";
import type { AgentKind } from "../lib/protocol";
import type { AgentSession } from "../stores/agentStore";

const AGENT_VARIANT: Record<AgentKind, DotMatrixVariant> = {
  claudeCode: "ripple",
  grok: "snake",
  antigravity: "rise",
};

/**
 * Live-session mark used in the header cluster and the session list.
 * Colour = activity; animation variant = agent; blocked gets speed + bloom.
 */
export default function SessionChip({
  session,
  size = 14,
}: {
  session: AgentSession;
  size?: number;
}) {
  const activity = session.activity;
  const blocked = activity.kind === "blocked";
  return (
    <DotMatrix
      variant={AGENT_VARIANT[session.agent]}
      color={activityColor(activity)}
      animated={activityIsLive(activity)}
      speed={blocked ? 2.2 : 1}
      bloom={blocked}
      size={size}
      dotSize={2}
      ariaLabel={sessionChipTitle(session)}
    />
  );
}
