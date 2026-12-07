import { memo } from "react";
import DotMatrix, { type DotMatrixVariant } from "./DotMatrix";
import { activityColor, activityIsLive, sessionChipTitle } from "../lib/agent";
import type { AgentKind } from "../lib/protocol";
import type { AgentSession } from "../stores/agentStore";

const AGENT_VARIANT: Record<AgentKind, DotMatrixVariant> = {
  claudeCode: "ripple",
  grok: "snake",
  antigravity: "rise",
};

interface SessionChipProps {
  session: AgentSession;
  size?: number;
}

function sessionChipPropsEqual(prev: SessionChipProps, next: SessionChipProps): boolean {
  if (prev.size !== next.size) return false;
  const a = prev.session;
  const b = next.session;
  if (a === b) return true;
  if (a.id !== b.id || a.agent !== b.agent || a.title !== b.title) return false;
  if (a.activity.kind !== b.activity.kind) return false;
  const aDetail = a.activity.kind === "working" ? a.activity.detail : null;
  const bDetail = b.activity.kind === "working" ? b.activity.detail : null;
  return aDetail === bDetail;
}

/**
 * Live-session mark used in the header cluster and the session list.
 * Colour = activity; animation variant = agent; blocked gets speed + bloom.
 */
const SessionChip = memo(function SessionChip({ session, size = 14 }: SessionChipProps) {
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
}, sessionChipPropsEqual);

export default SessionChip;
