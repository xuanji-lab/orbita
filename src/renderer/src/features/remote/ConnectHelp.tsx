/**
 * 连不上时就地给的下一步（2026-12-21）：添加互联电脑的那一屏与卡上的「详情」共用，界面里不出现任何命令。
 * - 不接受这台电脑的钥（KeyNeeded）：一句话 + 本机公钥与复制 +「发给管这台互联电脑的人，加好之后再试一次」+ 再试一次；
 *   本机还没有密钥时给「生成一把密钥」（主进程跑 ssh-keygen，绝不覆盖已有文件），生成后照上面显示公钥。
 * - 第一次连（HostKeyConfirm）：主进程读出主机指纹，人核对后点「一致，继续连接」——主进程记下的正是显示的那一把（按 token），
 *   然后接着连。贴了带指纹的邀请（expected，2026-12-24）：不请人看——读出来的在邀请里就自己记下（主进程按 token 再逐字比一遍），
 *   不在就停下说清楚、不给「仍然继续」。读不了（unsupported / failed）就回到原来那句「在终端里手动 ssh 一次」；读的时候超时就照超时说、可以再读。
 *   记不下（2026-12-24，写 known_hosts 本身失败）：一句人话 + 原话 + 手动的路 + 再试一次，不再只留一行字、丢掉原因。
 *   写进去了、主进程核对却没找到（recheck）：不挡人，照常接着连——连通了就什么都不报。
 *   记下了、接着连却还报第一次连（调用方记着这一屏上确认过哪个地址与核对的原话，见 setup-guide.ts hostKeyStepOf）：
 *   说「记下了，ssh 还是不认」、原话（核对的那段 + ssh 的那段）、手动的路、再试一次——不再显示同一屏指纹，像什么都没发生。
 * - 等结果的时候（Waiting）：一直有一行「正在…」；等久了补一句线路慢时会多等、自动再试一次。
 * - 主机密钥变了（ChangedHostKey）：只说清楚，不给一键接受。
 * - 其余连不上（Unreachable）：原因的人话 + 下一步；原话可展开。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CloudHostKey, CloudPublicKey, CloudUnreachable } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { fingerprintMatches } from "./invitation.ts";
import { CopyBox, useLocalKey, type LocalKey } from "./SetupGuide.tsx";
import { createGate, hostKeyStepOf, nextStepOf, portHintOf, stuckDetailOf, timeoutKindOf, type HostKeyConfirmed } from "./setup-guide.ts";

/** 等了这么久还没结果，补一句「线路慢时会多等一会儿、自动再试一次」（第一次连接要等到 15 秒才算超时） */
const STILL_TRYING_MS = 8_000;

/** 等结果的那一行：一直显示 label；等久了补上 stillTrying */
export function Waiting(props: { label: string }) {
  const t = useT();
  const [long, setLong] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLong(true), STILL_TRYING_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <p className="cloud-field-hint" role="status">
      {long ? `${props.label} ${t.cloud.connect.stillTrying}` : props.label}
    </p>
  );
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function RetryButton(props: { onRetry: () => void; busy?: boolean }) {
  const t = useT();
  return (
    <button type="button" className="pv-btn sm cloud-key-again" disabled={props.busy} onClick={props.onRetry}>
      <Icon name={props.busy === true ? "loader-circle" : "refresh-cw"} size={12} strokeWidth={1.8} spin={props.busy} />
      {t.cloud.connect.retry}
    </button>
  );
}

function Why(props: { children: string }) {
  return (
    <p className="cloud-unreach-why">
      <Icon name="triangle-alert" size={12} strokeWidth={1.8} />
      <span>{props.children}</span>
    </p>
  );
}

function RawDetail(props: { detail: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (props.detail === "") return null;
  return (
    <>
      <button type="button" className="notice-exit cloud-detail-toggle" onClick={() => setOpen((v) => !v)}>
        {open ? t.cloud.hideDetail : t.cloud.showDetail}
      </button>
      {open && <pre className="remote-detail cloud-detail">{props.detail}</pre>}
    </>
  );
}

/**
 * 本机公钥（不接受这台电脑的钥时给人复制）：读的时候一行字；读不了说读不了；还没有就给「生成一把密钥」；有了就标明是谁的、
 * 复制、一句话（note）。labelOf 给那一行标签（卡上说「这台电脑的公钥」，添加时说「你的公钥」）
 */
export function LocalKeyPanel(props: { local: LocalKey; onGenerated: (key: CloudPublicKey) => void; labelOf: (file: string) => string; note: string }) {
  const t = useT();
  const c = t.cloud.connect;
  const { local } = props;
  const [generating, setGenerating] = useState<"busy" | "exists" | "failed" | null>(null);
  const generate = (): void => {
    setGenerating("busy");
    api.remoteSetup
      .generateKey()
      .then((result) => {
        if (result.ok) {
          setGenerating(null);
          props.onGenerated(result.key);
        } else setGenerating(result.failure);
      })
      .catch(() => setGenerating("failed"));
  };
  return (
    <>
      {local.state === "loading" && <p className="cloud-field-hint">{c.keyChecking}</p>}
      {local.state === "failed" && (
        <p className="cloud-key-text" data-bad>
          {c.keyFailed}
        </p>
      )}
      {local.state === "ready" && local.key === null && (
        <div className="cloud-key" data-key="none">
          <p className="cloud-key-text">{c.noLocalKey}</p>
          <button type="button" className="pv-btn sm accent cloud-key-again" disabled={generating === "busy"} onClick={generate}>
            <Icon name={generating === "busy" ? "loader-circle" : "key"} size={12} strokeWidth={1.8} spin={generating === "busy"} />
            {c.generate}
          </button>
          {generating === "exists" && <span className="cloud-field-hint">{c.generateExists}</span>}
          {generating === "failed" && (
            <span className="cloud-field-hint" data-bad role="status">
              {c.generateFailed}
            </span>
          )}
        </div>
      )}
      {local.state === "ready" && local.key !== null && (
        <div className="cloud-key" data-key="found">
          <span className="cloud-key-label">{props.labelOf(local.key.file)}</span>
          <CopyBox text={local.key.line} />
          <p className="cloud-key-text">{props.note}</p>
        </div>
      )}
    </>
  );
}

/** 不接受这台电脑的钥：本机公钥（没有就生成一把）+ 发给管互联电脑的人 + 再试一次 */
function KeyNeeded(props: { ssh: string; onRetry: () => void; busy?: boolean; headline: boolean }) {
  const t = useT();
  const c = t.cloud.connect;
  const [local, refresh, setKey] = useLocalKey();
  return (
    <div className="cloud-unreach cloud-key" role="alert" data-step="key">
      {!props.headline && <Why>{c.keyNotAccepted(props.ssh)}</Why>}
      <LocalKeyPanel local={local} onGenerated={setKey} labelOf={c.keyLabel} note={c.keySend} />
      <RetryButton
        busy={props.busy}
        onRetry={() => {
          if (local.state !== "ready" || local.key === null) refresh();
          props.onRetry();
        }}
      />
    </div>
  );
}

/** 主机密钥变了：只说清楚，留给人手动处理 */
function ChangedHostKey(props: { ssh: string; detail: string; headline?: boolean; computer: string | null }) {
  const t = useT();
  return (
    <div className="cloud-unreach" role="alert" data-step="host-key-changed">
      {props.headline !== true && <Why>{t.cloud.reason["host-key-changed"](props.ssh)}</Why>}
      <p className="cloud-unreach-next">{nextStepOf(t.cloud, "host-key-changed", props.detail, props.computer)}</p>
      <RawDetail detail={props.detail} />
    </div>
  );
}

/** 地址带非默认端口、又是拒绝 / 没连到时补的那半句（见 setup-guide.ts portHintOf）；不补是空串 */
function portHint(text: { checkPort: (port: number) => string }, ssh: string, reason: CloudUnreachable, detail: string): string {
  const port = portHintOf(ssh, reason, detail);
  return port === null ? "" : ` ${text.checkPort(port)}`;
}

/** 超时：按原话说是连到了没答完，还是根本没连到；后面跟下一步 */
function TimeoutWhy(props: { ssh: string; detail: string; computer: string | null }) {
  const t = useT();
  const slow = timeoutKindOf(props.detail) === "slow";
  return <Why>{`${t.cloud.reason.timeout(props.ssh, slow)} ${nextStepOf(t.cloud, "timeout", props.detail, props.computer)}${portHint(t.cloud, props.ssh, "timeout", props.detail)}`}</Why>;
}

type HostKeyState =
  | { s: "reading" }
  | { s: "key"; key: CloudHostKey; problem: string | null; busy: boolean }
  | { s: "changed"; detail: string }
  | { s: "manual"; detail: string }
  /** 读指纹时超时（主进程已经自己再试过一次） */
  | { s: "timeout"; detail: string }
  /** 记不下（主进程回 failed，或调用本身失败） */
  | { s: "not-saved"; detail: string }
  /** 贴了邀请：读出来的在邀请里，正在记下 */
  | { s: "matching" }
  /** 贴了邀请：读出来的不在邀请里（主进程那边也这么说时同样到这里），什么都没记 */
  | { s: "mismatch"; detail: string };

/** 对不上邀请时「看原话」里的：读出来的是哪一把、邀请里写的是哪些 */
function mismatchText(key: CloudHostKey, expected: readonly string[]): string {
  return [`host key read from the server: ${key.fingerprint} (${key.type})`, ...expected.map((fingerprint) => `fingerprint in the invitation: ${fingerprint}`)].join("\n");
}

/** 主机指纹和邀请里写的对不上：停下，不给「仍然继续」（第一次连读出来的、或本机早就记着的，都是这一屏） */
export function HostKeyMismatch(props: { detail: string; onRepaste?: () => void }) {
  const t = useT();
  const m = t.cloud.join;
  return (
    <div className="cloud-unreach" role="alert" data-step="host-key-mismatch">
      <Why>{m.mismatch}</Why>
      <p className="cloud-unreach-next">{m.mismatchNext}</p>
      <RawDetail detail={props.detail} />
      {props.onRepaste !== undefined && (
        <button type="button" className="pv-btn sm cloud-key-again" onClick={props.onRepaste}>
          {m.repaste}
        </button>
      )}
    </div>
  );
}

/**
 * 第一次连：读出指纹，人核对后记下这一把并接着连；onTrusted 带上核对没找到时的原话（找到了是 null）。
 * expected（邀请里写着的指纹，非空）：不请人看——读出来的在里面就带着 expected 记下（主进程再逐字比一遍），不在就 HostKeyMismatch
 */
function HostKeyConfirm(props: {
  ssh: string;
  detail: string;
  onTrusted: (recheck: string | null) => void;
  onRetry: () => void;
  expected?: readonly string[];
  onRepaste?: () => void;
}) {
  const t = useT();
  const c = t.cloud.connect;
  const [state, setState] = useState<HostKeyState>({ s: "reading" });
  const [round, setRound] = useState(0);
  /** 「一致，继续连接」只放行一次（同一拍里的第二下不再调 hostKeyTrust）；读出新的一把时放开 */
  const [gate] = useState(createGate);
  // 调用方每次渲染都给新的数组与函数：按内容比 expected、onTrusted 走 ref，免得每渲染一次就重读一次指纹
  const expectedKey = (props.expected ?? []).join("\n");
  const onTrusted = useRef(props.onTrusted);
  onTrusted.current = props.onTrusted;
  useEffect(() => {
    const expected = expectedKey === "" ? null : expectedKey.split("\n");
    let live = true;
    gate.release();
    setState({ s: "reading" });
    api.remoteSetup
      .hostKeyScan({ ssh: props.ssh })
      .then((scan) => {
        if (!live) return;
        if (scan.ok && expected !== null) {
          if (!fingerprintMatches(scan.key.fingerprint, expected)) {
            setState({ s: "mismatch", detail: mismatchText(scan.key, expected) });
            return;
          }
          // 对上了：记下的正是这一次读出来、比过的那一把（token），主进程拿它自己算的指纹再比一遍
          setState({ s: "matching" });
          api.remoteSetup
            .hostKeyTrust({ token: scan.key.token, expected: [...expected] })
            .then((result) => {
              if (!live) return;
              if (result.ok) onTrusted.current(result.recheck ?? null);
              else if (result.failure === "mismatch") setState({ s: "mismatch", detail: result.detail });
              else if (result.failure === "changed") setState({ s: "changed", detail: result.detail });
              // 放太久了（token 过期）：重新读一次，照样自己核对
              else if (result.failure === "expired") setRound((n) => n + 1);
              else setState({ s: "not-saved", detail: result.detail });
            })
            .catch((cause: unknown) => live && setState({ s: "not-saved", detail: errorText(cause) }));
          return;
        }
        if (scan.ok) setState({ s: "key", key: scan.key, problem: null, busy: false });
        else if (scan.failure === "changed") setState({ s: "changed", detail: scan.detail });
        else if (scan.failure === "failed" && timeoutKindOf(scan.detail) !== null) setState({ s: "timeout", detail: scan.detail });
        else setState({ s: "manual", detail: scan.detail === "" ? props.detail : `${props.detail}\n${scan.detail}` });
      })
      .catch((cause: unknown) => live && setState({ s: "manual", detail: errorText(cause) }));
    return () => {
      live = false;
    };
  }, [props.ssh, props.detail, round, gate, expectedKey]);
  const again = (): void => setRound((n) => n + 1);
  if (state.s === "reading") return <Waiting label={c.hostKeyReading(props.ssh)} />;
  if (state.s === "matching") return <Waiting label={t.cloud.join.matching} />;
  if (state.s === "mismatch") return <HostKeyMismatch detail={state.detail} onRepaste={props.onRepaste} />;
  if (state.s === "changed") return <ChangedHostKey ssh={props.ssh} detail={state.detail} computer={null} />;
  if (state.s === "timeout") {
    return (
      <div className="cloud-unreach" role="alert" data-step="host-key-timeout">
        <TimeoutWhy ssh={props.ssh} detail={state.detail} computer={null} />
        <RawDetail detail={state.detail} />
        <RetryButton onRetry={again} />
      </div>
    );
  }
  if (state.s === "not-saved") {
    // 指纹没记下：说一句、原话、手动的路；再试一次 = 重新读指纹（读出来的那一把已经用掉了）
    return (
      <div className="cloud-unreach" role="alert" data-step="host-key-not-saved">
        <Why>{c.hostKeyFailed}</Why>
        <p className="cloud-unreach-next">{t.cloud.next["host-key"]}</p>
        <RawDetail detail={state.detail} />
        <RetryButton onRetry={again} />
      </div>
    );
  }
  if (state.s === "manual") {
    return (
      <div className="cloud-unreach" role="alert" data-step="host-key-manual">
        <Why>{t.cloud.reason["host-key"](props.ssh)}</Why>
        <p className="cloud-unreach-next">{t.cloud.next["host-key"]}</p>
        <RawDetail detail={state.detail} />
        <RetryButton onRetry={props.onRetry} />
      </div>
    );
  }
  const { key } = state;
  const trust = (): void => {
    if (!gate.take()) return;
    setState({ ...state, busy: true, problem: null });
    api.remoteSetup
      .hostKeyTrust({ token: key.token })
      .then((result) => {
        // 记下了（核对没找到也算，原话交给调用方）：按钮保持转圈、门不放开，调用方接着连（这一块随之换成「正在连…」）
        if (result.ok) {
          props.onTrusted(result.recheck ?? null);
          return;
        }
        gate.release();
        if (result.failure === "changed") setState({ s: "changed", detail: result.detail });
        else if (result.failure === "expired") setState({ ...state, busy: false, problem: c.hostKeyExpired });
        else setState({ s: "not-saved", detail: result.detail });
      })
      .catch((cause: unknown) => {
        gate.release();
        setState({ s: "not-saved", detail: errorText(cause) });
      });
  };
  return (
    <div className="cloud-hostkey" role="alert" data-step="host-key">
      <p className="cloud-key-text">{c.hostKeyFirst(props.ssh)}</p>
      <div className="cloud-fingerprint">
        <code>{key.fingerprint}</code>
        <span className="cloud-sub">{key.type}</span>
      </div>
      <p className="cloud-hostkey-explain">{c.hostKeyExplain}</p>
      {state.problem !== null && (
        <span className="cloud-field-hint" data-bad role="status">
          {state.problem}
        </span>
      )}
      <span className="cloud-hostkey-actions">
        <button type="button" className="pv-btn sm accent" disabled={state.busy} onClick={trust}>
          {state.busy && <Icon name="loader-circle" size={12} spin />}
          {c.hostKeyTrust}
        </button>
        {state.problem !== null && <RetryButton onRetry={again} />}
      </span>
    </div>
  );
}

/** 这一屏上确认过这个地址的指纹，接着连却还报第一次连：说清楚，不再显示同一屏指纹 */
function HostKeyStuck(props: { ssh: string; detail: string; onRetry: () => void; busy?: boolean }) {
  const t = useT();
  return (
    <div className="cloud-unreach" role="alert" data-step="host-key-stuck">
      <Why>{t.cloud.connect.hostKeyStuck(props.ssh)}</Why>
      <p className="cloud-unreach-next">{t.cloud.next["host-key"]}</p>
      <RawDetail detail={props.detail} />
      <RetryButton onRetry={props.onRetry} busy={props.busy} />
    </div>
  );
}

/**
 * 连不上：按原因给下一步（钥 / 第一次连 / 钥变了 / 其余）；onRetry 再连一次。
 * confirmed：这一屏上确认过指纹的那一次（没有是 null）；onConfirmed：指纹记下了——调用方记下这个地址与核对的原话、接着连
 */
export function Unreachable(props: {
  reason: CloudUnreachable;
  detail: string;
  ssh: string;
  onRetry: () => void;
  busy?: boolean;
  confirmed: HostKeyConfirmed | null;
  onConfirmed: (recheck: string | null) => void;
  /** 上面已经有一句说了连不上的原因（设置里状态卡的头一行）：这里不再说一遍，只给下一步、原话与再试一次 */
  headline?: boolean;
  /** 贴进来的邀请里写着的主机指纹：给了（非空）就自动核对，不请人看 */
  expected?: readonly string[];
  /** 对不上邀请时「重新贴一份邀请」 */
  onRepaste?: () => void;
  /** 贴进来的邀请里写着线路时，「再试一次」上面那几句（route-guide.ts 的 joinRouteSentenceOf） */
  routeNote?: ReactNode;
  /** 这台叫什么（设置里的卡知道）：下一步那句说名字；添加那一屏还没有名字，不给 */
  computer?: string;
}) {
  const t = useT();
  const headline = props.headline === true;
  const computer = props.computer ?? null;
  if (props.reason === "no-key") return <KeyNeeded ssh={props.ssh} onRetry={props.onRetry} busy={props.busy} headline={headline} />;
  if (props.reason === "host-key") {
    if (props.confirmed !== null && hostKeyStepOf(props.ssh, props.confirmed) === "stuck") {
      return <HostKeyStuck ssh={props.ssh} detail={stuckDetailOf(props.detail, props.confirmed)} onRetry={props.onRetry} busy={props.busy} />;
    }
    return (
      <HostKeyConfirm
        ssh={props.ssh}
        detail={props.detail}
        onTrusted={props.onConfirmed}
        onRetry={props.onRetry}
        expected={props.expected}
        onRepaste={props.onRepaste}
      />
    );
  }
  if (props.reason === "host-key-changed") return <ChangedHostKey ssh={props.ssh} detail={props.detail} headline={headline} computer={computer} />;
  return (
    <div className="cloud-unreach" role="alert" data-step={props.reason}>
      {headline ? (
        <p className="cloud-unreach-next">
          {nextStepOf(t.cloud, props.reason, props.detail, computer)}
        </p>
      ) : props.reason === "timeout" ? (
        <TimeoutWhy ssh={props.ssh} detail={props.detail} computer={computer} />
      ) : (
        <Why>{`${t.cloud.reason[props.reason](props.ssh)} ${nextStepOf(t.cloud, props.reason, props.detail, computer)}${portHint(t.cloud, props.ssh, props.reason, props.detail)}`}</Why>
      )}
      <RawDetail detail={props.detail} />
      {props.routeNote}
      <RetryButton onRetry={props.onRetry} busy={props.busy} />
    </div>
  );
}
