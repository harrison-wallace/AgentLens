import { describe, expect, it } from "vitest";
import {
  activityColor,
  activityIsLive,
  activityTextClass,
  displayToolName,
  sessionChipTitle,
} from "./agent";

describe("displayToolName", () => {
  it("returns the last MCP segment", () => {
    expect(displayToolName("mcp__github__search_issues")).toBe("search_issues");
  });

  it("keeps a plain tool name", () => {
    expect(displayToolName("grep")).toBe("grep");
    expect(displayToolName("read_file")).toBe("read_file");
  });

  it("uses 'tool' for a blank name", () => {
    expect(displayToolName("  ")).toBe("tool");
  });
});

describe("activity helpers", () => {
  it("maps working to the working token", () => {
    expect(activityColor({ kind: "working", detail: "thinking" })).toBe(
      "var(--color-agent-working)",
    );
    expect(activityTextClass({ kind: "working", detail: null })).toBe("text-agent-working");
    expect(activityIsLive({ kind: "working", detail: "tool" })).toBe(true);
  });

  it("treats idle as not live", () => {
    expect(activityIsLive({ kind: "idle" })).toBe(false);
    expect(activityTextClass({ kind: "idle" })).toBe("text-text-muted");
  });

  it("includes the working detail in the chip title", () => {
    expect(
      sessionChipTitle({
        agent: "grok",
        title: "Fix feed",
        activity: { kind: "working", detail: "thinking" },
      }),
    ).toBe("Grok · Fix feed · thinking");
  });
});
