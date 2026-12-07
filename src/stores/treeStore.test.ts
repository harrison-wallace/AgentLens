import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DirEntryNode, FsEvent } from "../lib/protocol";

const node = (path: string, isDir = false): DirEntryNode => ({
  name: path.split("/").pop() ?? path,
  path,
  isDir,
  ignored: false,
  agentContext: false,
});

const fsEvent = (kind: FsEvent["kind"], path: string, isDir = false): FsEvent => ({
  kind,
  path,
  isDir,
  at: 1000,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

vi.mock("../lib/tauri", () => ({
  listDir: vi.fn(async () => [] as DirEntryNode[]),
}));

const { useTreeStore } = await import("./treeStore");
const { listDir } = await import("../lib/tauri");

describe("treeStore", () => {
  beforeEach(() => {
    useTreeStore.getState().reset();
    vi.clearAllMocks();
  });

  it("skips listDir when a known non-.gitignore file is modified", async () => {
    vi.mocked(listDir).mockResolvedValueOnce([node("src", true), node("README.md")]);
    vi.mocked(listDir).mockResolvedValueOnce([node("src/a.ts")]);

    await useTreeStore.getState().loadDir("");
    await useTreeStore.getState().loadDir("src");
    vi.mocked(listDir).mockClear();

    useTreeStore.getState().applyFsChanges([fsEvent("modified", "src/a.ts")]);
    await Promise.resolve();

    expect(vi.mocked(listDir)).not.toHaveBeenCalled();
    expect(useTreeStore.getState().recentlyChanged["src/a.ts"]).toBeTypeOf("number");
  });

  it("reloads on created, deleted, missed-creation modified, and .gitignore modified", async () => {
    vi.mocked(listDir).mockImplementation(async (dir) => {
      if (dir === "") return [node("src", true), node("docs", true), node(".gitignore")];
      if (dir === "src") return [node("src/lib", true), node("src/a.ts")];
      if (dir === "src/lib") return [node("src/lib/x.ts")];
      if (dir === "docs") return [node("docs/guide.md")];
      return [];
    });

    await useTreeStore.getState().loadDir("");
    await useTreeStore.getState().loadDir("src");
    await useTreeStore.getState().loadDir("src/lib");
    await useTreeStore.getState().loadDir("docs");
    vi.mocked(listDir).mockClear();

    // Created file in loaded directory reloads only that directory.
    useTreeStore.getState().applyFsChanges([fsEvent("created", "src/b.ts")]);
    await vi.waitFor(() => expect(vi.mocked(listDir)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(listDir)).toHaveBeenCalledWith("src");

    vi.mocked(listDir).mockClear();

    // Deleted file in loaded directory reloads only that directory.
    useTreeStore.getState().applyFsChanges([fsEvent("deleted", "docs/guide.md")]);
    await vi.waitFor(() => expect(vi.mocked(listDir)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(listDir)).toHaveBeenCalledWith("docs");

    vi.mocked(listDir).mockClear();

    // Modified event for an unknown path reloads the parent directory.
    useTreeStore.getState().applyFsChanges([fsEvent("modified", "src/unseen.ts")]);
    await vi.waitFor(() => expect(vi.mocked(listDir)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(listDir)).toHaveBeenCalledWith("src");

    vi.mocked(listDir).mockClear();

    // Subdirectory .gitignore reloads that dir and its loaded descendants, not siblings/root.
    useTreeStore.getState().applyFsChanges([fsEvent("modified", "src/.gitignore")]);
    await vi.waitFor(() => expect(vi.mocked(listDir)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(listDir)).toHaveBeenCalledWith("src");
    expect(vi.mocked(listDir)).toHaveBeenCalledWith("src/lib");

    vi.mocked(listDir).mockClear();

    // Root .gitignore reloads every loaded directory.
    useTreeStore.getState().applyFsChanges([fsEvent("modified", ".gitignore")]);
    await vi.waitFor(() => expect(vi.mocked(listDir)).toHaveBeenCalledTimes(4));
  });

  it("batches reloadLoaded into one loading update and one merged result update", async () => {
    const dRoot = deferred<DirEntryNode[]>();
    const dSrc = deferred<DirEntryNode[]>();
    const dDocs = deferred<DirEntryNode[]>();

    vi.mocked(listDir)
      .mockResolvedValueOnce([node("src", true), node("docs", true)])
      .mockResolvedValueOnce([node("src/a.ts")])
      .mockResolvedValueOnce([node("docs/a.md")]);

    await useTreeStore.getState().loadDir("");
    await useTreeStore.getState().loadDir("src");
    await useTreeStore.getState().loadDir("docs");

    vi.mocked(listDir).mockImplementation((dir) => {
      if (dir === "") return dRoot.promise;
      if (dir === "src") return dSrc.promise;
      if (dir === "docs") return dDocs.promise;
      return Promise.resolve([]);
    });

    const updates: Array<{ loadingSize: number; rootCount: number; srcCount: number }> = [];
    const unsubscribe = useTreeStore.subscribe((state) => {
      updates.push({
        loadingSize: state.loading.size,
        rootCount: state.childrenByPath[""]?.length ?? 0,
        srcCount: state.childrenByPath["src"]?.length ?? 0,
      });
    });

    const pending = useTreeStore.getState().reloadLoaded();
    expect(updates).toHaveLength(1);
    expect(updates[0]?.loadingSize).toBe(3);

    dRoot.resolve([node("src", true), node("docs", true), node("new.txt")]);
    dSrc.resolve([node("src/a.ts"), node("src/b.ts")]);
    dDocs.reject(new Error("boom"));
    await pending;
    unsubscribe();

    expect(updates).toHaveLength(2);
    expect(updates[1]).toEqual({ loadingSize: 0, rootCount: 3, srcCount: 2 });
    expect(useTreeStore.getState().errors["docs"]).toBe("boom");
  });

  it("ignores in-flight listDir responses resolved or rejected after reset", async () => {
    const staleResolve = deferred<DirEntryNode[]>();
    const staleReject = deferred<DirEntryNode[]>();

    vi.mocked(listDir)
      .mockReturnValueOnce(staleResolve.promise)
      .mockReturnValueOnce(staleReject.promise);

    const p1 = useTreeStore.getState().loadDir("");
    const p2 = useTreeStore.getState().loadDir("src");

    useTreeStore.getState().reset();

    const fresh = deferred<DirEntryNode[]>();
    vi.mocked(listDir).mockReturnValueOnce(fresh.promise);
    const pFresh = useTreeStore.getState().loadDir("");

    staleResolve.resolve([node("stale.ts")]);
    staleReject.reject(new Error("stale error"));
    await Promise.all([p1, p2]);

    // Stale responses must not overwrite loading or populate stale children/errors.
    expect(useTreeStore.getState().loading.has("")).toBe(true);
    expect(useTreeStore.getState().childrenByPath[""]).toBeUndefined();
    expect(useTreeStore.getState().errors["src"]).toBeUndefined();

    fresh.resolve([node("fresh.ts")]);
    await pFresh;

    expect(useTreeStore.getState().loading.size).toBe(0);
    expect(useTreeStore.getState().childrenByPath[""]).toEqual([node("fresh.ts")]);
  });
});
