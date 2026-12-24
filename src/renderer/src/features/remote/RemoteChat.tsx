/**
 * 远程会话的对话区：共享工作区里互联电脑上的一条 Claude Code 会话。我的在主对话区打开（RemoteChat），
 * 别人的在右栏当一份只读的文件看（RemoteReader，住辅助对话的标签里）。
 *
 * **不另写一套消息列表**：把读到的记录装进一个 ChatSession 形状（本地会话那一份的副本，往来记录、运行态、
 * 草稿换成远程的，凡是会碰本地会话的动作一律换成空操作），交给同一个 ChatView 渲染——消息、工具行、
 * Markdown、运行中的样子和本地会话逐像素同一套。ChatView 只多认一个 `remote` 输入区说明（RemoteComposerSpec）：
 * 不走本地模型、不出附件与语音、提示行换成远程自己的。
 *
 * 规矩（2026-12-05 主会话定，2026-12-19 收紧）：
 * - 只有开会话的人能接着聊：别人的、未署名的会话在右栏照样看记录、跟着实时输出，没有输入框、没有停；
 *   主进程也拒发话 / 停。我的会话（含我在另一台电脑上开的，同一个身份）照常发、停。
 * - 输入框不收会话引用（本机任务、互联电脑上的会话）：那边的智能体读不了别的会话，拖进来什么都不插，说一句为什么。
 * - 一条会话同一时间只跑一轮：我的会话有一轮在跑是正常的运行态 + 停（我另一台电脑发的也一样）。这一版不排队。
 * - 别人发的话在气泡上方标名字；经 Orca / 命令行发的没有署名，不标。
 * - 互联电脑上的 Claude Code 免确认执行：输入框底栏常驻一句「发出去直接执行」。
 * - 新开：客户端生成 UUID，第一句话发出去才在互联电脑上建会话。
 *
 * 镜像会话（target.mirror：某人本机会话经互联电脑同步来的只读副本，2026-12-19）同一个组件：
 * - 「看得见取决于记录在哪，能不能动取决于它在哪跑」：主进程拒发话 / 停；别人的副本同上开在右栏，
 *   我另一台电脑上的副本仍是停用的输入框并写明原因；
 * - 副本里是 Orbita 自己的记录（界碑、通道标记、文件账三件都在，回退已折叠）：按本地会话同一份 splitRecords 分槽；
 * - 主人不在线时写明「这里是多久前同步到的」；不再共享 / 格式看不了各有一句，不是错误循环（主进程已停止追问）。
 * 两种远程会话都提供 ForeignTranscriptContext：记录里的路径是别的机器上的，对话区里按路径开本机文件的入口一律换成说明。
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteAuthor, RemoteSendFailure } from "@shared/remote-sessions";
import { REMOTE_EFFORTS } from "../../../../shared/remote-sessions.ts";
import { api } from "../../api";
import { Chip } from "../../shell/Chip";
import { Icon } from "../../shell/Icon";
import { Menu, type MenuItem } from "../../shell/Menu";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { ChatView, Notice, type RemoteComposerSpec } from "../chat/ChatView";
import { ForeignTranscriptContext, foreignWhere, type ForeignTranscript } from "../chat/foreign-transcript.tsx";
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
  offlineText,
  remoteChoosable,
  remoteComposerState,
  remoteUnansweredCalls,
  transcriptWithPartial,
  type RemoteChatData,
  type RemoteChatMirror,
  type RemoteChatTarget,
} from "./remote-chat.ts";
import { appendDraft } from "./comments.ts";
import { useTranscriptComments, type CommentsBinding } from "./TranscriptComments.tsx";
import "../settings/providers-view.css";

/** 发话 / 停没成功时，输入框上方那一行要说的 */
type ActionProblem =
  | { kind: "busy"; by: RemoteAuthor | null }
  | { kind: "send"; failure: RemoteSendFailure; detail: string }
  | { kind: "stop"; detail: string };

const noop = (): void => {};

export function RemoteChat(props: {
  /** 本地会话那一份：只借它的「会话列表 / 工作区 / 目录」等只读背景，往来记录全换成远程的 */
  base: ChatSession;
  target: RemoteChatTarget;
  /** 新开的会话第一句发出去之后：调用方把 isNew 翻掉（侧栏高亮、胶囊标题跟着变） */
  onCreated: () => void;
  /** 登录不可用时的出口：去设置 › 互联 */
  onOpenCloudSettings: () => void;
  /** 我自己的会话里有几条关于它的 open 留言（工具条上一个小标记，点开留言视图只看关于它的） */
  notes: {
    aboutCount: number;
    onOpenAbout: () => void;
  };
  /** 这条会话上的意见（快照里找得到它才有）；我的会话里写给我的可以交给智能体 */
  comments: CommentsBinding | null;
}) {
  const t = useT();
  const { target } = props;
  const [data, setData] = useState<RemoteChatData>(target.isNew ? { ...EMPTY_REMOTE_CHAT, loading: false } : EMPTY_REMOTE_CHAT);
  // 「从这条留言开个任务」：新开的会话带着预填的文字进来，不发，发不发由人定
  const [draft, setDraftState] = useState(target.initialDraft ?? "");
  /** 刚把一条会话引用拖到了输入框上：说一句这里为什么不收；改了草稿就收起 */
  const [refused, setRefused] = useState(false);
  const setDraft = useCallback((next: string | ((current: string) => string)) => {
    setDraftState(next);
    setRefused(false);
  }, []);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<ActionProblem | null>(null);
  /** 「重试」：重新看一次（订阅即推全量） */
  const [watchNonce, setWatchNonce] = useState(0);
  const mirrorLink = target.mirror?.linkId;
  const ref = useMemo(
    () => ({ host: target.host, dir: target.dir, sessionId: target.sessionId, ...(mirrorLink === undefined ? {} : { mirror: { linkId: mirrorLink } }) }),
    [target.host, target.dir, target.sessionId, mirrorLink],
  );
  const mirror = target.mirror;
  // 模型与思考档（remote-choice.ts）：只有我自己的会话能发话，也只有它出这两个选择；按互联电脑 + 共享工作区记在这台电脑上
  const choosable = remoteChoosable(target);
  const [choice, setChoiceState] = useState<RemoteChoice>(() => remoteChoiceOf(target.host, target.dir));
  useEffect(() => setChoiceState(remoteChoiceOf(target.host, target.dir)), [target.host, target.dir]);
  const choose = (next: RemoteChoice): void => {
    setRemoteChoice(target.host, target.dir, next);
    setChoiceState(next);
  };
  const foreign = useMemo<ForeignTranscript>(
    () => (mirror === undefined ? { kind: "cloud", host: target.host } : { kind: "mirror", owner: mirror.owner, mine: mirror.mine }),
    [mirror, target.host],
  );

  // 看着这条会话：订阅即推一份全量，之后有新增才推；切走 / 卸载退订（主进程没人看就不轮询）
  useEffect(() => {
    if (target.isNew) return;
    return api.remote.watch(ref, (update) => setData((current) => mergeRemoteRead(current, update.result)));
  }, [ref, target.isNew, watchNonce]);

  // 刚发出去、还没落进互联电脑记录的那句（remote-echo.ts）：按会话记在模块里，离开再回来还在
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
    // 一直没看到它在跑：过了宽限重算一次（期间可能一次推送都没有）
    if (echoNow === "pending" && !echo.seenRunning) {
      const timer = setTimeout(rerender, Math.max(0, echo.sentAt + ECHO_GRACE_MS - Date.now()) + 50);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [echo, echoNow, data, ref]);
  const dataRef = useRef(data);
  dataRef.current = data;
  // 没送达的那句：输入框空着就自动放回去（这次打开里放过一次就不再放，免得删掉又冒出来）；不空就给一个「放回输入框」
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
  // 运行态：互联电脑说的为准；还没说就用发话回的回合 id（停止键马上能用）
  const shown = useMemo(() => {
    const turnNow = turnWithEcho(data, echo, echoNow);
    return turnNow === data.turn ? data : { ...data, turn: turnNow };
  }, [data, echo, echoNow]);

  const composerState = remoteComposerState(shown, mirror !== undefined || target.notMine !== undefined);
  // 在跑的这一轮：我的（能停）或别人会话里的（只画运行态）
  const turn = composerState.kind === "mine" || composerState.kind === "read-only" ? composerState.turn : null;

  const send = (): void => {
    const text = draft.trim();
    if (text === "" || sending) return;
    setSending(true);
    setProblem(null);
    void api.remote
      .send({ ...ref, isNew: target.isNew, text, ...choiceArgs(choice) })
      .then((result) => {
        if (result.started) {
          noteSentChoice(ref, result.turnId, choice);
          // 这句马上画在对话最后，直到互联电脑的记录里有了它（不先消失再出现）
          setEcho(startEcho(dataRef.current, { turnId: result.turnId, text }, Date.now()));
          setDraft("");
          if (target.isNew) props.onCreated();
          // 回合起来了：立刻重看一次，不等下一拍轮询（我的消息与运行态马上出现）
          setWatchNonce((n) => n + 1);
        } else if ("busy" in result) setProblem({ kind: "busy", by: result.busy });
        else setProblem({ kind: "send", failure: result.failure, detail: result.detail });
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
        // 停的是刚发出去、还没落进记录的那一轮：停了 / 本来就没在跑，运行态马上收起，下一次读说没送达就不等宽限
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

  // 记录分槽（往来消息 / 界碑 / 通道标记 / 文件账三件），与本地会话同一份分法；Claude Code 会话只有往来消息
  const split = useMemo(() => splitRecords(data.records), [data.records]);
  // 正在写的那段（partial）装成最后一条 streaming 的 assistant，走本地流式输出同一套渲染
  // 还没落进记录的那句排在正在写的回复之前（真记录落下来就在同一个位置换成它）
  const transcript = useMemo(
    () => transcriptWithPartial(itemsWithEcho(split.items, echo, echoNow), shown.partial, shown.turn?.startedAt ?? null),
    [split.items, echo, echoNow, shown.partial, shown.turn],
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
  const comments = useTranscriptComments({ binding: props.comments, transcript, onHandToAgent: handToAgent });

  const spec: RemoteComposerSpec = {
    // 只读（只剩我另一台电脑上的副本）：写明只读（为什么由上方那一行说）；我的回合在跑：占位字留空，由运行态与停止键说清——
    // 停用的输入框里写「发消息」是自相矛盾
    placeholder:
      composerState.kind === "read-only"
        ? t.remoteMirror.placeholder
        : composerState.kind === "mine"
          ? ""
          : target.isNew
            ? t.remoteChat.placeholderNew(target.host)
            : t.remoteChat.placeholder(target.workspaceName),
    disabled: composerState.kind !== "ready" || sending,
    // 发送键只在「我的回合」变成停止键（一次点击，同本地会话）；不是我的会话没有停
    running: composerState.kind === "mine",
    onSend: send,
    onStop: stop,
    bar: (
      <RemoteBar
        host={target.host}
        workspace={target.workspaceName}
        fixture={data.fixture || target.fixture}
        foreign={foreign}
        // 只在我自己的会话里出：镜像会话不在留言的范围里
        notesAbout={target.notMine === undefined && mirror === undefined && !target.isNew ? props.notes.aboutCount : 0}
        onOpenNotes={props.notes.onOpenAbout}
        choice={choosable ? { value: choice, onChange: choose } : null}
      />
    ),
    onRefusedRef: () => setRefused(true),
    selfRef: target.cloudRef ?? null,
    notices: (
      <>
      {refused && <Notice icon="info">{t.remoteChat.refuseRef(target.host)}</Notice>}
      {comments.notices}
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
        onOpenCloudSettings={props.onOpenCloudSettings}
      />
      </>
    ),
  };

  const authors = useMemo(() => ({ authors: data.authors, me: target.me, host: target.host }), [data.authors, target.me, target.host]);
  // 没等到结果的那几步怎么说：只有互联电脑这次确认过、没在跑的我自己的会话才是「被你打断」（remote-chat.ts）
  const unanswered = remoteUnansweredCalls(data, mirror !== undefined ? "mirror" : target.notMine !== undefined ? "others" : "mine");
  return (
    <RemoteAuthorsContext.Provider value={authors}>
      <ForeignTranscriptContext.Provider value={foreign}>
        <UnansweredCallsContext.Provider value={unanswered}>
          {comments.wrap(<ChatView session={session} remote={spec} bareHeader scrollToEnd />)}
        </UnansweredCallsContext.Provider>
      </ForeignTranscriptContext.Provider>
    </RemoteAuthorsContext.Provider>
  );
}

/**
 * 别人的会话（队友的、未署名的、队友共享来的副本）在右栏当一份只读的文件看：同一份读法（先出缓存、连不上的那几句、
 * 跟着实时输出），同一个 ChatView，只是没有输入框。标题在右栏的顶部胶囊里（Drawer 给，拖得动）
 */
export function RemoteReader(props: {
  base: ChatSession;
  target: RemoteChatTarget;
  onOpenCloudSettings: () => void;
  /** 这条会话上的意见与「引用到对话」（快照里找得到它才有） */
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
  const comments = useTranscriptComments({ binding: props.comments, transcript, onHandToAgent: null });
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
        {comments.notices}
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
          onOpenCloudSettings={props.onOpenCloudSettings}
        />
      </>
    ),
  };
  const authors = useMemo(() => ({ authors: data.authors, me: target.me, host: target.host }), [data.authors, target.me, target.host]);
  const unanswered = remoteUnansweredCalls(data, mirror !== undefined ? "mirror" : "others");
  return (
    <RemoteAuthorsContext.Provider value={authors}>
      <ForeignTranscriptContext.Provider value={foreign}>
        <UnansweredCallsContext.Provider value={unanswered}>
          {comments.wrap(<ChatView session={session} remote={spec} hideComposer bareHeader scrollToEnd excerptJump={passageJump} />)}
        </UnansweredCallsContext.Provider>
      </ForeignTranscriptContext.Provider>
    </RemoteAuthorsContext.Provider>
  );
}

/**
 * 远程会话装成 ChatSession：本地那一份打底（会话列表、工作区等只读背景），往来记录、运行态、草稿换成远程的；
 * 一切会改本地会话的动作换成空操作——远程会话的记录不在本机，回退、分叉、改名、引用、附件这一版都没有。
 * readOnly 置 true：ChatView 据此不给「回到这里」等入口；输入区由 remote 说明接管，不受它影响。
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
    removeQuote: noop,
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
    // 这条会话不是本机的：撤销授权、粘贴块都只该作用于本机会话
    revokeComputerUseConsent: noop,
    addPasteBlock: () => -1,
    pendingEcho: null,
  };
}

/**
 * 输入框底栏：固定的「Claude Code · 互联电脑名」（替换本地的模型芯片）、免确认的常驻说明、fixture 角标。
 * 镜像会话换成「只读 · 在 X 的电脑上运行」（没有免确认那一句：这里什么都不会执行）
 */
function RemoteBar(props: {
  host: string;
  workspace: string;
  fixture: boolean;
  foreign: ForeignTranscript;
  /** 关于这条会话的 open 留言有几条；0 不画 */
  notesAbout: number;
  onOpenNotes: () => void;
  /** 模型与思考档的选择；null = 不出（只读的会话：别人的、副本） */
  choice: { value: RemoteChoice; onChange: (next: RemoteChoice) => void } | null;
}) {
  const t = useT();
  return (
    <span className="remote-bar">
      {props.choice !== null && <RemoteChoosers host={props.host} value={props.choice.value} onChange={props.choice.onChange} />}
      {props.foreign.kind === "mirror" ? (
        <span className="remote-marker" title={t.remoteMirror.barTip(props.workspace, props.host)}>
          <Icon name="monitor" size={13} strokeWidth={1.8} />
          {t.remoteMirror.barMarker(foreignWhere(props.foreign, t))}
        </span>
      ) : (
        <>
          <span className="remote-marker" title={t.remoteChat.markerTip(props.workspace, props.host)}>
            <Icon name="server" size={13} strokeWidth={1.8} />
            {t.remoteChat.marker(props.host)}
          </span>
          <span className="remote-autoexec" title={t.remoteChat.autoExecTip(props.host)}>
            <Icon name="zap" size={12} strokeWidth={1.8} />
            {t.remoteChat.autoExec}
          </span>
        </>
      )}
      {props.notesAbout > 0 && (
        // 只画图标与数，整句放在提示里：工具条窄，一句话会挤掉主机标记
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

/**
 * 模型与思考档：同本地输入框底栏的模型芯片与思考档芯片（Chip + 朝上开的 Menu），选项是互联电脑上的 Claude Code 认的。
 * 第一项是「这台互联电脑的默认」（什么都不传）
 */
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
  // 记着的值不在别名表里（手改过的完整型号名）：照样列出来、勾上，不假装是默认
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
          <Chip active={open} title={t.remoteChat.effortTip} onClick={toggle} chevron className="chip-think remote-choice">
            {value.effort === null ? t.remoteChat.effortDefault : t.thinkingLevel(value.effort, null)}
          </Chip>
        )}
      />
    </>
  );
}

/** 一句可展开原话的出错行（原话是 ssh / Claude Code 给的，照原样给人看） */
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
  /** 镜像会话：只读的说明、主人不在线、不再共享、格式看不了 */
  mirror: RemoteChatMirror | undefined;
  foreign: ForeignTranscript;
  t: Messages;
  host: string;
  data: RemoteChatData;
  problem: ActionProblem | null;
  /** 失败的那一轮发的时候选过模型 / 思考档（不是默认）：失败那句后面说清楚可能是这个选择的问题；null = 没选过 */
  failedChoice: RemoteChoice | null;
  /** 刚发出去的那句没送达（remote-echo.ts）：putBack = null 表示已经放回输入框 */
  undelivered: { putBack: (() => void) | null } | null;
  onRetry: () => void;
  onOpenCloudSettings: () => void;
}) {
  const { t, data, problem } = props;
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
          text={failure.failure === "offline" ? offlineText(t, props.host, data) : failure.failure === "missing" ? t.remoteChat.missing(props.host) : t.remoteChat.unreadable}
          detail={failure.detail}
          exit={{ label: t.remoteChat.retry, onClick: props.onRetry }}
        />
      )}
      {/*
        登录不可用：上一回合以认证失败结束（turnFailure auth），或这一句因为互联电脑上的登录明确过期没起来（no-login）——
        同一处、同一句指引，带去设置 › 互联的入口。输入框不因此停用，草稿留着，修好登录直接重发
      */}
      {authDetail !== null && (
        <DetailNotice
          tone="bad"
          icon="lock"
          // no-login = 发之前就知道登录明确过期了；回合真以认证失败结束（没登录 / 过期都可能）是 turnAuth
          text={noLogin ? t.remoteChat.sendLoginExpired(props.host) : t.remoteChat.turnAuth(props.host)}
          detail={authDetail}
          exit={{ label: t.remoteChat.openCloudSettings, onClick: props.onOpenCloudSettings }}
        />
      )}
      {/* 还没在这台互联电脑上起名（侧栏本来就不让没起名的人进来，这里接住名册被清过等少见情况）：带去起名 */}
      {noName && (
        <DetailNotice
          tone="bad"
          icon="user"
          text={t.remoteChat.sendNoName(props.host)}
          detail={problem.detail}
          exit={{ label: t.remoteChat.openCloudSettings, onClick: props.onOpenCloudSettings }}
        />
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
      {/* 刚发出去的那句：这一轮结束了，会话里始终没有它——这句不丢：上面照旧画着，放回输入框 */}
      {props.undelivered !== null && (
        <Notice
          icon="info"
          exit={props.undelivered.putBack === null ? undefined : { label: t.remoteChat.echoPutBack, onClick: props.undelivered.putBack }}
        >
          {props.undelivered.putBack === null ? t.remoteChat.echoUndeliveredBack(props.host) : t.remoteChat.echoUndelivered(props.host)}
        </Notice>
      )}
      {/* 没写完就停了：半截回复留在上面（画成停下时的样子），这里说清它没进互联电脑上的会话 */}
      {data.turn === null && data.partial?.stopped === true && <Notice icon="square">{t.remoteChat.partialStopped}</Notice>}
      {problem !== null &&
        !noLogin &&
        !noName &&
        (problem.kind === "busy" ? (
          <Notice tone="bad">{problem.by === null ? t.remoteChat.sendBusyAnon : t.remoteChat.sendBusy(problem.by.name)}</Notice>
        ) : problem.kind === "stop" ? (
          <Notice tone="bad">{t.remoteChat.stopFailed(problem.detail)}</Notice>
        ) : (
          <DetailNotice
            tone="bad"
            text={
              problem.failure === "offline"
                ? t.remoteChat.sendOffline(props.host)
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

/**
 * 镜像会话的提示行：我自己的副本有一行只读说明（在哪台电脑上跑、只有那台能发话或停；别人的副本这句在输入框的位置）；主人不在线时说「这里是多久前同步到的」；
 * 不再共享 / 格式看不了 / 连不上各一句。读失败时记录照留（mergeRemoteRead），所以这些都只是说明，不清屏
 */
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
      {/* 连不上互联电脑时不说主人在不在线（看不到；上面那句已经说了连不上） */}
      {!gone && !unsupported && !state.ownerOnline && failure?.failure !== "offline" && <Notice icon="info">{t.remoteMirror.ownerOffline(who, relativeTime(state.syncedAt, t))}</Notice>}
      {mirror.mine && <Notice icon="lock">{t.remoteMirror.readOnly(where)}</Notice>}
    </>
  );
}

/**
 * 远程会话打开时，右栏里依赖本机工作目录的面板（文件、审查、上下文）：不显示本机的内容（那和这条会话无关，
 * 会误导），换成一句说明。远程文件浏览这一版不做。
 */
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
      <PanelEmpty icon="server" hint={t.remoteChat.localPanelHint(props.host)}>
        {t.remoteChat.localPanel(props.host, what)}
      </PanelEmpty>
    </div>
  );
}
