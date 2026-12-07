import { create } from "zustand";
import { listDir } from "../lib/tauri";
import type { DirEntryNode, FsEvent } from "../lib/protocol";

/** How long a changed row keeps its glow. */
const GLOW_DURATION_MS = 60_000;

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parentDirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function isGitignorePath(path: string): boolean {
  return path === ".gitignore" || path.endsWith("/.gitignore");
}

interface TreeStore {
  /** Key `""` is the workspace root. */
  childrenByPath: Record<string, DirEntryNode[]>;
  expanded: Set<string>;
  loading: Set<string>;
  errors: Record<string, string>;
  selected: string | null;
  /** True when `selected` is a directory, so the preview knows to stay put. */
  selectedIsDir: boolean;
  /** Path -> epoch ms it last changed; drives the tree-row glow. */
  recentlyChanged: Record<string, number>;
  loadDir: (path: string) => Promise<void>;
  toggle: (path: string) => void;
  /** Collapses a directory without the toggle's expand-and-load branch. */
  collapse: (path: string) => void;
  select: (path: string, isDir: boolean) => void;
  /** Expands every ancestor directory of `path` (loading as needed) and
   * selects it — used by the activity feed's "reveal in tree" row click and
   * by the Pinned group. A directory target is expanded as well. */
  revealPath: (path: string, isDir?: boolean) => Promise<void>;
  /** Re-fetches every directory already loaded (used by the refresh button). */
  reloadLoaded: () => Promise<void>;
  /**
   * Records glow timestamps for the changed paths, then reloads only the
   * distinct parent directories that are currently loaded — simpler and
   * more correct than surgical node insertion, and the watcher's debounce
   * keeps it cheap.
   */
  applyFsChanges: (events: FsEvent[]) => void;
  /** Drops glow entries older than `GLOW_DURATION_MS`. */
  pruneGlow: (now: number) => void;
  /** Drops every glow at once, when the session is re-baselined. */
  clearGlow: () => void;
  reset: () => void;
}

export const useTreeStore = create<TreeStore>((set, get) => {
  /** Bumped on `reset()` so stale workspace responses are dropped. */
  let generation = 0;
  /** Per-directory request sequence so a superseded `listDir` cannot overwrite newer state. */
  const dirSeq = new Map<string, number>();

  const reloadDirs = async (dirs: string[]): Promise<void> => {
    const uniqueDirs = Array.from(new Set(dirs));
    if (uniqueDirs.length === 0) return;

    const reqGen = generation;
    const seqByDir = new Map<string, number>();
    const loading = new Set(get().loading);
    for (const dir of uniqueDirs) {
      loading.add(dir);
      const seq = (dirSeq.get(dir) ?? 0) + 1;
      dirSeq.set(dir, seq);
      seqByDir.set(dir, seq);
    }
    set({ loading });

    const results = await Promise.allSettled(uniqueDirs.map((dir) => listDir(dir)));
    if (reqGen !== generation) return;

    let nextChildren = get().childrenByPath;
    let childrenChanged = false;
    let nextErrors = get().errors;
    let errorsChanged = false;
    const nextLoading = new Set(get().loading);
    let anyApplied = false;

    for (let i = 0; i < uniqueDirs.length; i++) {
      const dir = uniqueDirs[i]!;
      if (dirSeq.get(dir) !== seqByDir.get(dir)) continue;

      anyApplied = true;
      nextLoading.delete(dir);
      const result = results[i]!;
      if (result.status === "fulfilled") {
        if (!childrenChanged) {
          nextChildren = { ...nextChildren };
          childrenChanged = true;
        }
        nextChildren[dir] = result.value;
        if (dir in nextErrors) {
          if (!errorsChanged) {
            nextErrors = { ...nextErrors };
            errorsChanged = true;
          }
          delete nextErrors[dir];
        }
      } else {
        if (!errorsChanged) {
          nextErrors = { ...nextErrors };
          errorsChanged = true;
        }
        nextErrors[dir] = toErrorMessage(result.reason);
      }
    }

    if (!anyApplied) return;

    const patch: Partial<TreeStore> = { loading: nextLoading };
    if (childrenChanged) patch.childrenByPath = nextChildren;
    if (errorsChanged) patch.errors = nextErrors;
    set(patch);
  };

  return {
    childrenByPath: {},
    expanded: new Set(),
    loading: new Set(),
    errors: {},
    selected: null,
    selectedIsDir: false,
    recentlyChanged: {},

    loadDir: (path) => reloadDirs([path]),

    toggle: (path) => {
      const expanded = new Set(get().expanded);
      if (expanded.has(path)) {
        expanded.delete(path);
        set({ expanded });
        return;
      }
      expanded.add(path);
      set({ expanded });
      if (!get().childrenByPath[path]) {
        void get().loadDir(path);
      }
    },

    collapse: (path) => {
      const expanded = new Set(get().expanded);
      if (expanded.delete(path)) set({ expanded });
    },

    select: (path, isDir) => set({ selected: path, selectedIsDir: isDir }),

    revealPath: async (path, isDir = false) => {
      const reqGen = generation;
      // Every segment named here gets expanded, so a file's own name comes off
      // the end while a directory's stays on — revealing a directory opens it.
      const segments = path.split("/");
      if (!isDir) segments.pop();
      let ancestor = "";
      for (const segment of segments) {
        ancestor = ancestor ? `${ancestor}/${segment}` : segment;
        if (!get().expanded.has(ancestor)) {
          set({ expanded: new Set(get().expanded).add(ancestor) });
        }
        if (!get().childrenByPath[ancestor]) {
          await get().loadDir(ancestor);
          if (reqGen !== generation) return;
        }
      }
      if (reqGen !== generation) return;
      set({ selected: path, selectedIsDir: isDir });
    },

    reloadLoaded: () => reloadDirs(Object.keys(get().childrenByPath)),

    applyFsChanges: (events) => {
      if (events.length === 0) return;

      const now = Date.now();
      const recentlyChanged = { ...get().recentlyChanged };
      for (const event of events) {
        recentlyChanged[event.path] = now;
      }
      set({ recentlyChanged });

      const childrenByPath = get().childrenByPath;
      const loadedDirs = Object.keys(childrenByPath);
      if (loadedDirs.length === 0) return;

      const toReload = new Set<string>();
      const knownPathsByDir = new Map<string, Set<string>>();

      for (const event of events) {
        const dir = parentDirOf(event.path);

        if (isGitignorePath(event.path)) {
          if (dir === "") {
            for (const loadedDir of loadedDirs) toReload.add(loadedDir);
            break;
          }
          const prefix = `${dir}/`;
          for (const loadedDir of loadedDirs) {
            if (loadedDir === dir || loadedDir.startsWith(prefix)) {
              toReload.add(loadedDir);
            }
          }
          continue;
        }

        if (toReload.has(dir) || !(dir in childrenByPath)) continue;

        if (event.kind !== "modified") {
          toReload.add(dir);
          continue;
        }

        let known = knownPathsByDir.get(dir);
        if (!known) {
          known = new Set(childrenByPath[dir]!.map((node) => node.path));
          knownPathsByDir.set(dir, known);
        }
        if (!known.has(event.path)) {
          toReload.add(dir);
        }
      }

      if (toReload.size > 0) {
        void reloadDirs(Array.from(toReload));
      }
    },

    pruneGlow: (now) => {
      const recentlyChanged = get().recentlyChanged;
      const next: Record<string, number> = {};
      let changed = false;
      for (const [path, at] of Object.entries(recentlyChanged)) {
        if (now - at < GLOW_DURATION_MS) {
          next[path] = at;
        } else {
          changed = true;
        }
      }
      if (changed) set({ recentlyChanged: next });
    },

    clearGlow: () => set({ recentlyChanged: {} }),

    reset: () => {
      generation += 1;
      dirSeq.clear();
      set({
        childrenByPath: {},
        expanded: new Set(),
        loading: new Set(),
        errors: {},
        selected: null,
        selectedIsDir: false,
        recentlyChanged: {},
      });
    },
  };
});
