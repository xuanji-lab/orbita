/**
 * 远程会话不另写一套消息列表：记录装成 ChatSession 形状交给同一个 ChatView 渲染，凡是会碰本地会话的动作一律换成空操作。
 * 两种远程会话都提供 ForeignTranscriptContext：记录里的路径是别的机器上的，按路径开本机文件的入口一律换成说明。
 */
import { useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { TextQuote } from "@shared/quote";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteAuthor, RemoteSendFailure } from "@shared/remote-sessions";
import type { RunnerInstallFailure } from "@shared/remote-agent";
import { REMOTE_EFFORTS } from "../../../../shared/remote-sessions.ts";
import { api } from "../../api";
import { Chip } from "../../shell/Chip";
import { Icon } from "../../shell/Icon";
import { Menu, type MenuItem } from "../../shell/Menu";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { ChatView, Notice, type RemoteComposerSpec } from "../chat/ChatView";
import { ForeignTranscriptContext } from "../chat/foreign-transcript.tsx";
import { foreignWhere, type ForeignTranscript } from "../chat/foreign-where.ts";
import { MirrorCopyContext, RemoteRefsContext, type MirrorCopy } from "./mirror-refs.ts";
import { splitRecords, type SplitRecords } from "../chat/session-states.ts";
import { UnansweredCallsContext } from "../chat/unanswered-calls.ts";
import type { ChatSession } from "../chat/useChatSession";
import { relativeTime } from "../../shell/relative-time.ts";
import { RemoteAuthorsContext } from "./remote-authors-context.ts";
import {
  choiceArgs,
  noteSentChoice,
  REMOTE_MODEL_ALIASES,
  remoteChoiceOf,
  sentChoiceOf,
  setRemoteChoice,
  type RemoteChoice,
} from "./remote-choice.ts";
import { ECHO_GRACE_MS, echoOf, echoPhase, echoStopAnswered, itemsWithEcho, observeEcho, setEchoOf, startEcho, turnWithEcho, type RemoteEcho } from "./remote-echo.ts";
import {
  EMPTY_REMOTE_CHAT,
  mergeRemoteRead,
  hostGone,
  offlineText,
  othersSessionOf,
  remoteChoosable,
  remoteComposerState,
  remoteUnansweredCalls,
  transcriptWithPartial,
  type RemoteChatData,
  type RemoteChatMirror,
  type RemoteChatTarget,
} from "./remote-chat.ts";
import { appendDraft } from "./comments.ts";
import { initialRemoteDraft, setRemoteDraft } from "./remote-draft.ts";
import { useTranscriptComments } from "./TranscriptComments.tsx";
import { useCloudCommentSource, type CommentsBinding } from "./comment-sources.ts";
import { CommentStatusCard } from "./CommentStatusCard.tsx";
import { installPercent, type RemoteAgentInfo, type RemotePickerPlan, type RunnerInstallState } from "../../../../shared/remote-agent.ts";
import { engineIsMenu, linkedEngineMenu, linkedPickerPlan, runnerKnownOf } from "./linked-agent.ts";
import { useClaudeCodeThere } from "./useClaudeCodeThere.ts";
import { modelThinkingLevels } from "../../../../shared/model-defaults.ts";
import { THINKING_LEVELS } from "../../../../shared/thinking.ts";
import type { ProviderDto } from "@shared/provider";
import type { ModelPair } from "@shared/settings";
import type { BuiltinProvider } from "@shared/agent-ipc";
import { modelChipParts, ModelPickerMenu } from "../settings/model-menu";
import { declaredThinkingLevels, enabledProviders, modelPreferenceById } from "../settings/providers-view-model.ts";
import { effectiveEnginePick, pickerProvidersOf, storedEnginePick, storeEnginePick, type RemoteEnginePick } from "./remote-engine-pick.ts";
import { devBuildFailure, RUNNER_BUILD_COMMAND, showsInstallLine, useRunnerInstall, useRunnerSupply } from "./runner-install-store.ts";
import { reportEnginePicks } from "../chat/handoff-store.ts";
import { RemoteAgentLineContext, type RemoteAgentLine } from "./remote-agent-line.ts";
import "../settings/providers-view.css";

type ActionProblem =
  | { kind: "busy"; by: RemoteAuthor | null }
  | { kind: "send"; failure: RemoteSendFailure; detail: string; install?: RunnerInstallFailure }
  | { kind: "stop"; detail: string };

const noop = (): void => {};

export function RemoteChat(props: {
  /** 只借它的会话列表、工作区、目录等只读背景，往来记录全换成远程的 */
  base: ChatSession;
  target: RemoteChatTarget;
  onCreated: () => void;
  onOpenCloudSettings: () => void;
  notes: {
    aboutCount: number;
    onOpenAbout: () => void;
  };
  /** 快照里找得到这条会话才有 */
  comments: CommentsBinding | null;
  /** 选模型菜单里的星标：与本机输入框同一份 */
  starredModels: readonly ModelPair[];
  onToggleStarModel: (pair: ModelPair) => void;
}) {
  const t = useT();
  const { target } = props;
  const [data, setData] = useState<RemoteChatData>(target.isNew ? { ...EMPTY_REMOTE_CHAT, loading: false } : EMPTY_REMOTE_CHAT);
  // 预填的草稿不自动发，发不发由人定
  const [draft, setDraftState] = useState(() => initialRemoteDraft(target));
  const [refused, setRefused] = useState(false);
  const setDraft = useCallback((next: string | ((current: string) => string)) => {
    setDraftState(next);
    setRefused(false);
  }, []);
  useEffect(() => {
    setRemoteDraft({ host: target.host, dir: target.dir, sessionId: target.sessionId, isNew: target.isNew }, draft);
  }, [target.host, target.dir, target.sessionId, target.isNew, draft]);
  const [sending, setSending] = useState(false);
  // 用自己的模型发出的那句：执行器还在往互联电脑上放时就画成气泡；没发出去也留着，重发就是它
  const [outgoing, setOutgoing] = useState<{ text: string; at: number } | null>(null);
  // 不跟着电脑名字：改名后同一条会话照旧（换一条会话时整个组件重挂）
  useEffect(() => setOutgoing(null), [target.dir, target.sessionId]);
  const [problem, setProblem] = useState<ActionProblem | null>(null);
  /** 换一个值就重订阅，订阅即推一份全量 */
  const [watchNonce, setWatchNonce] = useState(0);
  const mirrorLink = target.mirror?.linkId;
  const ref = useMemo(
    () => ({ host: target.host, dir: target.dir, sessionId: target.sessionId, ...(mirrorLink === undefined ? {} : { mirror: { linkId: mirrorLink } }) }),
    [target.host, target.dir, target.sessionId, mirrorLink],
  );
  const mirror = target.mirror;
  const choosable = remoteChoosable(target);
  const [choice, setChoiceState] = useState<RemoteChoice>(() => remoteChoiceOf(target.host, target.dir));
  useEffect(() => setChoiceState(remoteChoiceOf(target.host, target.dir)), [target.host, target.dir]);
  const choose = (next: RemoteChoice): void => {
    setRemoteChoice(target.host, target.dir, next);
    setChoiceState(next);
  };
  const usable = props.base.usable;
  // 刚由这里开出来的会话，快照还没带上它的引擎
  const [startedAgent, setStartedAgent] = useState<RemoteAgentInfo | undefined>(undefined);
  useEffect(() => setStartedAgent(undefined), [target.dir, target.sessionId]);
  const sessionAgent = target.agent ?? startedAgent;
  const engineNow = target.isNew ? null : sessionAgent !== undefined ? "orbita" : "claude-code";
  const claudeCodeThere = useClaudeCodeThere(target.host, target.isNew);
  const supply = useRunnerSupply(api.remote.runnerSupply);
  const runnerThere = runnerKnownOf(target.host, supply);
  const plan = useMemo(
    () => linkedPickerPlan({ providers: pickerProvidersOf(usable), claudeCode: claudeCodeThere, engine: engineNow, runner: runnerThere }),
    [usable, claudeCodeThere, engineNow, runnerThere],
  );
  const [storedPick, setStoredPick] = useState(() => storedEnginePick(target.host, target.dir));
  useEffect(() => setStoredPick(storedEnginePick(target.host, target.dir)), [target.host, target.dir]);
  // 已开的会话默认用它自己的模型；在这条会话里换过的只管这条
  const [sessionPick, setSessionPick] = useState<RemoteEnginePick | null>(null);
  useEffect(() => setSessionPick(null), [target.dir, target.sessionId]);
  const pick = effectiveEnginePick({
    stored: target.isNew ? storedPick : sessionPick,
    plan,
    providers: usable,
    session: target.isNew ? null : { agent: sessionAgent ?? null },
  });
  const choosePick = (next: RemoteEnginePick): void => {
    storeEnginePick(target.host, target.dir, next);
    reportEnginePicks();
    setStoredPick(next);
    setSessionPick(next);
  };
  const install = useRunnerInstall(target.host, api.remote.onRunnerInstall);
  const foreign = useMemo<ForeignTranscript>(
    () => (mirror === undefined ? { kind: "cloud", host: target.host } : { kind: "mirror", owner: mirror.owner, mine: mirror.mine }),
    [mirror, target.host],
  );

  // 卸载必须退订：主进程没人看就不轮询
  useEffect(() => {
    if (target.isNew) return;
    return api.remote.watch(ref, (update) => setData((current) => mergeRemoteRead(current, update.result)));
  }, [ref, target.isNew, watchNonce]);

  // 回显按会话记在模块里，离开再回来还在
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const echo = echoOf(ref);
  const setEcho = (next: RemoteEcho | null): void => {
    setEchoOf(ref, next);
    rerender();
  };
  const echoNow = echo === null ? null : echoPhase(echo, data, Date.now());
  useEffect(() => {
    if (echo === null) return;
    if (echoNow === "delivered") {
      setEchoOf(ref, null);
      rerender();
      return;
    }
    const seen = observeEcho(echo, data);
    if (seen !== echo) {
      setEchoOf(ref, seen);
      rerender();
      return;
    }
    // 要自己定时重算：宽限期间可能一次推送都没有
    if (echoNow === "pending" && !echo.seenRunning) {
      const timer = setTimeout(rerender, Math.max(0, echo.sentAt + ECHO_GRACE_MS - Date.now()) + 50);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [echo, echoNow, data, ref]);
  const dataRef = useRef(data);
  dataRef.current = data;
  // 这次打开里自动放回过一次就不再放，免得删掉又冒出来
  const [putBackFor, setPutBackFor] = useState<string | null>(null);
  const putBack = (): void => {
    if (echo === null) return;
    const text = echo.text;
    setDraft((current) => (current.trim() === "" ? text : `${current}\n\n${text}`));
    setPutBackFor(echo.turnId);
  };
  useEffect(() => {
    if (echo === null || echoNow !== "undelivered" || putBackFor === echo.turnId || draft.trim() !== "") return;
    setDraft(echo.text);
    setPutBackFor(echo.turnId);
  }, [echo, echoNow, putBackFor, draft]);
  // 互联电脑还没报运行态时用发话回的回合 id，停止键马上能用
  const shown = useMemo(() => {
    const turnNow = turnWithEcho(data, echo, echoNow);
    return turnNow === data.turn ? data : { ...data, turn: turnNow };
  }, [data, echo, echoNow]);

  const composerState = remoteComposerState(shown, mirror !== undefined || target.notMine !== undefined);
  const turn = composerState.kind === "mine" || composerState.kind === "read-only" ? composerState.turn : null;

  const send = (): void => {
    const text = draft.trim() === "" ? (outgoing?.text ?? "") : draft.trim();
    if (text === "" || sending || pick === null) return;
    setSending(true);
    setProblem(null);
    if (pick.kind === "orbita") {
      setOutgoing({ text, at: Date.now() });
      setDraft("");
    }
    void api.remote
      .send({ ...ref, isNew: target.isNew, text, ...(pick.kind === "orbita" ? { agent: pick.choice } : choiceArgs(choice)) })
      .then((result) => {
        if (result.started) {
          noteSentChoice(ref, result.turnId, choice);
          // 画到互联电脑的记录里有了它为止，不先消失再出现
          setEcho(startEcho(dataRef.current, { turnId: result.turnId, text }, Date.now()));
          setOutgoing(null);
          if (pick.kind !== "orbita") setDraft("");
          if (target.isNew && pick.kind === "orbita") {
            setStartedAgent(agentInfoOf(pick.choice.providerId, pick.choice.modelId, usable));
            setSessionPick(pick);
          }
          if (target.isNew) props.onCreated();
          // 不等下一拍轮询
          setWatchNonce((n) => n + 1);
        } else if ("busy" in result) setProblem({ kind: "busy", by: result.busy });
        else setProblem({ kind: "send", failure: result.failure, detail: result.detail, ...(result.install === undefined ? {} : { install: result.install }) });
      })
      .catch((cause: unknown) => setProblem({ kind: "send", failure: "spawn", detail: cause instanceof Error ? cause.message : String(cause) }))
      .finally(() => setSending(false));
  };
  const stop = (): void => {
    if (composerState.kind !== "mine") return;
    const turn = composerState.turn;
    void api.remote
      .stop({ ...ref, turnId: turn.turnId })
      .then((result) => {
        // 停了或本来就没在跑：运行态马上收起，下一次读说没送达就不等宽限
        if (result.stopped || result.reason === "not-running") {
          const current = echoOf(ref);
          if (current !== null) {
            const answered = echoStopAnswered(current, turn.turnId, dataRef.current);
            if (answered !== current) setEcho(answered);
          }
        }
        if (!result.stopped) setProblem({ kind: "stop", detail: result.detail });
        setWatchNonce((n) => n + 1);
      })
      .catch((cause: unknown) => setProblem({ kind: "stop", detail: cause instanceof Error ? cause.message : String(cause) }));
  };

  const split = useMemo(() => splitRecords(data.records), [data.records]);
  // 还没落进记录的那句排在正在写的回复之前，真记录落下来就在同一个位置换成它
  const transcript = useMemo(
    () =>
      transcriptWithPartial(
        echo === null && outgoing !== null
          ? itemsWithEcho(split.items, startEcho(data, { turnId: "outgoing", text: outgoing.text }, outgoing.at), "pending")
          : itemsWithEcho(split.items, echo, echoNow),
        shown.partial,
        shown.turn?.startedAt ?? null,
      ),
    [split.items, echo, echoNow, outgoing, data, shown.partial, shown.turn],
  );
  const session = useMemo(
    () => remoteSession(props.base, target, transcript, split, turn !== null || sending, data.loading, draft, setDraft),
    [props.base, target, transcript, split, turn, sending, data.loading, draft],
  );
  const handToAgent = useCallback(
    (text: string) => {
      setDraft((current) => appendDraft(current, text));
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".pane-main textarea.composer-input")?.focus());
    },
    [setDraft],
  );
  const commentSource = useCloudCommentSource(props.comments);
  const comments = useTranscriptComments({ source: commentSource, transcript, onHandToAgent: handToAgent, focus: props.comments?.focus ?? null });

  const spec: RemoteComposerSpec = {
    // 我的回合在跑时占位字留空：停用的输入框里写「发消息」是自相矛盾
    placeholder:
      composerState.kind === "read-only"
        ? t.remoteMirror.placeholder
        : composerState.kind === "mine"
          ? ""
          : target.isNew
            ? t.remoteChat.placeholderNew(target.host)
            : sessionAgent !== undefined
              ? t.remoteAgent.placeholder(target.workspaceName)
              : t.remoteChat.placeholder(target.workspaceName),
    disabled: composerState.kind !== "ready" || sending || pick === null,
    running: composerState.kind === "mine",
    onSend: send,
    onStop: stop,
    bar: (
      <RemoteBar
        host={target.host}
        workspace={target.workspaceName}
        fixture={data.fixture || target.fixture}
        foreign={foreign}
        // 镜像会话不在留言的范围里
        notesAbout={target.notMine === undefined && mirror === undefined && !target.isNew ? props.notes.aboutCount : 0}
        onOpenNotes={props.notes.onOpenAbout}
        choice={choosable ? { value: choice, onChange: choose } : null}
        agentSession={sessionAgent !== undefined}
        engine={
          choosable
            ? { pick, plan, providers: usable, catalog: props.base.catalog, onPick: choosePick, starred: props.starredModels, onToggleStar: props.onToggleStarModel }
            : null
        }
      />
    ),
    onRefusedRef: () => setRefused(true),
    selfRef: target.cloudRef ?? null,
    notices: (
      <>
      {refused && <Notice icon="info">{t.remoteChat.refuseRef(target.host)}</Notice>}
      {choosable && pick === null && <Notice icon="info">{t.remoteAgent.noService}</Notice>}
      {choosable && pick?.kind === "orbita" && data.records.length === 0 && echo === null && outgoing === null && (
        <Notice icon="info">{t.remoteAgent.toolsNote(target.host)}</Notice>
      )}
      <InstallLine host={target.host} state={install} />
      <RemoteNotices
        mirror={mirror}
        foreign={foreign}
        t={t}
        host={target.host}
        data={data}
        problem={problem}
        failedChoice={data.turnFailure === null ? null : sentChoiceOf(ref, data.turnFailure.turnId)}
        undelivered={echo !== null && echoNow === "undelivered" ? { putBack: putBackFor === echo.turnId ? null : putBack } : null}
        onRetry={() => setWatchNonce((n) => n + 1)}
        onResend={send}
        onOpenCloudSettings={props.onOpenCloudSettings}
      />
      </>
    ),
  };

  const copy = useMemo<MirrorCopy | null>(
    () => (mirrorLink === undefined ? null : { host: target.host, dir: target.dir, linkId: mirrorLink }),
    [mirrorLink, target.host, target.dir],
  );
  const authors = useMemo(() => ({ authors: data.authors, me: target.me, host: target.host }), [data.authors, target.me, target.host]);
  const unanswered = remoteUnansweredCalls(data, mirror !== undefined ? "mirror" : target.notMine !== undefined ? "others" : "mine");
  const agentLine = useAgentLine(target, sessionAgent ?? (target.isNew && pick?.kind === "orbita" ? agentInfoOf(pick.choice.providerId, pick.choice.modelId, usable) : undefined));
  return (
    <RemoteAgentLineContext.Provider value={agentLine}>
    <RemoteAuthorsContext.Provider value={authors}>
      <ForeignTranscriptContext.Provider value={foreign}>
        <MirrorCopyContext.Provider value={copy}>
          <UnansweredCallsContext.Provider value={unanswered}>
            {comments.wrap(<ChatView session={session} remote={spec} bareHeader scrollToEnd />)}
            <CommentStatusCard status={comments.status} />
          </UnansweredCallsContext.Provider>
        </MirrorCopyContext.Provider>
      </ForeignTranscriptContext.Provider>
    </RemoteAuthorsContext.Provider>
    </RemoteAgentLineContext.Provider>
  );
}

function agentInfoOf(providerId: string, modelId: string, providers: readonly ProviderDto[]): RemoteAgentInfo {
  const provider = providers.find((candidate) => candidate.id === providerId);
  return {
    provider: { id: providerId, name: provider?.displayName ?? providerId, ...(provider?.kind === undefined ? {} : { kind: provider.kind }) },
    modelId,
  };
}

/** 模型行后面的「我的服务 / 谁的服务」 */
function useAgentLine(target: RemoteChatTarget, agent: RemoteAgentInfo | undefined): RemoteAgentLine | null {
  const t = useT();
  const owner = othersSessionOf(target);
  const providerId = agent?.provider.id;
  const providerName = agent?.provider.name;
  const kind = agent?.provider.kind;
  return useMemo(() => {
    if (providerId === undefined || providerName === undefined) return null;
    const service = owner === null ? t.remoteAgent.myService : owner.kind === "person" ? t.remoteAgent.ownerService(owner.name) : t.remoteChat.ownerTitleUnsigned;
    return { service, kind: kind ?? null, providerName };
  }, [providerId, providerName, kind, owner, t]);
}

function InstallLine(props: { host: string; state: RunnerInstallState | null }) {
  const t = useT();
  const { state } = props;
  if (!showsInstallLine(state)) return null;
  const text =
    state.phase === "uploading"
      ? t.remoteAgent.installing.uploading(props.host, installPercent(state) ?? 0)
      : state.phase === "verifying"
        ? t.remoteAgent.installing.verifying(props.host)
        : state.phase === "local"
          ? t.remoteAgent.installing.local
          : t.remoteAgent.installing.preparing(props.host);
  return (
    <Notice icon="arrow-up">
      {text}
    </Notice>
  );
}

/** 别人的会话在右栏只读打开，没有输入框；标题由 Drawer 的顶部胶囊给 */
export function RemoteReader(props: {
  base: ChatSession;
  target: RemoteChatTarget;
  onOpenCloudSettings: () => void;
  /** 快照里找得到这条会话才有 */
  comments: CommentsBinding | null;
}) {
  const t = useT();
  const { target } = props;
  const [data, setData] = useState<RemoteChatData>(EMPTY_REMOTE_CHAT);
  const [watchNonce, setWatchNonce] = useState(0);
  const mirror = target.mirror;
  const mirrorLink = mirror?.linkId;
  const ref = useMemo(
    () => ({ host: target.host, dir: target.dir, sessionId: target.sessionId, ...(mirrorLink === undefined ? {} : { mirror: { linkId: mirrorLink } }) }),
    [target.host, target.dir, target.sessionId, mirrorLink],
  );
  useEffect(() => api.remote.watch(ref, (update) => setData((current) => mergeRemoteRead(current, update.result))), [ref, watchNonce]);
  const foreign = useMemo<ForeignTranscript>(
    () => (mirror === undefined ? { kind: "cloud", host: target.host } : { kind: "mirror", owner: mirror.owner, mine: mirror.mine }),
    [mirror, target.host],
  );
  const split = useMemo(() => splitRecords(data.records), [data.records]);
  const transcript = useMemo(
    () => transcriptWithPartial(split.items, data.partial, data.turn?.startedAt ?? null),
    [split.items, data.partial, data.turn],
  );
  const session = useMemo(
    () => remoteSession(props.base, target, transcript, split, data.turn !== null, data.loading, "", noop),
    [props.base, target, transcript, split, data.turn, data.loading],
  );
  const commentSource = useCloudCommentSource(props.comments);
  const comments = useTranscriptComments({ source: commentSource, transcript, onHandToAgent: null, focus: props.comments?.focus ?? null });
  const focus = target.focus;
  const passageJump = useMemo(
    () =>
      focus?.kind === "passage"
        ? { sessionId: target.sessionId, role: focus.role, text: focus.text, token: focus.token, ...(focus.turn === undefined ? {} : { turn: focus.turn }) }
        : null,
    [focus, target.sessionId],
  );
  const spec: RemoteComposerSpec = {
    placeholder: "",
    disabled: true,
    running: false,
    onSend: noop,
    onStop: noop,
    onRefusedRef: noop,
    selfRef: target.cloudRef ?? null,
    bar: null,
    notices: (
      <>
        <RemoteNotices
          mirror={mirror}
          foreign={foreign}
          t={t}
          host={target.host}
          data={data}
          problem={null}
          failedChoice={null}
          undelivered={null}
          onRetry={() => setWatchNonce((n) => n + 1)}
          onResend={noop}
          onOpenCloudSettings={props.onOpenCloudSettings}
        />
      </>
    ),
  };
  const copy = useMemo<MirrorCopy | null>(
    () => (mirrorLink === undefined ? null : { host: target.host, dir: target.dir, linkId: mirrorLink }),
    [mirrorLink, target.host, target.dir],
  );
  const authors = useMemo(() => ({ authors: data.authors, me: target.me, host: target.host }), [data.authors, target.me, target.host]);
  const unanswered = remoteUnansweredCalls(data, mirror !== undefined ? "mirror" : "others");
  const agentLine = useAgentLine(target, target.agent);
  return (
    <RemoteAgentLineContext.Provider value={agentLine}>
    <RemoteAuthorsContext.Provider value={authors}>
      <ForeignTranscriptContext.Provider value={foreign}>
        <MirrorCopyContext.Provider value={copy}>
          <UnansweredCallsContext.Provider value={unanswered}>
            <div className="comment-reader-host">
              {comments.wrap(<ChatView session={session} remote={spec} hideComposer bareHeader scrollToEnd excerptJump={passageJump} />)}
              <CommentStatusCard status={comments.status} />
            </div>
          </UnansweredCallsContext.Provider>
        </MirrorCopyContext.Provider>
      </ForeignTranscriptContext.Provider>
    </RemoteAuthorsContext.Provider>
    </RemoteAgentLineContext.Provider>
  );
}

/**
 * 远程会话的记录不在本机：回退、分叉、改名、引用、附件都换成空操作。
 * readOnly 置 true 让 ChatView 不给「回到这里」等入口；输入区由 remote 说明接管，不受它影响。
 */
function remoteSession(
  base: ChatSession,
  target: RemoteChatTarget,
  records: readonly TranscriptItem[],
  split: SplitRecords,
  running: boolean,
  loading: boolean,
  draft: string,
  setDraft: (value: string) => void,
): ChatSession {
  const phase = running ? "turn" : "idle";
  return {
    ...base,
    sessionId: target.sessionId,
    opened: null,
    transcript: records,
    hasMoreHistory: false,
    loadingOlder: false,
    olderPages: 0,
    loadOlder: noop,
    compactions: split.compactions,
    compactionCount: split.compactions.length,
    marks: split.marks,
    phase,
    retry: null,
    turnError: null,
    stats: null,
    phaseOf: (id) => (id === target.sessionId ? phase : base.phaseOf(id)),
    turnErrorOf: (id) => (id === target.sessionId ? null : base.turnErrorOf(id)),
    planAwaitingOf: (id) => (id === target.sessionId ? false : base.planAwaitingOf(id)),
    entryOf: (id) => (id === target.sessionId ? undefined : base.entryOf(id)),
    error: null,
    draft,
    setDraft,
    attachments: [],
    files: [],
    pasted: [],
    quotes: [],
    addQuote: noop,
    addQuotes: () => [],
    removeQuote: noop,
    setQuoteNote: noop,
    appendTaskRef: noop,
    appendLinkedRef: noop,
    attachFileRef: noop,
    cwd: null,
    workspaceId: null,
    loadingHistory: loading,
    readOnly: true,
    inConversation: true,
    renameSession: noop,
    branchFrom: noop,
    fileTurns: split.fileTurns,
    reverts: split.reverts,
    undos: split.undos,
    revertToMessage: noop,
    revertDialog: null,
    revertBusy: false,
    undoTurn: noop,
    undoDialog: null,
    undoBusy: false,
    send: noop,
    sendInto: noop,
    sendText: noop,
    stop: noop,
    queued: [],
    sendQueuedNow: noop,
    withdrawQueued: noop,
    moveQueuedTo: noop,
    estopAt: null,
    intentRecalls: [],
    intentRun: null,
    intentAsk: null,
    computerUseConsentAsk: null,
    // 撤销授权、粘贴块只该作用于本机会话
    revokeComputerUseConsent: noop,
    addPasteBlock: () => -1,
    pendingEcho: null,
  };
}

function RemoteBar(props: {
  host: string;
  workspace: string;
  fixture: boolean;
  foreign: ForeignTranscript;
  /** 0 不画 */
  notesAbout: number;
  onOpenNotes: () => void;
  /** null = 不出（只读的会话） */
  choice: { value: RemoteChoice; onChange: (next: RemoteChoice) => void } | null;
  engine: EngineChooser | null;
  /** 已开的会话由 Orbita 跑（只读时没有引擎芯片，标记要自己说清） */
  agentSession: boolean;
}) {
  const t = useT();
  const agentPicked = props.engine === null ? props.agentSession : props.engine.pick?.kind === "orbita";
  return (
    <span className="remote-bar">
      {props.foreign.kind === "mirror" ? (
        <span className="remote-marker" title={t.remoteMirror.barTip(props.workspace, props.host)}>
          <Icon name="monitor" size={12} />
          <span className="remote-marker-label">{t.remoteMirror.barMarker(foreignWhere(props.foreign, t))}</span>
        </span>
      ) : (
        <span className="remote-marker" title={agentPicked ? t.remoteAgent.markerTip(props.workspace, props.host) : t.remoteChat.markerTip(props.workspace, props.host)}>
          <Icon name="server" size={12} />
          <span className="remote-marker-label">{agentPicked || props.engine !== null ? props.host : t.remoteChat.marker(props.host)}</span>
        </span>
      )}
      {props.engine !== null && <EngineChoosers host={props.host} engine={props.engine} />}
      {props.choice !== null && !agentPicked && <RemoteChoosers host={props.host} value={props.choice.value} onChange={props.choice.onChange} />}
      {props.notesAbout > 0 && (
        // 整句放在提示里：工具条窄，一句话会挤掉主机标记
        <button
          type="button"
          className="remote-marker remote-notes-marker"
          title={t.notes.aboutIndicator(props.notesAbout)}
          aria-label={t.notes.aboutIndicator(props.notesAbout)}
          onClick={props.onOpenNotes}
        >
          <Icon name="message-square" size={13} strokeWidth={1.8} />
          {props.notesAbout}
        </button>
      )}
      {props.fixture && (
        <span className="remote-fixture" title={t.remoteChat.fixtureTip}>
          {t.remoteChat.fixture}
        </span>
      )}
    </span>
  );
}

interface EngineChooser {
  /** null = 什么都发不了 */
  pick: RemoteEnginePick | null;
  plan: RemotePickerPlan;
  providers: readonly ProviderDto[];
  catalog: readonly BuiltinProvider[];
  onPick: (next: RemoteEnginePick) => void;
  starred: readonly ModelPair[];
  onToggleStar: (pair: ModelPair) => void;
}

/**
 * 一个菜单里选引擎与模型，分两节：「<电脑> 上的」Claude Code 占满卡片宽，「我的服务」在左栏旁（与本机同一份卡片、名字与头像）。
 * 用不了的服务与「这条会话换不成 Claude Code」在菜单底下说一句。没得选时只是个标记。选了我的服务，旁边是它的思考档
 */
function EngineChoosers(props: { host: string; engine: EngineChooser }) {
  const t = useT();
  const { pick, plan, providers, catalog } = props.engine;
  const listed = useMemo(() => providers.filter((provider) => plan.providerIds.includes(provider.id)), [providers, plan.providerIds]);
  const agent = pick?.kind === "orbita" ? pick.choice : null;
  const notes = [
    plan.withheld === null ? null : plan.withheld === "local" || plan.withheld === "no-runner" ? t.remoteAgent.withheld[plan.withheld](props.host) : t.remoteAgent.withheld[plan.withheld],
    plan.lockedTo === "orbita" ? t.remoteAgent.locked : null,
  ].filter((note): note is string => note !== null);
  const parts = agent === null ? null : modelChipParts(listed, catalog, { providerId: agent.providerId, modelId: agent.modelId });
  const supported =
    agent === null
      ? null
      : modelThinkingLevels(
          agent.modelId,
          catalog,
          null,
          modelPreferenceById(listed, agent.providerId),
          declaredThinkingLevels(listed, agent.providerId, agent.modelId),
        );
  const thinkingItems: MenuItem[] =
    agent === null
      ? []
      : (supported ?? THINKING_LEVELS).map((level): MenuItem => ({
          id: level,
          label: t.thinkingLevel(level, agent.modelId),
          checked: agent.thinkingLevel === level,
          disabled: supported !== null && !supported.includes(level),
          onSelect: () => props.engine.onPick({ kind: "orbita", choice: { ...agent, thinkingLevel: level } }),
        }));
  if (listed.length === 0 && !plan.claudeCode) return null;
  const models = enabledProviders(listed).reduce((sum, provider) => sum + provider.models.declared.length, 0);
  const menu = (mine: readonly MenuItem[]) =>
    linkedEngineMenu({
      plan,
      host: props.host,
      words: t.remoteAgent,
      claudeCodeChecked: pick?.kind === "claude-code",
      onClaudeCode: () => props.engine.onPick({ kind: "claude-code" }),
      claudeCodeAvatar: (
        <span className="model-avatar" aria-hidden="true" style={{ width: 32, height: 32 }}>
          <Icon name="terminal" size={18} strokeWidth={1.8} />
        </span>
      ),
      mine,
    });
  const label = agent === null ? t.remoteAgent.claudeCode : (parts?.name ?? agent.modelId);
  return (
    <>
      {!engineIsMenu(plan, models) ? (
        <span className="remote-marker remote-engine-marker">
          {parts?.avatar}
          <span className="remote-marker-label">{label}</span>
        </span>
      ) : (
      <ModelPickerMenu
        t={t}
        providers={listed}
        catalog={catalog}
        selected={agent === null ? null : { providerId: agent.providerId, modelId: agent.modelId }}
        starred={props.engine.starred}
        onToggleStar={props.engine.onToggleStar}
        onSelect={(providerId, modelId) =>
          props.engine.onPick({ kind: "orbita", choice: { providerId, modelId, thinkingLevel: agent?.thinkingLevel ?? "medium" } })
        }
        head={menu([]).there}
        arrange={(rows) => menu(rows).mine}
        placement="above"
        footer={notes.length === 0 ? undefined : () => <div className="remote-engine-notes">{notes.map((note) => <p key={note}>{note}</p>)}</div>}
        trigger={({ open, toggle }) => (
          <Chip
            active={open}
            title={parts === null ? t.remoteAgent.modelTip(props.host) : `${parts.name} · ${parts.detail}\n${t.remoteAgent.modelTip(props.host)}`}
            onClick={toggle}
            chevron
            leading={parts?.avatar}
            className="chip-model remote-choice"
          >
            {label}
          </Chip>
        )}
      />
      )}
      {agent !== null && (
        <Menu
          items={thinkingItems}
          placement="above"
          panelMinWidth={112}
          trigger={({ open, toggle }) => (
            <Chip active={open} fixedWidth={84} title={t.chat.thinkingTip} onClick={toggle} chevron className="chip-think remote-choice">
              {t.thinkingLevel(agent.thinkingLevel, agent.modelId)}
            </Chip>
          )}
        />
      )}
    </>
  );
}

/** 第一项是这台互联电脑的默认（什么都不传） */
function RemoteChoosers(props: { host: string; value: RemoteChoice; onChange: (next: RemoteChoice) => void }) {
  const t = useT();
  const { value } = props;
  const modelItems: MenuItem[] = [
    { id: "default", label: t.remoteChat.modelMenuDefault(props.host), checked: value.model === null, onSelect: () => props.onChange({ ...value, model: null }) },
    ...REMOTE_MODEL_ALIASES.map((alias): MenuItem => ({
      id: alias,
      label: alias,
      checked: value.model === alias,
      onSelect: () => props.onChange({ ...value, model: alias }),
    })),
  ];
  // 手改过的完整型号名不在别名表里：照样列出来、勾上，不假装是默认
  if (value.model !== null && !(REMOTE_MODEL_ALIASES as readonly string[]).includes(value.model)) {
    modelItems.push({ id: value.model, label: value.model, checked: true, onSelect: () => undefined });
  }
  const effortItems: MenuItem[] = [
    { id: "default", label: t.remoteChat.modelMenuDefault(props.host), checked: value.effort === null, onSelect: () => props.onChange({ ...value, effort: null }) },
    ...REMOTE_EFFORTS.map((level): MenuItem => ({
      id: level,
      label: t.thinkingLevel(level, null),
      checked: value.effort === level,
      onSelect: () => props.onChange({ ...value, effort: level }),
    })),
  ];
  return (
    <>
      <Menu
        items={modelItems}
        placement="above"
        panelMinWidth={160}
        trigger={({ open, toggle }) => (
          <Chip active={open} title={t.remoteChat.modelTip(props.host)} onClick={toggle} chevron className="chip-model remote-choice">
            {value.model ?? t.remoteChat.modelDefault}
          </Chip>
        )}
      />
      <Menu
        items={effortItems}
        placement="above"
        panelMinWidth={112}
        trigger={({ open, toggle }) => (
          <Chip active={open} fixedWidth={84} title={t.remoteChat.effortTip} onClick={toggle} chevron className="chip-think remote-choice">
            {value.effort === null ? t.remoteChat.effortDefault : t.thinkingLevel(value.effort, null)}
          </Chip>
        )}
      />
    </>
  );
}

/** 原话是 ssh / Claude Code 给的，照原样给人看 */
function DetailNotice(props: { tone?: "bad"; icon?: "lock" | "info" | "user"; text: string; detail: string; exit?: { label: string; onClick: () => void } }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Notice tone={props.tone} icon={props.icon} exit={props.exit}>
        {props.text}
        {props.detail !== "" && (
          <button type="button" className="notice-exit" onClick={() => setOpen((v) => !v)}>
            {open ? t.remoteChat.hideDetail : t.remoteChat.showDetail}
          </button>
        )}
      </Notice>
      {open && <pre className="remote-detail">{props.detail}</pre>}
    </>
  );
}

function RemoteNotices(props: {
  mirror: RemoteChatMirror | undefined;
  foreign: ForeignTranscript;
  t: Messages;
  host: string;
  data: RemoteChatData;
  problem: ActionProblem | null;
  /** 失败那一轮选过的非默认模型 / 思考档，可能是失败的原因；null = 没选过 */
  failedChoice: RemoteChoice | null;
  /** putBack = null 表示已经放回输入框 */
  undelivered: { putBack: (() => void) | null } | null;
  onRetry: () => void;
  /** 放执行器失败后再发一次（草稿还在） */
  onResend: () => void;
  onOpenCloudSettings: () => void;
}) {
  const { t, data, problem } = props;
  const supply = useRunnerSupply(api.remote.runnerSupply);
  const gone = hostGone(useContext(RemoteRefsContext)?.snapshot ?? null, props.host);
  const failure = data.failure;
  const noLogin = problem !== null && problem.kind === "send" && problem.failure === "no-login";
  const noName = problem !== null && problem.kind === "send" && problem.failure === "no-name";
  const authDetail = noLogin
    ? problem.detail
    : data.turn === null && data.turnFailure !== null && data.turnFailure.code === "auth"
      ? data.turnFailure.detail
      : null;
  if (props.mirror !== undefined) {
    return (
      <MirrorNotices
        t={t}
        host={props.host}
        mirror={props.mirror}
        foreign={props.foreign}
        data={data}
        onRetry={props.onRetry}
      />
    );
  }
  return (
    <>
      {failure === null && data.cachedAt !== null && <Notice icon="info">{t.remoteChat.checkingCloud(props.host)}</Notice>}
      {failure !== null && (
        <DetailNotice
          tone="bad"
          text={
            failure.failure === "offline"
              ? gone
                ? t.remoteChat.hostGone(props.host)
                : offlineText(t, props.host, data)
              : failure.failure === "missing"
                ? t.remoteChat.missing(props.host)
                : t.remoteChat.unreadable
          }
          detail={failure.detail}
          exit={{ label: t.remoteChat.retry, onClick: props.onRetry }}
        />
      )}
      {/* 输入框不因此停用：草稿留着，修好登录直接重发 */}
      {authDetail !== null && (
        <DetailNotice
          tone="bad"
          icon="lock"
          // no-login = 发之前就知道登录过期了；turnAuth = 回合以认证失败结束，没登录和过期都可能
          text={noLogin ? t.remoteChat.sendLoginExpired(props.host) : t.remoteChat.turnAuth(props.host)}
          detail={authDetail}
          exit={{ label: t.remoteChat.openCloudSettings, onClick: props.onOpenCloudSettings }}
        />
      )}
      {/* 侧栏本来就不让没起名的人进来，这里接住名册被清过等少见情况 */}
      {noName && (
        <DetailNotice
          tone="bad"
          icon="user"
          text={t.remoteChat.sendNoName(props.host)}
          detail={problem.detail}
          exit={{ label: t.remoteChat.openCloudSettings, onClick: props.onOpenCloudSettings }}
        />
      )}
      {data.turn === null && data.turnFailure !== null && data.turnFailure.code === "runner" && (
        <DetailNotice tone="bad" text={t.remoteAgent.turnRunner(props.host)} detail={data.turnFailure.detail} />
      )}
      {data.turn === null && data.turnFailure !== null && data.turnFailure.code === "failed" && (
        <DetailNotice
          tone="bad"
          text={
            props.failedChoice === null
              ? t.remoteChat.turnFailed
              : `${t.remoteChat.turnFailed}${t.remoteChat.turnFailedChoice(
                  [props.failedChoice.model, props.failedChoice.effort === null ? null : t.thinkingLevel(props.failedChoice.effort, null)]
                    .filter((part): part is string => part !== null)
                    .join(" · "),
                  props.host,
                )}`
          }
          detail={data.turnFailure.detail}
        />
      )}
      {/* 这一轮结束了、会话里始终没有它：这句不丢，上面照旧画着，可以放回输入框 */}
      {props.undelivered !== null && (
        <Notice
          icon="info"
          exit={props.undelivered.putBack === null ? undefined : { label: t.remoteChat.echoPutBack, onClick: props.undelivered.putBack }}
        >
          {props.undelivered.putBack === null ? t.remoteChat.echoUndeliveredBack(props.host) : t.remoteChat.echoUndelivered(props.host)}
        </Notice>
      )}
      {/* 半截回复留在上面，这里说清它没进互联电脑上的会话 */}
      {data.turn === null && data.partial?.stopped === true && <Notice icon="square">{t.remoteChat.partialStopped}</Notice>}
      {problem !== null &&
        !noLogin &&
        !noName &&
        (problem.kind === "busy" ? (
          <Notice tone="bad">{problem.by === null ? t.remoteChat.sendBusyAnon : t.remoteChat.sendBusy(problem.by.name)}</Notice>
        ) : problem.kind === "stop" ? (
          <Notice tone="bad">{t.remoteChat.stopFailed(problem.detail)}</Notice>
        ) : problem.install !== undefined ? (
          <DetailNotice
            tone="bad"
            text={devBuildFailure(problem.install, supply) ? t.remoteAgent.installFailedDev[problem.install](RUNNER_BUILD_COMMAND) : t.remoteAgent.installFailed[problem.install](props.host)}
            detail={problem.detail}
            exit={{ label: t.remoteChat.retry, onClick: props.onResend }}
          />
        ) : problem.failure === "engine" || problem.failure === "provider" || problem.failure === "old-helper" ? (
          <DetailNotice
            tone="bad"
            text={
              problem.failure === "engine"
                ? t.remoteAgent.sendEngine
                : problem.failure === "provider"
                  ? t.remoteAgent.sendProvider
                  : t.remoteAgent.sendOldHelper(props.host)
            }
            detail={problem.detail}
          />
        ) : (
          <DetailNotice
            tone="bad"
            text={
              problem.failure === "offline"
                ? gone
                  ? t.remoteChat.hostGone(props.host)
                  : t.remoteChat.sendOffline(props.host)
                : problem.failure === "spawn"
                  ? t.remoteChat.sendSpawn
                  : t.remoteChat.sendUnknown(props.host)
            }
            detail={problem.detail}
          />
        ))}
    </>
  );
}

/** 读失败时记录照留（mergeRemoteRead），所以这些都只是说明，不清屏 */
function MirrorNotices(props: {
  t: Messages;
  host: string;
  mirror: RemoteChatMirror;
  foreign: ForeignTranscript;
  data: RemoteChatData;
  onRetry: () => void;
}) {
  const { t, mirror, data } = props;
  const where = foreignWhere(props.foreign, t);
  const failure = data.failure;
  const state = data.mirror ?? { syncedAt: mirror.syncedAt, ownerOnline: mirror.ownerOnline };
  const who = mirror.mine ? t.remoteMirror.whoMine : (mirror.owner ?? t.remoteMirror.whoUnknown);
  const gone = failure !== null && failure.failure === "missing";
  const unsupported = !mirror.readable || (failure !== null && failure.failure === "unsupported-format");
  return (
    <>
      {failure === null && data.cachedAt !== null && <Notice icon="info">{t.remoteChat.checkingCloud(props.host)}</Notice>}
      {gone ? (
        <Notice icon="info">{t.remoteMirror.noLongerShared}</Notice>
      ) : unsupported ? (
        <Notice icon="info">{t.remoteMirror.unsupported}</Notice>
      ) : (
        failure !== null && (
          <DetailNotice
            tone="bad"
            text={failure.failure === "offline" ? offlineText(t, props.host, data) : t.remoteChat.unreadable}
            detail={failure.detail}
            exit={{ label: t.remoteChat.retry, onClick: props.onRetry }}
          />
        )
      )}
      {/* 连不上互联电脑时看不到主人在不在线，上面那句已经说了连不上 */}
      {!gone && !unsupported && !state.ownerOnline && failure?.failure !== "offline" && <Notice icon="info">{t.remoteMirror.ownerOffline(who, relativeTime(state.syncedAt, t))}</Notice>}
      {mirror.mine && <Notice icon="lock">{t.remoteMirror.readOnly(where)}</Notice>}
    </>
  );
}

/** 本机工作目录的面板和这条会话无关，显示本机内容会误导，换成一句说明 */
export function RemoteLocalPanelNote(props: {
  host: string;
  kind: "files" | "review" | "context" | "docs" | "slides";
  mirror: RemoteChatMirror | undefined;
}) {
  const t = useT();
  const what = props.kind === "docs" || props.kind === "slides" ? t.remoteChat.localPanelKind.files : t.remoteChat.localPanelKind[props.kind];
  if (props.mirror !== undefined) {
    const where = foreignWhere({ kind: "mirror", owner: props.mirror.owner, mine: props.mirror.mine }, t);
    return (
      <div style={{ padding: "var(--space-3)" }}>
        <PanelEmpty icon="monitor" hint={t.remoteMirror.localPanelHint}>
          {t.remoteMirror.localPanel(where, what)}
        </PanelEmpty>
      </div>
    );
  }
  return (
    <div style={{ padding: "var(--space-3)" }}>
      <PanelEmpty icon="server" hint={props.kind === "files" ? undefined : t.remoteChat.localPanelHint(props.host)}>
        {t.remoteChat.localPanel(props.host, what)}
      </PanelEmpty>
    </div>
  );
}
