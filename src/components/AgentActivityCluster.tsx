import { memo, useMemo } from "react";
import { sessionChipTitle } from "../lib/agent";
import SessionChip from "./SessionChip";
import { selectLiveSessions, useAgentStore } from "../stores/agentStore";

/** Header is 40 px; leave a little air so chips don't touch the border. */
const CHIP_SIZE = 14;
const MAX_CHIPS = 4;

/**
 * Centred header overlay of live agent chips. Renders `null` when nothing
 * is live so no animation frames run in the common no-agent case.
 *
 * Absolutely positioned: the path span is `flex-1 truncate`, so a normal
 * flex child would sit wherever the path ends rather than the header centre.
 */
const AgentActivityCluster = memo(function AgentActivityCluster() {
  const sessions = useAgentStore((s) => s.sessions);
  const live = useMemo(() => selectLiveSessions(sessions), [sessions]);

  if (live.length === 0) return null;

  const shown = live.slice(0, MAX_CHIPS);
  const overflow = live.length - shown.length;

  return (
    <div
      // Opaque, in the header's own colour: this is an overlay sitting on top
      // of a `flex-1 truncate` path, so without a background the chips land on
      // the path's glyphs whenever the workspace path is long enough to reach
      // the centre — which is most of them.
      className="pointer-events-none absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center gap-2 rounded bg-surface-raised px-2"
      aria-label="Agent activity"
    >
      {shown.map((session) => (
        // pointer-events restored here so the title tooltip works; the
        // cluster wrapper is pointer-events-none so the path underneath
        // still receives clicks outside the chips.
        <span
          key={`${session.agent}:${session.id}`}
          className="pointer-events-auto flex items-center justify-center"
          title={sessionChipTitle(session)}
        >
          <SessionChip session={session} size={CHIP_SIZE} />
        </span>
      ))}
      {overflow > 0 && (
        <span className="text-[11px] text-text-muted" title={`${overflow} more live sessions`}>
          +{overflow}
        </span>
      )}
    </div>
  );
});

export default AgentActivityCluster;
