import DotMatrix from "./DotMatrix";
import { activityColor, activityIsLive, sessionChipTitle } from "../lib/agent";
import type { AgentSession } from "../stores/agentStore";

/**
 * Live-session mark used in the header cluster and the session list.
 * Colour = activity; ripple vs snake = agent; blocked gets speed + bloom.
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
      variant={session.agent === "grok" ? "snake" : "ripple"}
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
