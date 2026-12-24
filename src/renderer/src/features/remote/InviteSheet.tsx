/**
 * 卡上的「邀请同事」（2026-12-21）：就地展开在卡片下面（同添加 / 起名那一块的版式）。
 * (a) 一段可以直接发出去的话（2026-12-24 起）：一句「打开 设置 › 互联 › 添加互联电脑，把这一整段话贴进去」，
 *     下面一行一项：名称、地址、这台互联电脑的每一个主机指纹——同事整段贴进添加那一屏，Orbita 自己读、自己核对
 *     （invitation.ts）。指纹由主进程经已有的连接从互联电脑上读（不做未认证的扫描），全写上：同事的 ssh 先拿到哪一种都对得上；
 *     读不到就不写指纹那几行，消息照样能用（同事那边第 2 步改成自己核对）；
 * (b) 同事发回公钥后贴在这里、加到这台互联电脑上。先校验（同教程里的 parsePublicKey 与它的提示：私钥当场清空、
 *     选项前缀 / 多行 / 控制字符都拒），再确认一次：拿着这把钥的人将能看到这个账号下的一切，写明密钥类型与注释；
 *     确认后由主进程经 Orbita 自己的连接追加到那个账号的 authorized_keys（已经有了就说已经有了）。
 */
import { useEffect, useState } from "react";
import type { CloudAuthorizeKeyResult, CloudComputer, CloudProbe, CloudRoute } from "@shared/remote-setup";
import { parsePublicKey } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { CopyBox } from "./SetupGuide.tsx";
import { keySummary } from "./setup-guide.ts";
import type { CloudViewer } from "./cloud-view.ts";
import { inviteAddressOf, inviteRouteNoteOf, tailscaleStepsText, type InviteRouteNote } from "./route-guide.ts";
import { CopyButton } from "./RouteGuide.tsx";

export function InviteSheet(props: {
  computer: CloudComputer;
  probe: Extract<CloudProbe, { reachable: true }>;
  route: CloudRoute | null;
  viewer: CloudViewer;
  managerNames: string;
  onRoute: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const v = t.cloud.invite;
  const g = t.cloud.guide;
  const { computer } = props;
  /** undefined = 正在读；空 = 读不到 */
  const [fingerprints, setFingerprints] = useState<string[] | undefined>(undefined);
  const [keyText, setKeyText] = useState("");
  const [pastedPrivate, setPastedPrivate] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<CloudAuthorizeKeyResult | null>(null);

  useEffect(() => {
    let live = true;
    setFingerprints(undefined);
    api.remoteSetup
      .hostFingerprints(computer.id)
      .then((keys) => live && setFingerprints(keys.map((key) => key.fingerprint)))
      .catch(() => live && setFingerprints([]));
    return () => {
      live = false;
    };
  }, [computer.id]);

  const parsed = keyText.trim() === "" ? null : parsePublicKey(keyText);
  const valid = parsed !== null && parsed.ok ? parsed : null;
  const onKeyInput = (next: string): void => {
    setOutcome(null);
    setConfirming(false);
    const check = parsePublicKey(next);
    if (!check.ok && check.problem === "private-key") {
      // 私钥不回显：不留在框里
      setKeyText("");
      setPastedPrivate(true);
      return;
    }
    setKeyText(next);
    setPastedPrivate(false);
  };
  const add = (): void => {
    if (valid === null || busy) return;
    setBusy(true);
    api.remoteSetup
      .authorizeKey({ computerId: computer.id, key: valid.line })
      .then((result) => {
        setOutcome(result);
        setConfirming(false);
        if (result.ok) setKeyText("");
      })
      .catch((cause: unknown) => setOutcome({ ok: false, failure: "invalid", detail: cause instanceof Error ? cause.message : String(cause) }))
      .finally(() => setBusy(false));
  };
  const summary = valid === null ? null : keySummary(valid);
  const address = inviteAddressOf(computer.ssh, props.route);
  const note = inviteRouteNoteOf(props.route, address, props.viewer);

  return (
    <div className="cloud-editor cloud-invite" data-computer={computer.id}>
      <div className="cloud-editor-title">{v.title(computer.name)}</div>
      <div className="cloud-field">
        <span>{v.messageLabel}</span>
        {fingerprints === undefined ? (
          <span className="cloud-field-hint" role="status">
            {v.fingerprintReading(computer.name)}
          </span>
        ) : (
          <>
            <CopyBox text={v.message(computer.name, address, fingerprints, props.route?.kind ?? null)} prose />
            {note !== null && <InviteRouteLine note={note} computer={computer.name} address={address} managerNames={props.managerNames} onRoute={props.onRoute} />}
            {fingerprints.length === 0 && <span className="cloud-field-hint">{v.fingerprintMissing(computer.name)}</span>}
          </>
        )}
      </div>
      <label className="cloud-field">
        <span>{v.pasteLabel}</span>
        <textarea
          className="pv-input cloud-mono cloud-key-paste"
          value={keyText}
          rows={3}
          spellCheck={false}
          placeholder={g.keyPlaceholder}
          aria-invalid={pastedPrivate || (parsed !== null && !parsed.ok) ? true : undefined}
          onChange={(event) => onKeyInput(event.target.value)}
        />
        {pastedPrivate ? (
          <span className="cloud-field-hint" data-bad role="alert" data-problem="private-key">
            {g.keyProblem["private-key"]}
          </span>
        ) : parsed === null || parsed.ok ? null : parsed.problem === "empty" ? null : (
          <span className="cloud-field-hint" data-bad role="alert" data-problem={parsed.problem}>
            {g.keyProblem[parsed.problem]}
          </span>
        )}
        {valid !== null && valid.commentDropped && <span className="cloud-field-hint">{g.commentDropped}</span>}
      </label>
      {confirming && summary !== null ? (
        <div className="cloud-notice" role="alert" data-step="confirm">
          <Icon name="triangle-alert" size={14} strokeWidth={1.8} />
          <div>
            <div className="cloud-notice-title">{v.confirmWho(computer.name, props.probe.home)}</div>
            <p className="cloud-mono">{v.confirmKey(summary.type, summary.comment)}</p>
            <span className="cloud-invite-actions">
              <button type="button" className="pv-btn sm accent" disabled={busy} onClick={add}>
                {busy && <Icon name="loader-circle" size={12} spin />}
                {v.confirm}
              </button>
              <button type="button" className="pv-btn sm" disabled={busy} onClick={() => setConfirming(false)}>
                {t.cloud.cancel}
              </button>
            </span>
          </div>
        </div>
      ) : (
        <span className="cloud-invite-actions">
          <button type="button" className="pv-btn" disabled={valid === null} onClick={() => setConfirming(true)}>
            <Icon name="user" size={13} strokeWidth={1.8} />
            {v.add(computer.name)}
          </button>
        </span>
      )}
      {outcome !== null && (
        <p className="cloud-key-text" data-bad={!outcome.ok || undefined} role="status" data-outcome={outcome.ok ? (outcome.added ? "added" : "already") : outcome.failure}>
          {outcome.ok ? (outcome.added ? v.added(computer.name) : v.already(computer.name)) : v.failed[outcome.failure](computer.name)}
        </p>
      )}
      <div className="cloud-editor-foot">
        <button type="button" className="pv-btn" onClick={props.onClose}>
          {v.close}
        </button>
      </div>
    </div>
  );
}

/** 邀请正文下面那一句（inviteRouteNoteOf）：Tailscale 带「复制这 4 步」与「看步骤」，内网地址带「选一条线路」或请管理员定 */
function InviteRouteLine(props: { note: Exclude<InviteRouteNote, null>; computer: string; address: string; managerNames: string; onRoute: () => void }) {
  const r = useT().cloud.route;
  const { note } = props;
  const link = (label: string) => (
    <button type="button" className="notice-exit route-fact-link" onClick={props.onRoute}>
      {label}
      <Icon name="chevron-right" size={12} strokeWidth={1.8} />
    </button>
  );
  if (note.kind === "relay") {
    return (
      <div className="route-invite-note" data-note="relay">
        <p>{r.inviteRelay(props.computer)}</p>
      </div>
    );
  }
  if (note.kind === "tailscale") {
    return (
      <div className="route-invite-note" data-note="tailscale">
        <p>{r.inviteTailscale(props.computer)}</p>
        <span className="route-invite-actions">
          <CopyButton text={tailscaleStepsText(r, props.computer, props.address)} label={r.copySteps} />
          {link(r.seeSteps)}
        </span>
      </div>
    );
  }
  return (
    <div className="route-invite-note" data-note="private" role="alert">
      <p>{r.invitePrivate(note.address)}</p>
      {note.pick ? link(r.pickRoute) : props.managerNames !== "" && <p>{r.askManager(props.managerNames)}</p>}
    </div>
  );
}
