import { beforeEach, describe, expect, it } from "vitest";
import { useFeedStore } from "./feedStore";
import type { AgentEvent, FsEvent } from "../lib/protocol";

function change(path: string, kind: FsEvent["kind"] = "modified"): FsEvent {
  return { kind, path, isDir: false, at: Date.now() };
}

describe("feedStore", () => {
  beforeEach(() => useFeedStore.getState().clear());

  it("ignores an empty batch rather than adding a blank row", () => {
    useFeedStore.getState().addBatch([]);
    expect(useFeedStore.getState().entries).toHaveLength(0);
  });

  it("marks a disconnection as one gap, however many retries it takes", () => {
    const { beginGap } = useFeedStore.getState();
    beginGap(1_000);
    beginGap(2_000);
    beginGap(3_000);

    const entries = useFeedStore.getState().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "gap", from: 1_000, to: null });
  });

  it("closes the gap on reconnect and leaves later batches alone", () => {
    const store = useFeedStore.getState();
    store.beginGap(1_000);
    store.endGap(4_000);
    store.addBatch([change("a.txt")]);

    const entries = useFeedStore.getState().entries;
    expect(entries[0]).toMatchObject({ kind: "batch" });
    expect(entries[1]).toMatchObject({ kind: "gap", from: 1_000, to: 4_000 });
  });

  it("does not reopen a gap that has already been closed", () => {
    const store = useFeedStore.getState();
    store.beginGap(1_000);
    store.endGap(2_000);
    store.endGap(9_000);

    expect(useFeedStore.getState().entries[0]).toMatchObject({ to: 2_000 });
  });

  it("closes the gap even when changes landed before the reconnect was announced", () => {
    // A reconnecting daemon starts its watcher as part of being restored, so
    // a batch can arrive ahead of the event saying the link is back. The gap
    // must still close — a marker stuck on "disconnected since…" is the exact
    // lie it exists to prevent.
    const store = useFeedStore.getState();
    store.beginGap(1_000);
    store.addBatch([change("a.txt")]);
    store.endGap(4_000);

    const entries = useFeedStore.getState().entries;
    expect(entries[0]).toMatchObject({ kind: "batch" });
    expect(entries[1]).toMatchObject({ kind: "gap", from: 1_000, to: 4_000 });
  });

  it("ignores a reconnect that follows no outage", () => {
    const store = useFeedStore.getState();
    store.addBatch([change("a.txt")]);
    store.endGap(5_000);

    const entries = useFeedStore.getState().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "batch" });
  });

  it("keeps a gap that opens after activity, above the activity", () => {
    const store = useFeedStore.getState();
    store.addBatch([change("a.txt")]);
    store.beginGap(7_000);

    const entries = useFeedStore.getState().entries;
    expect(entries[0]).toMatchObject({ kind: "gap" });
    expect(entries[1]).toMatchObject({ kind: "batch" });
  });

  it("accumulates session +/− across batches and resets on clear", () => {
    const store = useFeedStore.getState();
    store.addBatch([
      change("a.ts", "created"),
      change("b.ts", "created"),
      change("c.ts", "deleted"),
      change("d.ts", "modified"),
    ]);
    store.addBatch([change("e.ts", "deleted"), change("f.ts", "created")]);

    expect(useFeedStore.getState().sessionTotals).toEqual({ created: 3, deleted: 2 });

    store.clear();
    expect(useFeedStore.getState().sessionTotals).toEqual({ created: 0, deleted: 0 });
  });

  it("trims entries when maxEntries is lowered without resetting totals", () => {
    const store = useFeedStore.getState();
    // Floor is 50; seed past the cap then lower to the floor.
    store.setMaxEntries(52);
    for (let i = 0; i < 55; i += 1) {
      store.addBatch([change(`f${i}`, i % 2 === 0 ? "created" : "deleted")]);
    }
    expect(useFeedStore.getState().entries).toHaveLength(52);
    const totals = useFeedStore.getState().sessionTotals;
    expect(totals.created + totals.deleted).toBe(55);

    store.setMaxEntries(50);
    expect(useFeedStore.getState().entries).toHaveLength(50);
    expect(useFeedStore.getState().sessionTotals).toEqual(totals);
  });

  it("starts batches with empty attributions and upgrades in place", () => {
    const store = useFeedStore.getState();
    store.addBatch([change("a.ts"), change("b.ts")]);
    const before = useFeedStore.getState().entries[0];
    expect(before).toMatchObject({ kind: "batch", attributions: {} });

    store.applyAttribution([
      {
        event: change("a.ts"),
        attribution: {
          sessionId: "s1",
          agent: "claudeCode",
          tool: "Edit",
          summary: "fix typo",
          viaCommand: false,
        },
      },
      {
        event: change("ghost.ts"),
        attribution: {
          sessionId: "s1",
          agent: "claudeCode",
          tool: "Write",
          summary: null,
          viaCommand: false,
        },
      },
      {
        event: change("b.ts"),
        attribution: null,
      },
    ]);

    const after = useFeedStore.getState().entries[0];
    expect(after?.kind).toBe("batch");
    if (after?.kind !== "batch") return;
    // New object so React re-renders; path a claimed, b and ghost untouched.
    expect(after).not.toBe(before);
    expect(after.attributions["a.ts"]).toMatchObject({ tool: "Edit", summary: "fix typo" });
    expect(after.attributions["b.ts"]).toBeUndefined();
    expect(after.attributions["ghost.ts"]).toBeUndefined();
  });

  it("attributes into the most recent batch that still holds the path", () => {
    const store = useFeedStore.getState();
    store.addBatch([change("a.ts")]);
    store.addBatch([change("a.ts"), change("c.ts")]);

    store.applyAttribution([
      {
        event: change("a.ts"),
        attribution: {
          sessionId: "s1",
          agent: "grok",
          tool: "Write",
          summary: null,
          viaCommand: true,
        },
      },
    ]);

    const entries = useFeedStore.getState().entries;
    expect(entries[0]?.kind).toBe("batch");
    expect(entries[1]?.kind).toBe("batch");
    if (entries[0]?.kind !== "batch" || entries[1]?.kind !== "batch") return;
    expect(entries[0].attributions["a.ts"]?.agent).toBe("grok");
    expect(entries[1].attributions["a.ts"]).toBeUndefined();
  });

  it("updates multiple attributions in the same batch in one call and keeps newest-batch matching", () => {
    const store = useFeedStore.getState();
    store.addBatch([change("a.ts"), change("b.ts")]);
    store.addBatch([change("a.ts"), change("c.ts")]);
    const [newestBefore, olderBefore] = useFeedStore.getState().entries;

    store.applyAttribution([
      {
        event: change("a.ts"),
        attribution: {
          sessionId: "s1",
          agent: "claudeCode",
          tool: "Edit",
          summary: "first",
          viaCommand: false,
        },
      },
      {
        event: change("a.ts"),
        attribution: {
          sessionId: "s1",
          agent: "grok",
          tool: "Write",
          summary: "last wins",
          viaCommand: false,
        },
      },
      {
        event: change("c.ts"),
        attribution: {
          sessionId: "s1",
          agent: "grok",
          tool: "Write",
          summary: null,
          viaCommand: false,
        },
      },
      {
        event: change("b.ts"),
        attribution: {
          sessionId: "s2",
          agent: "antigravity",
          tool: "Edit",
          summary: null,
          viaCommand: false,
        },
      },
    ]);

    const entries = useFeedStore.getState().entries;
    expect(entries[0]?.kind).toBe("batch");
    expect(entries[1]?.kind).toBe("batch");
    if (entries[0]?.kind !== "batch" || entries[1]?.kind !== "batch") return;

    expect(entries[0]).not.toBe(newestBefore);
    expect(entries[1]).not.toBe(olderBefore);
    expect(entries[0].attributions["a.ts"]).toMatchObject({ agent: "grok", summary: "last wins" });
    expect(entries[0].attributions["c.ts"]).toMatchObject({ agent: "grok", tool: "Write" });
    expect(entries[1].attributions["a.ts"]).toBeUndefined();
    expect(entries[1].attributions["b.ts"]).toMatchObject({ agent: "antigravity", tool: "Edit" });
    expect(useFeedStore.getState().lastAgentByPath).toEqual({
      "a.ts": "grok",
      "c.ts": "grok",
      "b.ts": "antigravity",
    });
  });

  it("stores sidechain on an attribution", () => {
    const store = useFeedStore.getState();
    store.addBatch([change("a.ts")]);
    store.applyAttribution([
      {
        event: change("a.ts"),
        attribution: {
          sessionId: "s1",
          agent: "claudeCode",
          tool: "Edit",
          summary: null,
          viaCommand: false,
          sidechain: true,
        },
      },
    ]);
    const after = useFeedStore.getState().entries[0];
    expect(after?.kind).toBe("batch");
    if (after?.kind !== "batch") return;
    expect(after.attributions["a.ts"]?.sidechain).toBe(true);
  });

  it("records lastAgentByPath on attribution, keeps it on unattributed, clears on clear", () => {
    const store = useFeedStore.getState();
    store.addBatch([change("a.ts")]);
    store.applyAttribution([
      {
        event: change("a.ts"),
        attribution: {
          sessionId: "s1",
          agent: "claudeCode",
          tool: "Edit",
          summary: null,
          viaCommand: false,
        },
      },
    ]);
    expect(useFeedStore.getState().lastAgentByPath["a.ts"]).toBe("claudeCode");

    store.addBatch([change("b.ts")]);
    expect(useFeedStore.getState().lastAgentByPath["a.ts"]).toBe("claudeCode");

    store.applyAttribution([
      {
        event: change("a.ts"),
        attribution: null,
      },
    ]);
    expect(useFeedStore.getState().lastAgentByPath["a.ts"]).toBe("claudeCode");

    store.applyAttribution([
      {
        event: change("a.ts"),
        attribution: {
          sessionId: "s2",
          agent: "grok",
          tool: "Write",
          summary: null,
          viaCommand: false,
        },
      },
    ]);
    expect(useFeedStore.getState().lastAgentByPath["a.ts"]).toBe("grok");

    store.clear();
    expect(useFeedStore.getState().lastAgentByPath).toEqual({});
  });

  it("adds observational tool calls and skips file-mutating ones", () => {
    const store = useFeedStore.getState();
    store.addToolCallsFromEvents([
      tool("Edit", ["a.ts"]),
      tool("grep", ["src/lib/feed.ts"]),
      tool("read_file", ["src/stores/feedStore.ts"]),
    ]);
    const entries = useFeedStore.getState().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind).toBe("tools");
    if (entries[0]?.kind !== "tools") return;
    expect(entries[0].calls.map((c) => c.tool)).toEqual(["grep", "read_file"]);
  });

  it("merges a started call with the completed call of the same tool", () => {
    const store = useFeedStore.getState();
    store.addToolCallsFromEvents([tool("grep", []), tool("grep", ["src/a.ts"])]);
    const entry = useFeedStore.getState().entries[0];
    expect(entry?.kind).toBe("tools");
    if (entry?.kind !== "tools") return;
    expect(entry.calls).toHaveLength(1);
    expect(entry.calls[0]?.paths).toEqual(["src/a.ts"]);
  });

  it("keeps two real calls of the same tool as two rows", () => {
    const store = useFeedStore.getState();
    // Grok emits tool_started (no paths) then tool_completed (paths) for each
    // call. Two reads in a row must stay two rows, not collapse to the last.
    store.addToolCallsFromEvents([
      tool("read_file", []),
      tool("read_file", ["a.ts"]),
      tool("read_file", []),
      tool("read_file", ["b.ts"]),
    ]);
    const entry = useFeedStore.getState().entries[0];
    expect(entry?.kind).toBe("tools");
    if (entry?.kind !== "tools") return;
    expect(entry.calls.map((c) => c.paths)).toEqual([["a.ts"], ["b.ts"]]);
  });

  it("drops the oldest calls when a block is full, never the newest", () => {
    const store = useFeedStore.getState();
    store.addToolCallsFromEvents(Array.from({ length: 45 }, (_, i) => tool(`t${i}`, [`f${i}.ts`])));
    store.addToolCallsFromEvents([tool("newest", ["z.ts"])]);
    const entry = useFeedStore.getState().entries[0];
    expect(entry?.kind).toBe("tools");
    if (entry?.kind !== "tools") return;
    expect(entry.calls).toHaveLength(40);
    expect(entry.calls[entry.calls.length - 1]?.tool).toBe("newest");
    expect(entry.calls.some((c) => c.tool === "t0")).toBe(false);
  });

  it("leaves agent unset when the daemon did not send one", () => {
    const store = useFeedStore.getState();
    const event = tool("grep", ["a.ts"]) as AgentEvent & { agent?: unknown };
    delete event.agent;
    store.addToolCallsFromEvents([event]);
    const entry = useFeedStore.getState().entries[0];
    expect(entry?.kind).toBe("tools");
    if (entry?.kind !== "tools") return;
    expect(entry.calls[0]?.agent).toBeUndefined();
  });
});

function tool(name: string, paths: string[]): AgentEvent {
  return {
    kind: "toolCall",
    sessionId: "s1",
    agent: "grok",
    at: 1,
    tool: name,
    summary: null,
    paths,
    sidechain: false,
  };
}
