import { memo, useEffect, useMemo, useState } from "react";
import { activityIsLive, activityTextClass, agentLabel, displayToolName } from "../lib/agent";
import AgentMark from "./AgentMark";
import { splitPath } from "../lib/feed";
import { selectLiveSessions, useAgentStore, type AgentSession } from "../stores/agentStore";
import { useLayoutStore } from "../stores/layoutStore";
import type { AgentActivity } from "../lib/protocol";
import SessionChip from "./SessionChip";

/** How often "running for 3m" labels refresh. */
const TICK_INTERVAL_MS = 15_000;

/** Activity in words for the panel — room enough for the working detail. */
function activityWords(activity: AgentActivity): string {
  switch (activity.kind) {
    case "working":
      return activity.detail ? `working — ${activity.detail}` : "working";
    case "blocked":
      return "blocked";
    case "idle":
      return "idle";
    case "stale":
      return "stale";
  }
}

/** Phase words that are more current than the last tool name. */
function isReasoningPhase(detail: string | null): boolean {
  return detail === "thinking" || detail === "streaming" || detail === "waiting";
}

/**
 * What the agent is doing *now*. A live tool name beats "working";
 * thinking/streaming stay as phase words.
 */
function activityLine(session: AgentSession): string {
  const { activity, lastTool } = session;
  if (activity.kind === "working" && lastTool && !isReasoningPhase(activity.detail)) {
    return displayToolName(lastTool.name);
  }
  return activityWords(activity);
}

function runningLabel(startedAt: number, now: number): string {
  const diffMs = Math.max(0, now - startedAt);
  if (diffMs < 60_000) return `${Math.max(1, Math.floor(diffMs / 1_000))}s`;
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m`;
  return `${Math.floor(diffMs / 3_600_000)}h`;
}

function sessionStats(session: AgentSession): string {
  const tools = `${session.toolCalls} tool${session.toolCalls === 1 ? "" : "s"}`;
  const files = `${session.filesTouched} file${session.filesTouched === 1 ? "" : "s"}`;
  if (session.sidechainCalls > 0) {
    return `${tools} · ${files} · ${session.sidechainCalls} sub`;
  }
  return `${tools} · ${files}`;
}

function hottest(sessions: readonly AgentSession[]): AgentSession | undefined {
  let best: AgentSession | undefined;
  let bestRank = -1;
  for (const session of sessions) {
    const rank =
      session.activity.kind === "blocked" ? 2 : session.activity.kind === "working" ? 1 : 0;
    if (rank > bestRank) {
      best = session;
      bestRank = rank;
    }
  }
  return best;
}

function SessionRow({ session, now }: { session: AgentSession; now: number }) {
  const title = session.title?.trim() || "untitled";
  const live = activityIsLive(session.activity);
  const blocked = session.activity.kind === "blocked";
  const line = activityLine(session);
  const showingTool =
    session.activity.kind === "working" &&
    !!session.lastTool &&
    !isReasoningPhase(session.activity.detail);
  const toolPath = showingTool ? session.lastTool?.paths[0] : undefined;
  const toolFile = toolPath ? splitPath(toolPath) : null;
  const rowClass =
    session.activity.kind === "working"
      ? "session-row--working"
      : session.activity.kind === "blocked"
        ? "session-row--blocked"
        : "";
  const pulse = blocked
    ? "session-activity-pulse-fast"
    : session.activity.kind === "working"
      ? "session-activity-pulse"
      : "";

  return (
    <div className={`flex flex-col gap-0.5 px-3 py-1.5 ${rowClass}`}>
      <div className="flex min-w-0 items-center gap-2 text-xs">
        <span className="shrink-0" title={agentLabel(session.agent)}>
          <SessionChip session={session} />
        </span>
        <span
          className={`min-w-0 flex-1 truncate ${live ? "text-text" : "text-text-body"}`}
          title={title}
        >
          {title}
        </span>
        <span className="shrink-0 text-[11px] tabular-nums text-text-muted">
          {runningLabel(session.startedAt, now)}
        </span>
      </div>
      <div className="flex min-w-0 items-center gap-2 pl-5 text-[11px]">
        <AgentMark agent={session.agent} />
        <span className={`min-w-0 flex-1 truncate ${activityTextClass(session.activity)} ${pulse}`}>
          <span>{line}</span>
          {toolFile && <span className="ml-1.5 text-text-ash">{toolFile.name}</span>}
        </span>
        <span className="shrink-0 tabular-nums text-text-muted">{sessionStats(session)}</span>
      </div>
      {session.recentTools.length > 0 && (
        <div
          className="truncate pl-5 text-[11px] text-text-ash"
          title={session.recentTools.join(" · ")}
        >
          {session.recentTools.map(displayToolName).join(" · ")}
        </div>
      )}
    </div>
  );
}

/**
 * Live agent sessions above the activity feed. A list from the outset —
 * concurrent sessions is the normal case. Collapsed state lives in
 * layoutStore with the other panel chrome flags.
 *
 * Renders nothing when no session is live, so the common idle case costs
 * no DOM and no timers.
 */
const SessionPanel = memo(function SessionPanel() {
  const sessions = useAgentStore((s) => s.sessions);
  const live = useMemo(() => selectLiveSessions(sessions), [sessions]);
  const collapsed = useLayoutStore((s) => s.sessionsCollapsed);
  const toggle = useLayoutStore((s) => s.toggleSessions);
  const [now, setNow] = useState(() => Date.now());
  const lead = useMemo(() => hottest(live), [live]);
  const hasLive = live.length > 0;

  useEffect(() => {
    if (!hasLive) return;
    const id = setInterval(() => setNow(Date.now()), TICK_INTERVAL_MS);
    return () => clearInterval(id);
  }, [hasLive]);

  if (!hasLive) return null;

  const busyClass = lead ? activityTextClass(lead.activity) : "text-text-muted";

  return (
    <div className="shrink-0 border-b border-border">
      <button
        type="button"
        onClick={toggle}
        className="flex h-7 w-full items-center gap-2 px-3 text-left text-[11px] text-text-muted hover:bg-hover hover:text-text"
        aria-expanded={!collapsed}
      >
        <span className="w-3 shrink-0 text-center" aria-hidden>
          {collapsed ? "▸" : "▾"}
        </span>
        <span className="font-medium tracking-wide uppercase">Sessions</span>
        <span className={`tabular-nums ${busyClass}`}>{live.length}</span>
        {collapsed && lead && (
          <span className={`min-w-0 flex-1 truncate ${activityTextClass(lead.activity)}`}>
            {activityLine(lead)}
          </span>
        )}
        {collapsed && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {live.slice(0, 4).map((session) => (
              <SessionChip key={`${session.agent}:${session.id}`} session={session} size={12} />
            ))}
          </span>
        )}
      </button>
      {!collapsed && (
        <ul className="max-h-52 overflow-y-auto border-t border-border">
          {live.map((session) => (
            <li
              key={`${session.agent}:${session.id}`}
              className="border-b border-border last:border-b-0"
            >
              <SessionRow session={session} now={now} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});

export default SessionPanel;
