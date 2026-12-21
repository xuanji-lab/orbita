/**
 * 连不上时就地给的下一步（2026-12-21）：添加云电脑的那一屏与卡上的「详情」共用，界面里不出现任何命令。
 * - 不接受这台电脑的钥（KeyNeeded）：一句话 + 本机公钥与复制 +「发给管这台云电脑的人，加好之后再试一次」+ 再试一次；
 *   本机还没有密钥时给「生成一把密钥」（主进程跑 ssh-keygen，绝不覆盖已有文件），生成后照上面显示公钥。
 * - 第一次连（HostKeyConfirm）：主进程读出主机指纹，人核对后点「一致，继续连接」——主进程记下的正是显示的那一把（按 token），
 *   然后接着连。读不了（unsupported / failed）就回到原来那句「在终端里手动 ssh 一次」。
 * - 主机密钥变了（ChangedHostKey）：只说清楚，不给一键接受。
 * - 其余连不上（Unreachable）：原因的人话 + 下一步；原话可展开。
 */
import { useEffect, useState } from "react";
import type { CloudHostKey, CloudUnreachable } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { CopyBox, useLocalKey } from "./SetupGuide.tsx";

function RetryButton(props: { onRetry: () => void; busy?: boolean }) {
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

/** 不接受这台电脑的钥：本机公钥（没有就生成一把）+ 发给管云电脑的人 + 再试一次 */
function KeyNeeded(props: { ssh: string; onRetry: () => void; busy?: boolean }) {
  const t = useT();
  const c = t.cloud.connect;
  const [local, refresh, setKey] = useLocalKey();
  const [generating, setGenerating] = useState<"busy" | "exists" | "failed" | null>(null);
  const generate = (): void => {
    setGenerating("busy");
    api.remoteSetup
      .generateKey()
      .then((result) => {
        if (result.ok) {
          setGenerating(null);
          setKey(result.key);
        } else setGenerating(result.failure);
      })
      .catch(() => setGenerating("failed"));
  };
  return (
    <div className="cloud-unreach cloud-key" role="alert" data-step="key">
      <Why>{c.keyNotAccepted(props.ssh)}</Why>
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
          <span className="cloud-key-label">{c.keyLabel(local.key.file)}</span>
          <CopyBox text={local.key.line} />
          <p className="cloud-key-text">{c.keySend}</p>
        </div>
      )}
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
function ChangedHostKey(props: { ssh: string; detail: string }) {
  const t = useT();
  return (
    <div className="cloud-unreach" role="alert" data-step="host-key-changed">
      <Why>{t.cloud.reason["host-key-changed"](props.ssh)}</Why>
      <p className="cloud-unreach-next">{t.cloud.next["host-key-changed"]}</p>
      <RawDetail detail={props.detail} />
    </div>
  );
}

type HostKeyState =
  | { s: "reading" }
  | { s: "key"; key: CloudHostKey; problem: string | null; busy: boolean }
  | { s: "changed"; detail: string }
  | { s: "manual"; detail: string };

/** 第一次连：读出指纹，人核对后记下这一把并接着连 */
function HostKeyConfirm(props: { ssh: string; detail: string; onTrusted: () => void }) {
  const t = useT();
  const c = t.cloud.connect;
  const [state, setState] = useState<HostKeyState>({ s: "reading" });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ s: "reading" });
    api.remoteSetup
      .hostKeyScan({ ssh: props.ssh })
      .then((scan) => {
        if (!live) return;
        if (scan.ok) setState({ s: "key", key: scan.key, problem: null, busy: false });
        else if (scan.failure === "changed") setState({ s: "changed", detail: scan.detail });
        else setState({ s: "manual", detail: scan.detail === "" ? props.detail : `${props.detail}\n${scan.detail}` });
      })
      .catch((cause: unknown) => live && setState({ s: "manual", detail: cause instanceof Error ? cause.message : String(cause) }));
    return () => {
      live = false;
    };
  }, [props.ssh, props.detail, round]);
  if (state.s === "reading") return <p className="cloud-field-hint" role="status">{c.hostKeyReading(props.ssh)}</p>;
  if (state.s === "changed") return <ChangedHostKey ssh={props.ssh} detail={state.detail} />;
  if (state.s === "manual") {
    return (
      <div className="cloud-unreach" role="alert" data-step="host-key-manual">
        <Why>{t.cloud.reason["host-key"](props.ssh)}</Why>
        <p className="cloud-unreach-next">{t.cloud.next["host-key"]}</p>
        <RawDetail detail={state.detail} />
        <RetryButton onRetry={props.onTrusted} />
      </div>
    );
  }
  const { key } = state;
  const trust = (): void => {
    setState({ ...state, busy: true, problem: null });
    api.remoteSetup
      .hostKeyTrust({ token: key.token })
      .then((result) => {
        if (result.ok) props.onTrusted();
        else if (result.failure === "changed") setState({ s: "changed", detail: result.detail });
        else setState({ ...state, busy: false, problem: result.failure === "expired" ? c.hostKeyExpired : c.hostKeyFailed });
      })
      .catch(() => setState({ ...state, busy: false, problem: c.hostKeyFailed }));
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
        {state.problem !== null && <RetryButton onRetry={() => setRound((n) => n + 1)} />}
      </span>
    </div>
  );
}

/** 连不上：按原因给下一步（钥 / 第一次连 / 钥变了 / 其余）；onRetry 再连一次 */
export function Unreachable(props: { reason: CloudUnreachable; detail: string; ssh: string; onRetry: () => void; busy?: boolean }) {
  const t = useT();
  if (props.reason === "no-key") return <KeyNeeded ssh={props.ssh} onRetry={props.onRetry} busy={props.busy} />;
  if (props.reason === "host-key") return <HostKeyConfirm ssh={props.ssh} detail={props.detail} onTrusted={props.onRetry} />;
  if (props.reason === "host-key-changed") return <ChangedHostKey ssh={props.ssh} detail={props.detail} />;
  return (
    <div className="cloud-unreach" role="alert" data-step={props.reason}>
      <Why>{`${t.cloud.reason[props.reason](props.ssh)} ${t.cloud.next[props.reason]}`}</Why>
      <RawDetail detail={props.detail} />
      <RetryButton onRetry={props.onRetry} busy={props.busy} />
    </div>
  );
}
