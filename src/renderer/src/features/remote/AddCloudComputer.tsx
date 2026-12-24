/**
 * 设置 › 云电脑 › 添加（2026-12-21 起一条路）：不再先问「这台服务器是谁的」。主人与同事看到的是同一屏——
 * 一个输入框（SSH 地址：主机 或 用户@主机，可带 :端口）+「连接」。连一次之后：
 * - 通了：用从地址推出的显示名加上（详情里随时改名），接着在下面起名（同原来的起名面板：查重、「这是我」），起好就完了；
 *   连上了但没找到 Claude Code / 登录过期 / 看不出登录时，起名面板上方一句话说出来、不挡；
 * - 没有 python3：一句话、再试一次（Orbita 的助手要它，起不了名）；
 * - 不接受这台电脑的钥 / 第一次连 / 钥变了 / 其余连不上：就地给下一步（ConnectHelp.tsx），不出现任何命令。
 *   这一屏记着确认过指纹的地址：确认之后接着连还报第一次连，就说「记下了，ssh 还是不认」，不再显示同一屏指纹。
 * 「还没有服务器？怎么准备一台」是底部一条安静的链接，点开才是原来的教程（SetupGuide.tsx）。
 */
import { useState } from "react";
import type { CloudProbe, CloudSettings } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { useT } from "../../locale.ts";
import { Unreachable, Waiting } from "./ConnectHelp.tsx";
import { AddressHint } from "./SetupGuide.tsx";
import { addressProblemOf, connectStepOf, defaultComputerName, existingComputerOf, type HostKeyConfirmed } from "./setup-guide.ts";

type Phase =
  | { s: "idle" }
  | { s: "connecting" }
  | { s: "result"; ssh: string; probe: CloudProbe; attempt: number }
  | { s: "adding" }
  | { s: "failed"; message: string };

export function AddCloudComputer(props: {
  settings: CloudSettings;
  /** 从教程「也在这台电脑上添加」带回来的地址 */
  initialSsh: string;
  onCancel: () => void;
  onPrepare: () => void;
  /** 加上了：新设置、新的那一台的 id、连上了但缺的那一样（一句话；没有是 null） */
  onAdded: (settings: CloudSettings, id: string, note: string | null) => void;
}) {
  const t = useT();
  const c = t.cloud.connect;
  const [ssh, setSsh] = useState(props.initialSsh);
  const [phase, setPhase] = useState<Phase>({ s: "idle" });
  /** 这一屏上确认过主机指纹的那一次 */
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  const trimmed = ssh.trim();
  const problem = addressProblemOf(ssh);
  const valid = ssh !== "" && problem === null;
  // 端口 22 与不写算同一台（dev@gpubox:22 与 dev@gpubox）
  const existing = valid ? existingComputerOf(props.settings.computers, trimmed) : undefined;
  const busy = phase.s === "connecting" || phase.s === "adding";
  const result = phase.s === "result" ? phase : null;

  const add = (target: string, note: string | null): void => {
    setPhase({ s: "adding" });
    const name = defaultComputerName(target, props.settings.computers.map((computer) => computer.name));
    const before = new Set(props.settings.computers.map((computer) => computer.id));
    api.remoteSetup
      .add({ name, ssh: target, claudeConfigDir: null })
      .then((next) => {
        const added = next.computers.find((computer) => !before.has(computer.id));
        if (added === undefined) setPhase({ s: "failed", message: c.addFailed });
        else props.onAdded(next, added.id, note);
      })
      .catch((cause: unknown) => setPhase({ s: "failed", message: `${c.addFailed} ${cause instanceof Error ? cause.message : String(cause)}` }));
  };

  const connect = (): void => {
    if (!valid || busy || existing !== undefined) return;
    const target = trimmed;
    const attempt = phase.s === "result" ? phase.attempt + 1 : 0;
    setPhase({ s: "connecting" });
    api.remoteSetup
      .probe({ draft: { name: defaultComputerName(target, []), ssh: target, claudeConfigDir: null } })
      .then((probe) => {
        const step = connectStepOf(probe);
        if (step.kind !== "ready") {
          setPhase({ s: "result", ssh: target, probe, attempt });
          return;
        }
        const note =
          step.note === "claude" ? c.claude : step.note === "login-expired" ? c.loginExpired : step.note === "login-unknown" ? t.cloud.loginUnknown : null;
        add(target, note);
      })
      .catch((cause: unknown) => setPhase({ s: "failed", message: cause instanceof Error ? cause.message : String(cause) }));
  };

  return (
    <div className="cloud-editor cloud-connect">
      <div className="cloud-editor-title">{t.cloud.add}</div>
      <p className="set-row-desc cloud-guide-intro">{c.intro}</p>
      <label className="cloud-field">
        <span>{c.addressLabel}</span>
        <span className="cloud-field-row">
          <input
            className="pv-input cloud-mono cloud-address"
            value={ssh}
            autoFocus
            spellCheck={false}
            placeholder={t.cloud.sshPlaceholder}
            aria-invalid={ssh !== "" && !valid ? true : undefined}
            onChange={(event) => {
              setSsh(event.target.value);
              if (!busy) setPhase({ s: "idle" });
            }}
            onKeyDown={(event) => {
              if (isFieldSubmitKey(event, "enter")) connect();
            }}
          />
          {/* 下面给出下一步（指纹确认、生成密钥……）时，那一步才是主操作：连接按钮让出强调色 */}
          <button type="button" className={result === null ? "pv-btn accent" : "pv-btn"} disabled={!valid || busy || existing !== undefined} onClick={connect}>
            {busy && <Icon name="loader-circle" size={13} spin />}
            {c.connect}
          </button>
        </span>
        <AddressHint problem={problem} invalid={t.cloud.sshInvalid} />
        {existing !== undefined && <span className="cloud-field-hint">{c.already(existing.name)}</span>}
      </label>
      {phase.s === "connecting" && <Waiting label={t.cloud.checking} />}
      {phase.s === "adding" && (
        <p className="cloud-field-hint" role="status">
          {t.cloud.checking}
        </p>
      )}
      {phase.s === "failed" && (
        <p className="cloud-key-text" data-bad role="alert">
          {phase.message}
        </p>
      )}
      {result !== null && (
        <ConnectResult
          key={`${result.ssh}:${String(result.attempt)}`}
          ssh={result.ssh}
          probe={result.probe}
          onRetry={connect}
          confirmed={confirmed}
          onConfirmed={(recheck) => {
            setConfirmed({ ssh: result.ssh, recheck });
            connect();
          }}
        />
      )}
      <div className="cloud-editor-foot">
        <button type="button" className="notice-exit cloud-prepare" onClick={props.onPrepare}>
          <Icon name="circle-help" size={12} strokeWidth={1.8} />
          {c.prepareLink}
        </button>
        <span className="cloud-foot-gap" />
        <button type="button" className="pv-btn" onClick={props.onCancel}>
          {t.cloud.cancel}
        </button>
      </div>
    </div>
  );
}

/** 连一次没走到「加上」的那几种：就地的下一步 */
function ConnectResult(props: {
  ssh: string;
  probe: CloudProbe;
  onRetry: () => void;
  confirmed: HostKeyConfirmed | null;
  onConfirmed: (recheck: string | null) => void;
}) {
  const t = useT();
  const { probe } = props;
  if (!probe.reachable) {
    return (
      <Unreachable
        reason={probe.reason}
        detail={probe.detail}
        ssh={props.ssh}
        onRetry={props.onRetry}
        confirmed={props.confirmed}
        onConfirmed={props.onConfirmed}
      />
    );
  }
  // 连上了还停在这里的只有没有 python3 这一种（其余都直接加上了）
  return (
    <div className="cloud-unreach" role="alert" data-step="python3">
      <p className="cloud-unreach-why">
        <Icon name="triangle-alert" size={12} strokeWidth={1.8} />
        <span>{t.cloud.connect.python3}</span>
      </p>
      <button type="button" className="pv-btn sm cloud-key-again" onClick={props.onRetry}>
        <Icon name="refresh-cw" size={12} strokeWidth={1.8} />
        {t.cloud.connect.retry}
      </button>
    </div>
  );
}
