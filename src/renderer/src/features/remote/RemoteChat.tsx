/**
 * 远程会话的对话区：共享工作区里云电脑上的一条 Claude Code 会话，在主对话区打开。
 *
 * **不另写一套消息列表**：把读到的记录装进一个 ChatSession 形状（本地会话那一份的副本，往来记录、运行态、
 * 草稿换成远程的，凡是会碰本地会话的动作一律换成空操作），交给同一个 ChatView 渲染——消息、工具行、
 * Markdown、运行中的样子和本地会话逐像素同一套。ChatView 只多认一个 `remote` 输入区说明（RemoteComposerSpec）：
 * 不走本地模型、不出附件与语音、提示行换成远程自己的。
 *
 * 规矩（2026-12-05 主会话定）：
 * - 同一条会话同一时间只能一个人发：别人的回合在跑时输入停用、写明是谁、给「停」；我的回合在跑是正常的运行态 + 停。
 *   任何人都能停任何人的回合。这一版不排队（我的回合在跑时也不能再发）。
 * - 别人发的话在气泡上方标名字；经 Orca / 命令行发的没有署名，不标。
 * - 云电脑上的 Claude Code 免确认执行：输入框底栏常驻一句「发出去直接执行」。
 * - 新开：客户端生成 UUID，第一句话发出去才在云电脑上建会话。
 *
 * 镜像会话（target.mirror：某人本机会话经云电脑同步来的只读副本，2026-12-19）同一个组件：
 * - 「看得见取决于记录在哪，能不能动取决于它在哪跑」：输入框恒停用并写明原因（在谁的电脑上跑），主进程也拒发话 / 停；
 * - 副本里是 Orbita 自己的记录（界碑、通道标记、文件账三件都在，回退已折叠）：按本地会话同一份 splitRecords 分槽；
 * - 主人不在线时写明「这里是多久前同步到的」；不再共享 / 格式看不了各有一句，不是错误循环（主进程已停止追问）。
 * 两种远程会话都提供 ForeignTranscriptContext：记录里的路径是别的机器上的，对话区里按路径开本机文件的入口一律换成说明。
 */
import { useEffect, useMemo, useState } from "react";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteAuthor, RemoteSendFailure } from "@shared/remote-sessions";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { ChatView, Notice, type RemoteComposerSpec } from "../chat/ChatView";
import { ForeignTranscriptContext, foreignWhere, type ForeignTranscript } from "../chat/foreign-transcript.tsx";
import { splitRecords, type SplitRecords } from "../chat/session-states.ts";
import type { ChatSession } from "../chat/useChatSession";
import { relativeTime } from "../../shell/relative-time.ts";
import { RemoteAuthorsContext } from "./remote-authors-context.ts";
import {
  EMPTY_REMOTE_CHAT,
  mergeRemoteRead,
  remoteComposerState,
  transcriptWithPartial,
  type RemoteChatData,
  type RemoteChatMirror,
  type RemoteChatTarget,
} from "./remote-chat.ts";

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
  /** 登录不可用时的出口：去设置 › 云电脑 */
  onOpenCloudSettings: () => void;
}) {
  const t = useT();
  const { target } = props;
  const [data, setData] = useState<RemoteChatData>(target.isNew ? { ...EMPTY_REMOTE_CHAT, loading: false } : EMPTY_REMOTE_CHAT);
  const [draft, setDraft] = useState("");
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
  const foreign = useMemo<ForeignTranscript>(
    () => (mirror === undefined ? { kind: "cloud", host: target.host } : { kind: "mirror", owner: mirror.owner, mine: mirror.mine }),
    [mirror, target.host],
  );

  // 看着这条会话：订阅即推一份全量，之后有新增才推；切走 / 卸载退订（主进程没人看就不轮询）
  useEffect(() => {
    if (target.isNew) return;
    return api.remote.watch(ref, (update) => setData((current) => mergeRemoteRead(current, update.result)));
  }, [ref, target.isNew, watchNonce]);

  const composerState = remoteComposerState(data, target.me, mirror !== undefined);
  const turn = composerState.kind === "mine" || composerState.kind === "other" ? composerState.turn : null;

  const send = (): void => {
    const text = draft.trim();
    if (text === "" || sending) return;
    setSending(true);
    setProblem(null);
    void api.remote
      .send({ ...ref, isNew: target.isNew, text })
      .then((result) => {
        if (result.started) {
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
    if (turn === null) return;
    void api.remote
      .stop({ ...ref, turnId: turn.turnId })
      .then((result) => {
        if (!result.stopped) setProblem({ kind: "stop", detail: result.detail });
        setWatchNonce((n) => n + 1);
      })
      .catch((cause: unknown) => setProblem({ kind: "stop", detail: cause instanceof Error ? cause.message : String(cause) }));
  };

  // 记录分槽（往来消息 / 界碑 / 通道标记 / 文件账三件），与本地会话同一份分法；Claude Code 会话只有往来消息
  const split = useMemo(() => splitRecords(data.records), [data.records]);
  // 正在写的那段（partial）装成最后一条 streaming 的 assistant，走本地流式输出同一套渲染
  const transcript = useMemo(
    () => transcriptWithPartial(split.items, data.partial, data.turn?.startedAt ?? null),
    [split.items, data.partial, data.turn],
  );
  const session = useMemo(
    () => remoteSession(props.base, target, transcript, split, turn !== null || sending, data.loading, draft, setDraft),
    [props.base, target, transcript, split, turn, sending, data.loading, draft],
  );

  const driver = turn?.by ?? null;
  const spec: RemoteComposerSpec = {
    // 有回合在跑（别人的或我的）：输入停用，占位字留空——别人的由上方那一行说清是谁、怎么停，
    // 我的由运行态与停止键说清；停用的输入框里写「发消息」是自相矛盾
    placeholder:
      composerState.kind === "read-only"
        ? t.remoteMirror.placeholder
        : composerState.kind === "other" || composerState.kind === "mine"
          ? ""
          : target.isNew
            ? t.remoteChat.placeholderNew
            : t.remoteChat.placeholder(target.workspaceName),
    disabled: composerState.kind !== "ready" || sending,
    // 发送键只在「我的回合」变成停止键（一次点击，同本地会话）；别人的回合只能从上方那行停，且要再确认一次
    running: composerState.kind === "mine",
    onSend: send,
    onStop: stop,
    bar: <RemoteBar host={target.host} workspace={target.workspaceName} fixture={data.fixture || target.fixture} foreign={foreign} />,
    notices: (
      <RemoteNotices
        mirror={mirror}
        foreign={foreign}
        t={t}
        host={target.host}
        data={data}
        other={composerState.kind === "other" ? driver : undefined}
        problem={problem}
        onRetry={() => setWatchNonce((n) => n + 1)}
        onStop={stop}
        onOpenCloudSettings={props.onOpenCloudSettings}
      />
    ),
  };

  const authors = useMemo(() => ({ authors: data.authors, me: target.me }), [data.authors, target.me]);
  return (
    <RemoteAuthorsContext.Provider value={authors}>
      <ForeignTranscriptContext.Provider value={foreign}>
        <ChatView session={session} remote={spec} bareHeader scrollToEnd />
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
 * 输入框底栏：固定的「Claude Code · 云电脑名」（替换本地的模型芯片）、免确认的常驻说明、fixture 角标。
 * 镜像会话换成「只读 · 在 X 的电脑上运行」（没有免确认那一句：这里什么都不会执行）
 */
function RemoteBar(props: { host: string; workspace: string; fixture: boolean; foreign: ForeignTranscript }) {
  const t = useT();
  return (
    <span className="remote-bar">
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
          <span className="remote-autoexec" title={t.remoteChat.autoExecTip}>
            <Icon name="zap" size={12} strokeWidth={1.8} />
            {t.remoteChat.autoExec}
          </span>
        </>
      )}
      {props.fixture && (
        <span className="remote-fixture" title={t.remoteChat.fixtureTip}>
          {t.remoteChat.fixture}
        </span>
      )}
    </span>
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

/**
 * 别人的回合在跑：说清是谁，给「停下这一轮」。停别人的要多一步——误触就打断了别人正在跑的活，而且对方看不到
 * 是谁、为什么停（服务器只记一笔）。第一下原地换成「停下 X 正在跑的这一轮？ 停下 · 取消」，第二下才停
 * （同会话菜单里删除的二段式，不弹窗）。停自己的回合是输入框里的停止键，一下就停，同本地会话。
 */
function OtherRunningNotice(props: { t: Messages; other: RemoteAuthor | null; onStop: () => void }) {
  const { t } = props;
  const [armed, setArmed] = useState(false);
  const who = props.other?.name ?? t.remote.unsigned;
  if (armed) {
    return (
      <Notice icon="info">
        {t.remoteChat.stopAsk(who)}
        <button
          type="button"
          className="notice-exit"
          onClick={() => {
            setArmed(false);
            props.onStop();
          }}
        >
          {t.remoteChat.stopConfirm}
        </button>
        <button type="button" className="notice-exit" onClick={() => setArmed(false)}>
          {t.common.cancel}
        </button>
      </Notice>
    );
  }
  return (
    <Notice icon="info" exit={{ label: t.remoteChat.stopTurn, onClick: () => setArmed(true) }}>
      {props.other === null ? t.remoteChat.anonRunning : t.remoteChat.otherRunning(props.other.name)}
    </Notice>
  );
}

function RemoteNotices(props: {
  /** 镜像会话：只读的说明、主人不在线、不再共享、格式看不了 */
  mirror: RemoteChatMirror | undefined;
  foreign: ForeignTranscript;
  t: Messages;
  host: string;
  data: RemoteChatData;
  /** 别人（或命令行）的回合在跑：那个人；undefined = 不是这种情况 */
  other: RemoteAuthor | null | undefined;
  problem: ActionProblem | null;
  onRetry: () => void;
  onStop: () => void;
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
    return <MirrorNotices t={t} host={props.host} mirror={props.mirror} foreign={props.foreign} data={data} onRetry={props.onRetry} />;
  }
  return (
    <>
      {failure !== null && (
        <DetailNotice
          tone="bad"
          text={failure.failure === "offline" ? t.remoteChat.offline(props.host) : failure.failure === "missing" ? t.remoteChat.missing : t.remoteChat.unreadable}
          detail={failure.detail}
          exit={{ label: t.remoteChat.retry, onClick: props.onRetry }}
        />
      )}
      {props.other !== undefined && <OtherRunningNotice t={t} other={props.other} onStop={props.onStop} />}
      {/*
        登录不可用：上一回合以登录失效结束（turnFailure auth），或这一句因为云电脑上没有可用登录没起来（no-login）——
        同一处、同一句指引，带去设置 › 云电脑的入口。输入框不因此停用，草稿留着，修好登录直接重发
      */}
      {authDetail !== null && (
        <DetailNotice
          tone="bad"
          icon="lock"
          text={t.remoteChat.turnAuth}
          detail={authDetail}
          exit={{ label: t.remoteChat.openCloudSettings, onClick: props.onOpenCloudSettings }}
        />
      )}
      {/* 还没在这台云电脑上起名（侧栏本来就不让没起名的人进来，这里接住名册被清过等少见情况）：带去起名 */}
      {noName && (
        <DetailNotice
          tone="bad"
          icon="user"
          text={t.remoteChat.sendNoName}
          detail={problem.detail}
          exit={{ label: t.remoteChat.openCloudSettings, onClick: props.onOpenCloudSettings }}
        />
      )}
      {data.turn === null && data.turnFailure !== null && data.turnFailure.code === "failed" && (
        <DetailNotice tone="bad" text={t.remoteChat.turnFailed} detail={data.turnFailure.detail} />
      )}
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
                ? t.remoteChat.sendOffline
                : problem.failure === "spawn"
                  ? t.remoteChat.sendSpawn
                  : t.remoteChat.sendUnknown
            }
            detail={problem.detail}
          />
        ))}
    </>
  );
}

/**
 * 镜像会话的提示行：恒有一行只读说明（在谁的电脑上跑、只有那台能发话或停）；主人不在线时说「这里是多久前同步到的」；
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
      {gone ? (
        <Notice icon="info">{t.remoteMirror.noLongerShared}</Notice>
      ) : unsupported ? (
        <Notice icon="info">{t.remoteMirror.unsupported}</Notice>
      ) : (
        failure !== null && (
          <DetailNotice
            tone="bad"
            text={failure.failure === "offline" ? t.remoteChat.offline(props.host) : t.remoteChat.unreadable}
            detail={failure.detail}
            exit={{ label: t.remoteChat.retry, onClick: props.onRetry }}
          />
        )
      )}
      {!gone && !unsupported && !state.ownerOnline && <Notice icon="info">{t.remoteMirror.ownerOffline(who, relativeTime(state.syncedAt, t))}</Notice>}
      <Notice icon="lock">{t.remoteMirror.readOnly(where)}</Notice>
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
      <PanelEmpty icon="server" hint={t.remoteChat.localPanelHint}>
        {t.remoteChat.localPanel(props.host, what)}
      </PanelEmpty>
    </div>
  );
}
