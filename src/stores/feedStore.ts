import { create } from "zustand";
import { clampFeedMaxEntries, DEFAULT_FEED_MAX_ENTRIES, toolAppearsInFeed } from "../lib/feed";
import type { FeedToolCall } from "../lib/feed";
import type { AgentEvent, AgentKind, AttributedEvent, Attribution, FsEvent } from "../lib/protocol";

/**
 * The feed renders every entry it holds, so this bound is a DOM-node budget
 * as much as a memory one: at up to 20 rendered rows per entry, 250 keeps the
 * worst case near 5k nodes. It's a live activity view, not the history — that
 * arrives with session snapshots. Override via app setting `feedMaxEntries`.
 */
const DEFAULT_MAX_ENTRIES = DEFAULT_FEED_MAX_ENTRIES;

/**
 * One thing in the feed: a debounced batch of changes, or a window in which
 * the app was not being told about any.
 *
 * The gap is not decoration. A remote connection *will* drop, and a feed that
 * simply resumes is claiming nothing happened during the outage — which is the
 * one thing it cannot know. Marking the window is the honest answer.
 *
 * `attributions` is filled in later by `applyAttribution`: the watcher emits
 * unattributed first, and the correlator revises a moment later. In-place
 * upgrade is the only path attribution ever takes onto the screen.
 */
export type FeedEntry =
  | {
      kind: "batch";
      id: string;
      at: number;
      events: FsEvent[];
      /** Workspace-relative path → agent tool call that claimed it. */
      attributions: Record<string, Attribution>;
    }
  | {
      kind: "tools";
      id: string;
      at: number;
      calls: FeedToolCall[];
    }
  | {
      kind: "gap";
      id: string;
      at: number;
      from: number;
      /** `null` while the connection is still down. */
      to: number | null;
    };

/** Session-scoped file create/delete counts for the status bar. */
export interface SessionTotals {
  created: number;
  deleted: number;
}

const EMPTY_TOTALS: SessionTotals = { created: 0, deleted: 0 };

/** How long one tools block stays open for later calls to fold into. */
const TOOL_MERGE_MS = 2_000;
/** Cap so a chatty poll cannot balloon one tools block. */
const MAX_CALLS_PER_ENTRY = 40;

function toolEventSessionId(event: AgentEvent): string | undefined {
  if (event.kind !== "toolCall") return undefined;
  if (typeof event.sessionId === "string" && event.sessionId.length > 0) {
    return event.sessionId;
  }
  const snake = (event as AgentEvent & { session_id?: unknown }).session_id;
  if (typeof snake === "string" && snake.length > 0) return snake;
  return undefined;
}

/**
 * Fold a `tool_started` marker into the `tool_completed` event that follows
 * it. Grok emits both; only the completed one can carry paths. The start is
 * therefore the *only* call that may be absorbed — two completed calls of the
 * same tool are two real calls, even back to back, and both must survive.
 */
function mergeToolCalls(existing: FeedToolCall[], incoming: FeedToolCall[]): FeedToolCall[] {
  const out = existing.slice();
  for (const call of incoming) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.paths.length === 0 &&
      call.paths.length > 0 &&
      prev.sessionId === call.sessionId &&
      prev.agent === call.agent &&
      prev.tool === call.tool
    ) {
      out[out.length - 1] = call;
      continue;
    }
    out.push(call);
  }
  // Trim the oldest: a full block must not silence the calls arriving now.
  return out.slice(-MAX_CALLS_PER_ENTRY);
}

interface FeedStore {
  /** Newest-first, bounded at `maxEntries`. */
  entries: FeedEntry[];
  /** Cap applied on insert and when the setting changes. */
  maxEntries: number;
  /**
   * Running +/− for this watch session. Survives feed entry eviction so the
   * footer stays honest after the list scrolls past the cap; reset by `clear`
   * (Clear / session restart).
   */
  sessionTotals: SessionTotals;
  /** Last agent that claimed each path. Unattributed edits do not clear it. */
  lastAgentByPath: Record<string, AgentKind>;
  addBatch: (events: FsEvent[]) => void;
  /** Fold observational tool calls (grep, read, shell) into the live feed. */
  addToolCallsFromEvents: (events: AgentEvent[]) => void;
  /**
   * Merge agent attributions into existing batches. Always arrives after the
   * raw change; null attributions are ignored (already correct as external).
   */
  applyAttribution: (events: AttributedEvent[]) => void;
  /** The connection went down at `at`; start marking the window. */
  beginGap: (at: number) => void;
  /** The connection came back at `at`; close the open window, if any. */
  endGap: (at: number) => void;
  /** Apply a new cap from settings and drop oldest entries if needed. */
  setMaxEntries: (max: number) => void;
  clear: () => void;
}

let nextId = 0;

function id(): string {
  return `${Date.now()}-${nextId++}`;
}

type Gap = Extract<FeedEntry, { kind: "gap" }>;

/** A window the app is still blind for — there is at most one. */
function isOpenGap(entry: FeedEntry): entry is Gap {
  return entry.kind === "gap" && entry.to === null;
}

/** Count file creates/deletes in a batch for the session running total. */
export function countSessionDelta(events: readonly FsEvent[]): SessionTotals {
  let created = 0;
  let deleted = 0;
  for (const event of events) {
    if (event.kind === "created") created += 1;
    else if (event.kind === "deleted") deleted += 1;
  }
  return { created, deleted };
}

export const useFeedStore = create<FeedStore>((set, get) => ({
  entries: [],
  maxEntries: DEFAULT_MAX_ENTRIES,
  sessionTotals: { ...EMPTY_TOTALS },
  lastAgentByPath: {},

  addBatch: (events) => {
    if (events.length === 0) return;
    const entry: FeedEntry = {
      kind: "batch",
      id: id(),
      at: Date.now(),
      events,
      attributions: {},
    };
    const delta = countSessionDelta(events);
    const prev = get().sessionTotals;
    const max = get().maxEntries;
    set({
      entries: [entry, ...get().entries].slice(0, max),
      sessionTotals: {
        created: prev.created + delta.created,
        deleted: prev.deleted + delta.deleted,
      },
    });
  },

  addToolCallsFromEvents: (events) => {
    const incoming: FeedToolCall[] = [];
    for (const event of events) {
      if (event.kind !== "toolCall") continue;
      if (!toolAppearsInFeed(event.tool)) continue;
      const sessionId = toolEventSessionId(event);
      if (!sessionId) continue;
      incoming.push({
        agent: event.agent,
        sessionId,
        tool: event.tool,
        summary: event.summary,
        paths: event.paths,
        sidechain: event.sidechain,
      });
    }
    if (incoming.length === 0) return;

    const now = Date.now();
    const entries = get().entries;
    const newest = entries[0];
    // Window runs from when the block opened. Refreshing `at` on every merge
    // would keep it open forever — the agent poll is faster than TOOL_MERGE_MS.
    if (newest?.kind === "tools" && now - newest.at < TOOL_MERGE_MS) {
      const calls = mergeToolCalls(newest.calls, incoming);
      const next = entries.slice();
      next[0] = { ...newest, calls };
      set({ entries: next });
      return;
    }

    const calls = mergeToolCalls([], incoming);
    const entry: FeedEntry = { kind: "tools", id: id(), at: now, calls };
    set({ entries: [entry, ...entries].slice(0, get().maxEntries) });
  },

  // Attribution always lags the raw fs event. Find the newest batch that
  // still holds each path and replace the entry object so React re-renders;
  // mutating `attributions` in place would leave the feed looking unclaimed.
  applyAttribution: (events) => {
    if (events.length === 0) return;

    const pending = new Map<string, Attribution>();
    for (const { event, attribution } of events) {
      if (!attribution) continue;
      pending.set(event.path, attribution);
    }
    if (pending.size === 0) return;

    const lastAgentByPath = { ...get().lastAgentByPath };
    for (const [path, attribution] of pending) {
      lastAgentByPath[path] = attribution.agent;
    }

    const prevEntries = get().entries;
    let nextEntries: FeedEntry[] | null = null;

    for (let i = 0; i < prevEntries.length; i += 1) {
      const entry = prevEntries[i];
      if (!entry || entry.kind !== "batch") continue;

      let matched: Record<string, Attribution> | null = null;
      for (const e of entry.events) {
        const attr = pending.get(e.path);
        if (!attr) continue;
        if (!matched) matched = { ...entry.attributions };
        matched[e.path] = attr;
        pending.delete(e.path);
        if (pending.size === 0) break;
      }

      if (matched) {
        if (!nextEntries) nextEntries = prevEntries.slice();
        nextEntries[i] = { ...entry, attributions: matched };
        if (pending.size === 0) break;
      }
    }

    set({
      ...(nextEntries ? { entries: nextEntries } : {}),
      lastAgentByPath,
    });
  },

  beginGap: (at) => {
    const entries = get().entries;
    // Reconnect attempts can fail repeatedly; one outage is one gap, not one
    // per attempt.
    if (entries.some(isOpenGap)) return;
    const entry: FeedEntry = { kind: "gap", id: id(), at, from: at, to: null };
    set({ entries: [entry, ...entries].slice(0, get().maxEntries) });
  },

  // Searched for rather than assumed to be newest: a reconnecting daemon
  // starts its watcher as part of being restored, so a batch of changes can
  // land ahead of the event announcing the connection is back. Requiring the
  // gap to be on top would leave it open forever, which is precisely the lie
  // the marker exists to prevent.
  endGap: (at) => {
    const entries = get().entries;
    if (!entries.some(isOpenGap)) return;
    set({
      entries: entries.map((entry) => (isOpenGap(entry) ? { ...entry, to: at } : entry)),
    });
  },

  setMaxEntries: (max) => {
    const maxEntries = clampFeedMaxEntries(max);
    set({
      maxEntries,
      entries: get().entries.slice(0, maxEntries),
    });
  },

  clear: () => set({ entries: [], sessionTotals: { ...EMPTY_TOTALS }, lastAgentByPath: {} }),
}));
