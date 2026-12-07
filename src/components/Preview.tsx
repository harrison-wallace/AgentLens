import { memo, useEffect, useMemo, useState } from "react";
import PreviewTabs from "./PreviewTabs";
import { usePreviewStore, type DiffMode, type PreviewMode } from "../stores/previewStore";
import { useGitStore } from "../stores/gitStore";
import {
  collapseContext,
  diffUnavailableReason,
  MAX_DIFF_ROWS,
  summarizeDiff,
  toDiffRows,
  truncateDisplay,
} from "../lib/diff";
import { highlightToHtml } from "../lib/highlight";
import { canRenderRich, formatBytes } from "../lib/preview";
import { renderMarkdown } from "../lib/markdown";
import { openExternally } from "../lib/tauri";
import type { PreviewPayload, SessionDiff } from "../lib/protocol";
import { resolveTheme, useAppearanceStore } from "../stores/appearanceStore";

/** Unchanged lines kept either side of a change in the diff view. */
const DIFF_CONTEXT_LINES = 3;

/** Bounded LRU cache of rendered Shiki/Markdown HTML across tab switches. */
const RENDERED_HTML_CACHE_CAP = 24;
const renderedHtmlCache = new Map<string, string>();

function touchCachedHtml(key: string): string | undefined {
  const hit = renderedHtmlCache.get(key);
  if (hit !== undefined) {
    renderedHtmlCache.delete(key);
    renderedHtmlCache.set(key, hit);
  }
  return hit;
}

function putCachedHtml(key: string, html: string): void {
  renderedHtmlCache.delete(key);
  renderedHtmlCache.set(key, html);
  if (renderedHtmlCache.size > RENDERED_HTML_CACHE_CAP) {
    const oldest = renderedHtmlCache.keys().next().value;
    if (oldest !== undefined) renderedHtmlCache.delete(oldest);
  }
}

function emptyDiffMessage(mode: DiffMode): string {
  switch (mode) {
    case "diff":
      return "No changes since the session started.";
    case "gitWorking":
      return "No changes against HEAD.";
    case "gitStaged":
      return "Nothing staged for this file.";
  }
}

const Preview = memo(function Preview() {
  const activePath = usePreviewStore((s) => s.activePath);
  const tabs = usePreviewStore((s) => s.tabs);
  const payload = usePreviewStore((s) => s.payload);
  const diff = usePreviewStore((s) => s.diff);
  const loading = usePreviewStore((s) => s.loading);
  const error = usePreviewStore((s) => s.error);
  const setMode = usePreviewStore((s) => s.setMode);
  const canUseGit = useGitStore((s) => s.capabilities?.canMutate === true);

  const mode: PreviewMode = tabs.find((t) => t.path === activePath)?.mode ?? "current";
  const isDiffMode = mode !== "current";

  if (!activePath) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-text-muted">
        Select a file to preview it.
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PreviewTabs />
      <div className="flex h-7 shrink-0 items-center gap-1 border-b border-border px-2">
        <ModeButton active={mode === "current"} onClick={() => void setMode("current")}>
          Current
        </ModeButton>
        <ModeButton active={mode === "diff"} onClick={() => void setMode("diff")}>
          Diff since session
        </ModeButton>
        {canUseGit && (
          <>
            <ModeButton active={mode === "gitWorking"} onClick={() => void setMode("gitWorking")}>
              Diff vs HEAD
            </ModeButton>
            <ModeButton active={mode === "gitStaged"} onClick={() => void setMode("gitStaged")}>
              Staged vs HEAD
            </ModeButton>
          </>
        )}
        <span
          className="mx-2 min-w-0 flex-1 truncate text-[11px] text-text-muted"
          title={activePath}
        >
          {activePath}
        </span>
        <OpenExternallyButton path={activePath} />
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {error && <p className="p-4 text-xs text-danger">{error}</p>}
        {!error && loading && <p className="p-4 text-xs text-text-muted">Loading…</p>}
        {!error && !loading && mode === "current" && payload && <CurrentView payload={payload} />}
        {!error && !loading && isDiffMode && diff && (
          <DiffView diff={diff} emptyMessage={emptyDiffMessage(mode)} />
        )}
      </div>
    </div>
  );
});

export default Preview;

/** Handing a file to the OS can fail (no handler, file gone); the failure
 * belongs next to the button rather than as an unhandled rejection. */
function OpenExternallyButton({ path }: { path: string }) {
  const [failed, setFailed] = useState(false);

  const open = async () => {
    setFailed(false);
    try {
      await openExternally(path);
    } catch {
      setFailed(true);
    }
  };

  return (
    <button
      type="button"
      onClick={() => void open()}
      title={failed ? "Could not open this file externally" : undefined}
      className={`shrink-0 rounded px-2 py-0.5 text-[11px] hover:bg-hover hover:text-text ${
        failed ? "text-danger" : "text-text-muted"
      }`}
    >
      {failed ? "Couldn't open" : "Open externally"}
    </button>
  );
}

function ModeButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`shrink-0 rounded px-2 py-0.5 text-[11px] ${
        active ? "bg-selected text-text" : "text-text-muted hover:bg-hover hover:text-text"
      }`}
    >
      {children}
    </button>
  );
}

function CurrentView({ payload }: { payload: PreviewPayload }) {
  switch (payload.kind) {
    case "image":
      return (
        <div className="flex h-full items-center justify-center p-4">
          <img
            src={`data:${payload.mime};base64,${payload.base64}`}
            alt={payload.path}
            className="max-h-full max-w-full object-contain"
          />
        </div>
      );
    case "binary":
      return (
        <p className="p-4 text-xs text-text-muted">
          Binary file ({formatBytes(payload.size)}) — nothing to show.
        </p>
      );
    case "tooLarge":
      return (
        <p className="p-4 text-xs text-text-muted">
          File is too large to preview ({formatBytes(payload.size)}).
        </p>
      );
    case "text":
      return <TextPreview text={payload.text} language={payload.language} />;
  }
}

function TextPreview({ text, language }: { text: string; language: string }) {
  // Mermaid bakes theme colours into the SVG, so a theme switch must rerender.
  const theme = useAppearanceStore((s) => resolveTheme(s.theme));
  const cacheKey = canRenderRich(text)
    ? language === "markdown"
      ? `md:${theme}:${text}`
      : `shiki:${language}:${text}`
    : null;
  const cachedHtml = cacheKey !== null ? renderedHtmlCache.get(cacheKey) : undefined;
  const [rendered, setRendered] = useState<{ key: string; html: string } | null>(() =>
    cacheKey !== null && cachedHtml !== undefined ? { key: cacheKey, html: cachedHtml } : null,
  );

  useEffect(() => {
    if (cacheKey === null) return;
    if (touchCachedHtml(cacheKey) !== undefined) return;

    let cancelled = false;
    const render =
      language === "markdown" ? renderMarkdown(text, { theme }) : highlightToHtml(text, language);
    void render.then((result) => {
      // The user can select another file while a grammar is still loading;
      // dropping the stale result keeps the wrong content off screen.
      if (cancelled || result === null) return;
      putCachedHtml(cacheKey, result);
      setRendered({ key: cacheKey, html: result });
    });

    return () => {
      cancelled = true;
    };
  }, [cacheKey, text, language, theme]);

  const html = cachedHtml ?? (rendered?.key === cacheKey ? rendered.html : null);

  // Rendered markdown and highlighted code both contain anchors. Following
  // one would navigate the whole webview away from the app, so clicks on
  // links are swallowed; the URL stays visible via the title attribute.
  const swallowLinks = (event: React.MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("a")) event.preventDefault();
  };

  if (html === null) {
    return <pre className="preview-text p-3 leading-relaxed text-text">{text}</pre>;
  }

  return (
    <div
      onClick={swallowLinks}
      className={language === "markdown" ? "markdown-body p-4" : "shiki-body p-1"}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function DiffView({ diff, emptyMessage }: { diff: SessionDiff; emptyMessage: string }) {
  const rows = useMemo(() => toDiffRows(diff.baseline, diff.current), [diff]);
  const { display, truncated } = useMemo(
    () => truncateDisplay(collapseContext(rows, DIFF_CONTEXT_LINES), MAX_DIFF_ROWS),
    [rows],
  );
  const summary = useMemo(() => summarizeDiff(rows), [rows]);

  const reason = diffUnavailableReason(diff);
  if (reason) return <p className="p-4 text-xs text-text-muted">{reason}</p>;

  if (summary.added === 0 && summary.removed === 0) {
    return <p className="p-4 text-xs text-text-muted">{emptyMessage}</p>;
  }

  return (
    <div className="preview-text leading-relaxed">
      <p className="border-b border-border px-3 py-1 tabular-nums text-text-muted">
        <span className="text-git-added">+ {summary.added}</span>{" "}
        <span className="text-git-deleted">− {summary.removed}</span>
      </p>
      {display.map((entry, index) =>
        entry.type === "gap" ? (
          <p key={`gap:${index}`} className="bg-hover px-3 py-0.5 text-text-muted">
            ⋯ {entry.hidden} unchanged {entry.hidden === 1 ? "line" : "lines"}
          </p>
        ) : (
          <div
            key={`row:${index}`}
            className={`flex gap-2 px-3 ${
              entry.row.kind === "added"
                ? "bg-diff-added"
                : entry.row.kind === "removed"
                  ? "bg-diff-removed"
                  : ""
            }`}
          >
            <span className="w-10 shrink-0 select-none text-right text-text-muted">
              {entry.row.baselineLine ?? ""}
            </span>
            <span className="w-10 shrink-0 select-none text-right text-text-muted">
              {entry.row.currentLine ?? ""}
            </span>
            <span className="w-3 shrink-0 select-none text-text-muted">
              {entry.row.kind === "added" ? "+" : entry.row.kind === "removed" ? "−" : " "}
            </span>
            <span className="whitespace-pre-wrap break-all">{entry.row.text}</span>
          </div>
        ),
      )}
      {truncated > 0 && (
        <p className="border-t border-border px-3 py-2 text-text-muted">
          Diff truncated — {truncated} more {truncated === 1 ? "row" : "rows"} not shown.
        </p>
      )}
    </div>
  );
}
