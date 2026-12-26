import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../../shell/Icon";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { ContextMenu } from "../../shell/ContextMenu";
import { PanelIconButton, PanelTitle, RightPanelFrame } from "../../shell/RightPanel";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { DiffBody } from "../../shell/DiffView";
import { useT } from "../../locale.ts";
import { api } from "../../api";
import type { RemoteReviewEntry, RemoteReviewListResult } from "@shared/remote-review";
import type { RemoteSessionState } from "@shared/remote-sessions";
import type { ReviewDiff } from "@shared/review";
import { Stats } from "../chat/FileTurnCard";
import { pathParts } from "../chat/path-parts.ts";
import { disambiguatedDirs, unifiedDiffEntries, type ReviewDiffNotice } from "./review-panel.ts";
import {
  REMOTE_REVIEW_CONTROLS,
  RemoteReviewMemory,
  remoteAbsolutePath,
  remoteDiffNotice,
  remoteFailureNotice,
  remoteFetchDecision,
  remoteFolderSentence,
  remoteKindLetter,
  remoteReviewView,
  remoteRowKey,
  type RemoteReviewSection,
  type RemoteReviewTarget,
} from "./remote-review-panel.ts";
import { remoteTurnEnded } from "../remote/panel-claim.ts";
import "./remote-review.css";

const memory = new RemoteReviewMemory();

type DiffState = { kind: "diff"; diff: ReviewDiff } | { kind: "notice"; notice: Extract<ReviewDiffNotice, { kind: "notice" }>; detail?: string };

export function RemoteReviewPanel(props: {
  target: RemoteReviewTarget;
  sessionState: RemoteSessionState | null;
  onShowLocal?: () => void;
}) {
  const t = useT();
  const { host, dir, workspaceName, sessionId } = props.target;
  const [result, setResult] = useState<RemoteReviewListResult | null>(null);
  const [cached] = useState(() => memory.get({ host, dir }));
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<Map<string, DiffState>>(new Map());
  const [menu, setMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const [hint, setHint] = useState<{ key: string; text: string; tone: "ok" | "bad" } | null>(null);
  const hintTimer = useRef<number | null>(null);
  const generation = useRef(0);
  const owed = useRef(false);

  const ask = useCallback((): void => {
    if (remoteFetchDecision(document.hidden) === "owe") {
      owed.current = true;
      return;
    }
    owed.current = false;
    const mine = generation.current + 1;
    generation.current = mine;
    setLoading(true);
    void api.remoteReview
      .list({ host, dir })
      .then((next) => {
        if (generation.current !== mine) return;
        memory.remember({ host, dir }, next);
        setResult(next);
        setDiffs(new Map());
      })
      .catch((cause: unknown) => {
        if (generation.current !== mine) return;
        setResult({ ok: false, failure: "unreadable", detail: cause instanceof Error ? cause.message : String(cause) });
      })
      .finally(() => {
        if (generation.current === mine) setLoading(false);
      });
  }, [host, dir]);

  useEffect(() => {
    ask();
  }, [ask]);

  useEffect(() => {
    const onVisible = (): void => {
      if (!document.hidden && owed.current) ask();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [ask]);

  const lastState = useRef(props.sessionState);
  useEffect(() => {
    const previous = lastState.current;
    lastState.current = props.sessionState;
    if (remoteTurnEnded(previous, props.sessionState)) ask();
  }, [props.sessionState, ask]);

  useEffect(
    () => () => {
      if (hintTimer.current !== null) window.clearTimeout(hintTimer.current);
    },
    [],
  );

  const view = useMemo(() => remoteReviewView(result, cached, { host, dir, workspaceName, sessionId }, t), [result, cached, host, dir, workspaceName, sessionId, t]);

  const sectionOf = useCallback(
    (key: string): { folder: string; entry: RemoteReviewEntry } | null => {
      if (view.kind !== "list") return null;
      for (const section of view.sections) {
        if (section.state.kind !== "ok") continue;
        const entry = section.state.entries.find((candidate) => remoteRowKey(section.dir, candidate.path) === key);
        if (entry !== undefined) return { folder: section.dir, entry };
      }
      return null;
    },
    [view],
  );

  useEffect(() => {
    if (expanded === null || diffs.has(expanded)) return;
    const found = sectionOf(expanded);
    if (found === null) return;
    const key = expanded;
    let cancelled = false;
    void api.remoteReview
      .diff({ host, dir, folder: found.folder, path: found.entry.path, ...(found.entry.from === undefined ? {} : { from: found.entry.from }) })
      .then((answer): DiffState => {
        if (!answer.ok) return { kind: "notice", notice: remoteFailureNotice(answer.failure, host, t), detail: answer.detail };
        const notice = remoteDiffNotice(answer.diff, t);
        return notice === null ? { kind: "diff", diff: answer.diff } : { kind: "notice", notice, ...(answer.diff.error === undefined ? {} : { detail: answer.diff.error.message }) };
      })
      .catch((cause: unknown): DiffState => ({ kind: "notice", notice: { kind: "notice", text: t.review.diffError("failed"), tone: "danger" }, detail: cause instanceof Error ? cause.message : String(cause) }))
      .then((state) => {
        if (!cancelled) setDiffs((current) => new Map(current).set(key, state));
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, diffs, sectionOf, host, dir, t]);

  const copyPath = (key: string, absolute: string): void => {
    void navigator.clipboard.writeText(absolute).then(
      () => flash(key, t.chat.copied, "ok"),
      (cause: unknown) => flash(key, cause instanceof Error ? cause.message : String(cause), "bad"),
    );
  };
  const flash = (key: string, text: string, tone: "ok" | "bad"): void => {
    if (hintTimer.current !== null) window.clearTimeout(hintTimer.current);
    setHint({ key, text, tone });
    hintTimer.current = window.setTimeout(() => {
      setHint(null);
      hintTimer.current = null;
    }, 1500);
  };

  const allows = (control: (typeof REMOTE_REVIEW_CONTROLS)[number]): boolean => REMOTE_REVIEW_CONTROLS.includes(control);

  return (
    <RightPanelFrame
      header={
        <div className="cap-review-head">
          <PanelTitle icon={FEATURE_ICON.review} title={t.rail.review} />
          <div className="cap-slot-right">
            {allows("refresh") && (
              <PanelIconButton title={t.review.refresh} onClick={ask} disabled={loading}>
                <Icon name="refresh-cw" size={16} strokeWidth={1.8} spin={loading} />
              </PanelIconButton>
            )}
          </div>
        </div>
      }
      contentKey={`remote-review:${host}:${dir}`}
    >
      {allows("copy-path") && (
        <ContextMenu
          position={menu === null ? null : { x: menu.x, y: menu.y }}
          onClose={() => setMenu(null)}
          items={menu === null ? [] : [{ id: "copy-path", label: t.review.copyPath, icon: "copy", onSelect: () => copyPath(menu.path, menu.path) }]}
        />
      )}
      {view.kind === "loading" ? (
        <PanelEmpty busy>{t.common.loading}</PanelEmpty>
      ) : view.kind === "sentence" ? (
        <PanelEmpty icon={view.tone === "danger" ? undefined : "git-branch"} tone={view.tone === "danger" ? "danger" : undefined}>
          <span title={view.detail}>{view.text}</span>
        </PanelEmpty>
      ) : view.kind === "empty" ? (
        <PanelEmpty icon={FEATURE_ICON.review} hint={view.hint}>
          {t.review.emptyNoChanges}
        </PanelEmpty>
      ) : (
        <div className="panel-list remote-review" style={{ paddingTop: "var(--space-2)" }}>
          <div className="remote-review-intro">
            <p className="review-note">{t.remoteReview.readOnly(workspaceName, host)}</p>
            {props.onShowLocal !== undefined && (
              <button type="button" className="notice-exit" onClick={props.onShowLocal}>
                {t.remoteReview.showLocal}
              </button>
            )}
          </div>
          {view.stale !== null && <p className="review-note">{view.stale}</p>}
          {view.sections.map((section) => (
            <Section
              key={section.dir}
              section={section}
              host={host}
              workspace={props.target.workspaceName}
              expanded={expanded}
              diffs={diffs}
              hint={hint}
              onToggle={(key) => setExpanded((current) => (current === key ? null : key))}
              onMenu={(x, y, path) => setMenu({ x, y, path })}
            />
          ))}
        </div>
      )}
    </RightPanelFrame>
  );
}

function Section(props: {
  section: RemoteReviewSection;
  host: string;
  workspace: string;
  expanded: string | null;
  diffs: ReadonlyMap<string, DiffState>;
  hint: { key: string; text: string; tone: "ok" | "bad" } | null;
  onToggle: (key: string) => void;
  onMenu: (x: number, y: number, absolute: string) => void;
}) {
  const t = useT();
  const { section } = props;
  const entries = section.state.kind === "ok" ? section.state.entries : [];
  const disambig = useMemo(() => disambiguatedDirs(entries.map((entry) => entry.path), null), [entries]);
  const sentence = remoteFolderSentence(section.state, props.host, props.workspace, t);
  return (
    <div className="remote-review-section">
      {section.label !== null && (
        <p className="review-note remote-review-label" title={section.dir}>
          <Icon name="folder" size={12} strokeWidth={1.8} />
          <span>{section.label}</span>
        </p>
      )}
      {sentence !== null && <p className="review-note">{sentence}</p>}
      {section.state.kind === "ok" && entries.length === 0 && <p className="review-note">{t.review.emptyNoChanges}</p>}
      {entries.map((entry) => {
        const key = remoteRowKey(section.dir, entry.path);
        const open = props.expanded === key;
        const absolute = remoteAbsolutePath(section.dir, entry.path);
        const kindText = t.remoteReview.kind(entry.kind);
        const rowHint = props.hint !== null && props.hint.key === absolute ? props.hint : null;
        return (
          <div key={key}>
            <div
              className="file-hover-host"
              title={entry.from === undefined ? absolute : `${absolute}\n${t.remoteReview.renamedFrom(entry.from)}`}
              onContextMenu={(event) => {
                event.preventDefault();
                props.onMenu(event.clientX, event.clientY, absolute);
              }}
            >
              <button type="button" className="review-row" aria-expanded={open} onClick={() => props.onToggle(key)}>
                <span className="remote-review-chevron" data-open={open ? "true" : undefined}>
                  <Icon name="chevron-right" size={12} strokeWidth={1.8} />
                </span>
                <RowName path={entry.path} disambig={disambig.get(entry.path) ?? null} />
                {rowHint !== null && (
                  <span className="remote-review-hint" data-tone={rowHint.tone}>
                    <Icon name={rowHint.tone === "ok" ? "check" : "triangle-alert"} size={11} strokeWidth={2} />
                    {rowHint.text}
                  </span>
                )}
                <Trailing entry={entry} />
                <span className="remote-review-kind" data-k={entry.kind} title={kindText} aria-label={kindText}>
                  {remoteKindLetter(entry.kind)}
                </span>
              </button>
            </div>
            {open && <Expanded state={props.diffs.get(key) ?? null} />}
          </div>
        );
      })}
      {section.state.kind === "ok" && section.state.truncated && (
        <p className="review-note">{t.remoteReview.truncated(section.state.entries.length, section.state.total)}</p>
      )}
    </div>
  );
}

function Trailing(props: { entry: RemoteReviewEntry }) {
  const t = useT();
  const { entry } = props;
  if (entry.symlink !== undefined) {
    return (
      <span className="remote-review-mark">
        <Icon name="arrow-up-right" size={11} strokeWidth={2} />
        {t.review.symlink}
      </span>
    );
  }
  if (entry.binary) return <span className="remote-review-mark">{t.review.binary}</span>;
  if (entry.lineCountUnknown === true) return <span className="remote-review-mark">{t.review.linesUnknown}</span>;
  return (
    <span className="remote-review-stats">
      <Stats added={entry.added} removed={entry.removed} />
    </span>
  );
}

function Expanded(props: { state: DiffState | null }) {
  const t = useT();
  const { state } = props;
  return (
    <div className="remote-review-body">
      {state === null ? (
        <span className="remote-review-notice">{t.common.loading}</span>
      ) : state.kind === "notice" ? (
        <span className="remote-review-notice" data-tone={state.notice.tone} title={state.detail}>
          {state.notice.tone === "danger" && (
            <span className="remote-review-notice-icon">
              <Icon name="triangle-alert" size={11} strokeWidth={2} />
            </span>
          )}
          <span>{state.notice.text}</span>
        </span>
      ) : (
        <DiffBody entries={unifiedDiffEntries(state.diff.diff ?? "")} maxHeight={420} />
      )}
    </div>
  );
}

function RowName(props: { path: string; disambig: string | null }) {
  const { name } = pathParts(props.path, null);
  return (
    <span className="remote-review-name">
      <span className="remote-review-file">{name}</span>
      {props.disambig !== null && props.disambig !== "" && <span className="remote-review-dir">{props.disambig}</span>}
    </span>
  );
}
