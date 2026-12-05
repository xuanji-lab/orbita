/**
 * 设置 › 云电脑（2026-12-05）：让用户不用手改 remote.json 就能连上云电脑。
 *
 * 版式照模型服务页的卡片墙（card-wall.css 的 .pv-cards / .pv-vcard，按钮与输入框用 providers-view.css 的
 * .pv-btn / .pv-input），不另造卡片语言：
 * - 每台云电脑一张卡：名字 + 状态角标、SSH 目标、云电脑认出的我是谁（核实 / 自报）、有没有 Claude Code、
 *   登录目录与有效期（过期醒目，给指引）；连不上时说原因与下一步。卡底「编辑 · 移除」，移除行内二次确认。
 * - 添加 / 编辑在墙下就地展开（不弹窗）：名字、SSH 目标、测试连接（结果就地写）；不能免密登录时给一条可复制的
 *   ssh-copy-id 命令，不做密码框（Orbita 不保存密码）。登录目录默认自动，收在「高级」里，没有可用的才自动展开。
 * - 「我的名字」：Tailscale 查不到身份时的自报署名。
 */
import { useEffect, useState } from "react";
import "../settings/card-wall.css";
import "../settings/providers-view.css";
import "./cloud.css";
import type { CloudComputer, CloudComputerDraft, CloudProbe, CloudSettings, CloudUnreachable } from "@shared/remote-setup";
import { isCloudComputerName, isSshTarget } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { SettingGroup, SettingRow } from "../settings/SettingRow";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { copyIdCommand, healthOf, loginStateOf, shortDate } from "./cloud-view.ts";

type Editing = { kind: "add" } | { kind: "edit"; computer: CloudComputer } | null;

export function CloudSettingsView(props: { now?: number }) {
  const t = useT();
  const [settings, setSettings] = useState<CloudSettings | null>(null);
  /** 每台的探测结果；undefined = 正在连 */
  const [probes, setProbes] = useState<ReadonlyMap<string, CloudProbe>>(new Map());
  const [editing, setEditing] = useState<Editing>(null);
  const [error, setError] = useState<string | null>(null);
  const now = props.now ?? Date.now();

  const probeAll = (computers: readonly CloudComputer[]): void => {
    for (const computer of computers) {
      void api.remoteSetup
        .probe({ id: computer.id })
        .then((probe) => setProbes((current) => new Map(current).set(computer.id, probe)))
        .catch(() => undefined);
    }
  };
  const apply = (next: CloudSettings, reprobe: readonly string[] = []): void => {
    setSettings(next);
    if (reprobe.length > 0) {
      setProbes((current) => {
        const copy = new Map(current);
        for (const id of reprobe) copy.delete(id);
        return copy;
      });
      probeAll(next.computers.filter((c) => reprobe.includes(c.id)));
    }
  };
  useEffect(() => {
    api.remoteSetup
      .get()
      .then((next) => {
        setSettings(next);
        probeAll(next.computers);
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  if (settings === null) {
    return (
      <div className="set-page">
        {error === null ? <PanelEmpty busy>{t.cloud.checking}</PanelEmpty> : <PanelEmpty tone="danger">{error}</PanelEmpty>}
      </div>
    );
  }
  const computers = settings.computers;
  return (
    <div className="set-page cloud-page">
      <SettingGroup label={t.cloud.title}>
        <p className="set-row-desc cloud-intro">{t.cloud.intro}</p>
        {computers.length === 0 && editing === null ? (
          <PanelEmpty icon="server" hint={t.cloud.emptyHint} exit={{ label: t.cloud.add, onClick: () => setEditing({ kind: "add" }) }}>
            {t.cloud.empty}
          </PanelEmpty>
        ) : (
          <div className="pv-cards large cloud-cards">
            {computers.map((computer) => (
              <CloudCard
                key={computer.id}
                computer={computer}
                probe={probes.get(computer.id)}
                now={now}
                editing={editing?.kind === "edit" && editing.computer.id === computer.id}
                onEdit={() => setEditing({ kind: "edit", computer })}
                onRemove={() => void api.remoteSetup.remove(computer.id).then((next) => apply(next))}
              />
            ))}
            {editing?.kind !== "add" && (
              <button type="button" className="pv-vcard cloud-add" onClick={() => setEditing({ kind: "add" })}>
                <Icon name="plus" size={16} strokeWidth={1.8} />
                {t.cloud.add}
              </button>
            )}
          </div>
        )}
        {editing !== null && (
          <CloudEditor
            key={editing.kind === "edit" ? editing.computer.id : "add"}
            initial={editing.kind === "edit" ? editing.computer : null}
            probe={editing.kind === "edit" ? probes.get(editing.computer.id) : undefined}
            now={now}
            onCancel={() => setEditing(null)}
            onSave={(draft) => {
              const done =
                editing.kind === "edit"
                  ? api.remoteSetup.update({ id: editing.computer.id, ...draft }).then((next) => apply(next, [editing.computer.id]))
                  : api.remoteSetup.add(draft).then((next) => {
                      const added = next.computers.filter((c) => !computers.some((old) => old.id === c.id)).map((c) => c.id);
                      apply(next, added);
                    });
              void done.then(() => setEditing(null));
            }}
          />
        )}
      </SettingGroup>
      <SettingGroup label={t.cloud.meNameTitle}>
        <MeNameRow value={settings.meName} onCommit={(name) => void api.remoteSetup.setMeName(name).then((next) => setSettings(next))} />
      </SettingGroup>
    </div>
  );
}

function MeNameRow(props: { value: string | null; onCommit: (name: string | null) => void }) {
  const t = useT();
  const [draft, setDraft] = useState(props.value ?? "");
  const commit = (): void => {
    const trimmed = draft.trim();
    const next = trimmed === "" ? null : trimmed;
    if (next === props.value || (next !== null && !isCloudComputerName(next))) return;
    props.onCommit(next);
  };
  return (
    <SettingRow name={t.cloud.meNameTitle} info={t.cloud.meNameInfo}>
      <input
        className="pv-input cloud-me-input"
        value={draft}
        placeholder={t.cloud.meNamePlaceholder}
        maxLength={40}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
      />
    </SettingRow>
  );
}

/** 一台云电脑的卡：名字 + 状态、SSH、我是谁、Claude Code、登录目录；连不上时原因与下一步 */
function CloudCard(props: {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  now: number;
  editing: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const { computer, probe } = props;
  const health = probe === undefined ? null : healthOf(probe);
  return (
    <div className="pv-vcard cloud-card" data-health={health ?? "checking"} data-editing={props.editing || undefined}>
      <div className="pv-vcard-top">
        <span className="pv-vcard-name">{computer.name}</span>
        <span className="cloud-badge" data-health={health ?? "checking"}>
          {health === null ? (
            <>
              <Icon name="loader-circle" size={12} spin />
              {t.cloud.checking}
            </>
          ) : health === "ok" ? (
            t.cloud.online
          ) : health === "offline" ? (
            t.cloud.offline
          ) : (
            t.cloud.attention
          )}
        </span>
      </div>
      <dl className="cloud-facts">
        <dt>{t.cloud.sshLabel}</dt>
        <dd className="cloud-mono">{computer.ssh}</dd>
        {probe !== undefined && probe.reachable && (
          <>
            <dt>{t.cloud.me}</dt>
            <dd>{probe.identity.verified ? t.cloud.meVerified(probe.identity.name) : t.cloud.meClaimed(probe.identity.name)}</dd>
            <dt>{t.cloud.claude}</dt>
            <dd data-bad={probe.claudePath === null || !probe.python3 || undefined}>
              {probe.claudePath === null ? t.cloud.claudeMissing : t.cloud.claudeFound}
              {!probe.python3 && <span className="cloud-sub">{t.cloud.python3Missing}</span>}
            </dd>
            <dt>{t.cloud.login}</dt>
            <LoginFact probe={probe} now={props.now} t={t} />
          </>
        )}
      </dl>
      {probe !== undefined && !probe.reachable && (
        <Unreachable reason={probe.reason} detail={probe.detail} ssh={computer.ssh} compact />
      )}
      <div className="cloud-card-foot">
        {armed ? (
          <span className="cloud-confirm" role="alert">
            <span>{t.cloud.removeAsk}</span>
            <button type="button" className="notice-exit cloud-danger" onClick={props.onRemove}>
              {t.cloud.removeConfirm}
            </button>
            <button type="button" className="notice-exit" onClick={() => setArmed(false)}>
              {t.cloud.cancel}
            </button>
          </span>
        ) : (
          <>
            <button type="button" className="pv-btn sm" onClick={props.onEdit}>
              {t.cloud.edit}
            </button>
            <button type="button" className="pv-btn sm" onClick={() => setArmed(true)}>
              {t.cloud.remove}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function LoginFact(props: { probe: Extract<CloudProbe, { reachable: true }>; now: number; t: Messages }) {
  const { t } = props;
  const state = loginStateOf(props.probe);
  if (state.kind === "ok") {
    return (
      <dd className="cloud-mono" title={state.dir.dir}>
        {state.dir.expiresAt === null ? t.cloud.loginOkNoDate(state.dir.dir) : t.cloud.loginOk(state.dir.dir, shortDate(state.dir.expiresAt, props.now))}
      </dd>
    );
  }
  return (
    <dd data-bad>
      <Icon name="triangle-alert" size={12} strokeWidth={1.8} />
      {state.kind === "none"
        ? t.cloud.loginNone
        : state.latest === null || state.latest.expiresAt === null
          ? t.cloud.loginExpiredNoDate
          : t.cloud.loginExpired(shortDate(state.latest.expiresAt, props.now))}
    </dd>
  );
}

/** 连不上：原因说成人话 + 下一步；不能免密登录时给一条可复制的 ssh-copy-id 命令。原话可展开 */
function Unreachable(props: { reason: CloudUnreachable; detail: string; ssh: string; compact?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const command = copyIdCommand(props.ssh);
  return (
    <div className="cloud-unreach" role="alert" data-compact={props.compact || undefined}>
      <p className="cloud-unreach-why">
        <Icon name="triangle-alert" size={12} strokeWidth={1.8} />
        <span>
          {t.cloud.reason[props.reason](props.ssh)}{" "}
          <span className="cloud-unreach-next">{t.cloud.next[props.reason]}</span>
        </span>
      </p>
      {props.reason === "no-key" && (
        <>
          <div className="cloud-cmd">
            <code>{command}</code>
            <button
              type="button"
              className="pv-btn sm"
              onClick={() => {
                void navigator.clipboard.writeText(command);
                setCopied(true);
              }}
            >
              <Icon name={copied ? "check" : "copy"} size={12} strokeWidth={1.8} />
              {copied ? t.cloud.copied : t.cloud.copy}
            </button>
          </div>
          <p className="cloud-unreach-next">{t.cloud.keyAfter}</p>
        </>
      )}
      {props.detail !== "" && (
        <button type="button" className="notice-exit cloud-detail-toggle" onClick={() => setOpen((v) => !v)}>
          {open ? t.cloud.hideDetail : t.cloud.showDetail}
        </button>
      )}
      {open && <pre className="remote-detail cloud-detail">{props.detail}</pre>}
    </div>
  );
}

/** 添加 / 编辑：就地展开在卡片墙下面（不弹窗） */
function CloudEditor(props: {
  initial: CloudComputer | null;
  /** 编辑时这台已有的探测结果（高级里列登录目录候选用） */
  probe: CloudProbe | undefined;
  now: number;
  onCancel: () => void;
  onSave: (draft: CloudComputerDraft) => void;
}) {
  const t = useT();
  const [name, setName] = useState(props.initial?.name ?? "");
  const [ssh, setSsh] = useState(props.initial?.ssh ?? "");
  const [loginDir, setLoginDir] = useState<string | null>(props.initial?.claudeConfigDir ?? null);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<CloudProbe | null>(null);
  const probe = tested ?? props.probe ?? null;
  const sshOk = isSshTarget(ssh.trim());
  const draft: CloudComputerDraft = { name: name.trim(), ssh: ssh.trim(), claudeConfigDir: loginDir };
  const valid = isCloudComputerName(name) && sshOk;
  const noUsable = probe !== null && probe.reachable && !probe.loginDirs.some((d) => d.usable);
  const [advanced, setAdvanced] = useState(false);
  const advancedOpen = advanced || noUsable;
  const test = (): void => {
    if (!sshOk) return;
    setTesting(true);
    setTested(null);
    void api.remoteSetup
      .probe({ draft: { name: name.trim() === "" ? ssh.trim() : name.trim(), ssh: ssh.trim(), claudeConfigDir: loginDir } })
      .then(setTested)
      .finally(() => setTesting(false));
  };
  return (
    <div className="cloud-editor">
      <div className="cloud-editor-title">{props.initial === null ? t.cloud.add : `${t.cloud.edit} · ${props.initial.name}`}</div>
      <label className="cloud-field">
        <span>{t.cloud.nameLabel}</span>
        <input className="pv-input" value={name} placeholder={t.cloud.namePlaceholder} maxLength={40} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="cloud-field">
        <span>{t.cloud.sshField}</span>
        <span className="cloud-field-row">
          <input
            className="pv-input cloud-mono"
            value={ssh}
            placeholder={t.cloud.sshPlaceholder}
            aria-invalid={ssh !== "" && !sshOk ? true : undefined}
            onChange={(e) => {
              setSsh(e.target.value);
              setTested(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") test();
            }}
          />
          <button type="button" className="pv-btn" disabled={!sshOk || testing} onClick={test}>
            {testing && <Icon name="loader-circle" size={13} spin />}
            {t.cloud.test}
          </button>
        </span>
        {ssh !== "" && !sshOk && <span className="cloud-field-hint" data-bad>{t.cloud.sshInvalid}</span>}
      </label>
      {tested !== null &&
        (tested.reachable ? (
          <p className="cloud-test-ok" role="status">
            <Icon name="circle-check" size={13} strokeWidth={1.8} />
            {t.cloud.testOk}{" "}
            {tested.identity.verified ? t.cloud.meVerified(tested.identity.name) : t.cloud.meClaimed(tested.identity.name)}
            {" · "}
            {tested.claudePath === null ? t.cloud.claudeMissing : `${t.cloud.claude} ${t.cloud.claudeFound}`}
          </p>
        ) : (
          <Unreachable reason={tested.reason} detail={tested.detail} ssh={ssh.trim()} />
        ))}
      <details className="cloud-advanced" open={advancedOpen} onToggle={(e) => setAdvanced((e.target as HTMLDetailsElement).open)}>
        <summary>{t.cloud.advanced}</summary>
        <div className="cloud-field">
          <span>{t.cloud.loginDirLabel}</span>
          {probe === null || !probe.reachable ? (
            <span className="cloud-field-hint">{t.cloud.loginDirTestFirst}</span>
          ) : (
            <div className="cloud-radios" role="radiogroup">
              <label>
                <input type="radio" checked={loginDir === null} onChange={() => setLoginDir(null)} />
                {t.cloud.loginDirAuto}
              </label>
              {probe.loginDirs.map((d) => (
                <label key={d.dir} data-bad={!d.usable || undefined}>
                  <input type="radio" checked={loginDir === d.dir} onChange={() => setLoginDir(d.dir)} />
                  <span className="cloud-mono">{d.dir}</span>
                  <span className="cloud-sub">
                    {d.expiresAt === null
                      ? t.cloud.loginDirUnknown
                      : d.usable
                        ? t.cloud.loginDirUsable(shortDate(d.expiresAt, props.now))
                        : t.cloud.loginDirExpired(shortDate(d.expiresAt, props.now))}
                  </span>
                </label>
              ))}
              {noUsable && <span className="cloud-field-hint" data-bad>{t.cloud.loginExpiredNoDate}</span>}
            </div>
          )}
        </div>
      </details>
      <div className="cloud-editor-foot">
        <button type="button" className="pv-btn" onClick={props.onCancel}>
          {t.cloud.cancel}
        </button>
        <button type="button" className="pv-btn accent" disabled={!valid} onClick={() => props.onSave(draft)}>
          {t.cloud.save}
        </button>
      </div>
    </div>
  );
}
