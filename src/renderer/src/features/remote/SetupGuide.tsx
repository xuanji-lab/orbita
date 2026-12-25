/** 教程只教、不动手：命令都由用户自己复制去服务器上跑（setup-guide.ts 拼）。 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { CloudPublicKey, CloudRetention, SshAddressProblem } from "@shared/remote-setup";
import { parsePublicKey } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon, type IconName } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import {
  addressProblemOf,
  authorizeKeyCommand,
  CLAUDE_DEFAULT_RETENTION_DAYS,
  copyText,
  createAccountCommand,
  isAccountName,
  RETENTION_DAYS,
  retentionCommand,
  retentionNoticeOf,
  sshTargetFor,
  switchAccountCommand,
} from "./setup-guide.ts";

/** 一句带状态的话：状态色只在图标上，字是正文（quiet = 次要） */
export function Note(props: { tone: "bad" | "warn" | "ok" | "info" | "wait"; children: ReactNode; quiet?: boolean; role?: "alert" | "status" }) {
  const icon: IconName = props.tone === "bad" || props.tone === "warn" ? "triangle-alert" : props.tone === "ok" ? "circle-check" : props.tone === "wait" ? "loader-circle" : "info";
  return (
    <p className={props.quiet === true ? "cloud-note cloud-secondary" : "cloud-note"} data-tone={props.tone} role={props.role}>
      <Icon name={icon} size={14} strokeWidth={1.8} spin={props.tone === "wait"} />
      <span>{props.children}</span>
    </p>
  );
}

export function Disclosure(props: { open: boolean; onToggle: () => void; children: ReactNode; className?: string }) {
  return (
    <button type="button" className={`pv-btn line cloud-disclosure${props.className === undefined ? "" : ` ${props.className}`}`} aria-expanded={props.open} onClick={props.onToggle}>
      {props.children}
      <Icon name={props.open ? "chevron-up" : "chevron-down"} size={14} strokeWidth={1.8} />
    </button>
  );
}

/** where 不给 = 不是命令。preview 只是平时显示的缩略，复制的永远是全文；prose = 一段话（邀请消息），用正文字 */
export function CopyBox(props: { text: string; where?: { icon: IconName; label: string }; preview?: string; prose?: boolean; tall?: boolean; onCopied?: () => void }) {
  const t = useT();
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="cloud-cmd-block">
      {props.where !== undefined && (
        <span className="cloud-cmd-where cloud-secondary">
          <Icon name={props.where.icon} size={12} strokeWidth={1.8} />
          {props.where.label}
        </span>
      )}
      <div className="cloud-cmd" data-prose={props.prose || undefined} data-tall={props.tall || undefined}>
        <code className={props.prose === true ? undefined : "cloud-mono"}>{props.preview === undefined || open ? props.text : props.preview}</code>
        <button
          type="button"
          className="pv-btn line"
          onClick={() => {
            void copyText((text) => navigator.clipboard.writeText(text), props.text).then((result) => {
              setCopied(result);
              if (result === "copied") props.onCopied?.();
            });
          }}
        >
          <Icon name={copied === "copied" ? "check" : copied === "failed" ? "triangle-alert" : "copy"} size={14} strokeWidth={1.8} />
          {copied === "copied" ? t.cloud.copied : t.cloud.copy}
        </button>
      </div>
      {copied === "failed" && (
        <Note tone="bad" quiet role="status">
          {t.cloud.copyFailed}
        </Note>
      )}
      {props.preview !== undefined && (
        <Disclosure open={open} onToggle={() => setOpen((value) => !value)}>
          {open ? t.cloud.hideCommand : t.cloud.showCommand}
        </Disclosure>
      )}
    </div>
  );
}

function folded(command: string): string {
  return `${command.slice(0, command.indexOf("'") + 1)}…${command.slice(command.lastIndexOf("'"))}`;
}

function SharingNotice() {
  const g = useT().cloud.guide;
  return (
    <div className="cloud-notice" role="note">
      <Note tone="warn">{g.noticeTitle}</Note>
      <p>{g.noticeAccess}</p>
      <p>{g.noticeBilling}</p>
    </div>
  );
}

export type LocalKey = { state: "loading" } | { state: "failed" } | { state: "ready"; key: CloudPublicKey | null };

/** 取第一把校验得过的 */
export function useLocalKey(): [LocalKey, () => void, (key: CloudPublicKey) => void] {
  const [local, setLocal] = useState<LocalKey>({ state: "loading" });
  const refresh = useCallback((): void => {
    setLocal({ state: "loading" });
    api.remoteSetup
      .localKeys()
      .then((keys) => setLocal({ state: "ready", key: keys.find((key) => parsePublicKey(key.line).ok) ?? null }))
      .catch(() => setLocal({ state: "failed" }));
  }, []);
  useEffect(refresh, [refresh]);
  const set = useCallback((key: CloudPublicKey): void => setLocal({ state: "ready", key }), []);
  return [local, refresh, set];
}

/** 「保留更久」打开后的那一块：为什么、谁来跑、命令。目标没写账号时说「Orbita 登录用的账号」；目录路径不安全时只说、不给命令 */
export function RetentionDetail(props: { retention: CloudRetention; home: string; account: string | null }) {
  const t = useT();
  const r = t.cloud.retention;
  const notice = retentionNoticeOf(props.retention.days);
  if (notice === null || notice.kind === "unknown") return null;
  const command = retentionCommand({ dir: props.retention.dir, home: props.home });
  const where = { icon: "server" as const, label: props.account === null ? r.runAsLogin : t.cloud.guide.runOnServerAs(props.account) };
  return (
    <div className="cloud-retention" data-kind="short">
      <p>{r.short(notice.days, notice.isDefault)}</p>
      {command === null ? (
        <p>{r.noCommand}</p>
      ) : (
        <>
          <p>{r.fix(RETENTION_DAYS)}</p>
          <CopyBox text={command} where={where} preview={folded(command)} />
        </>
      )}
    </div>
  );
}

export function AddressHint(props: { problem: SshAddressProblem | null; invalid: string }) {
  const t = useT();
  if (props.problem === null) return null;
  const text = props.problem === "port" ? t.cloud.sshPortInvalid : props.problem === "ipv6-port" ? t.cloud.sshIpv6Port : props.invalid;
  return (
    <span className="cloud-field-hint" data-bad data-problem={props.problem}>
      {text}
    </span>
  );
}

export function ProvideGuide(props: { onBack: () => void; onDone: () => void; onAddHere: (ssh: string) => void }) {
  const t = useT();
  const g = t.cloud.guide;
  const [account, setAccount] = useState("team");
  const [host, setHost] = useState("");
  const [keyText, setKeyText] = useState("");
  /** 框已清空，警告留到下一次输入 */
  const [pastedPrivate, setPastedPrivate] = useState(false);
  const [local] = useLocalKey();
  const accountOk = isAccountName(account);
  const hostTrimmed = host.trim();
  const target = sshTargetFor(account, hostTrimmed);
  const hostProblem = hostTrimmed === "" ? null : addressProblemOf(hostTrimmed, { serverHost: true });
  const parsed = keyText.trim() === "" ? null : parsePublicKey(keyText);
  const admin = { icon: "server" as const, label: g.runOnServerAdmin };
  const asAccount = { icon: "server" as const, label: g.runOnServerAs(account) };
  const createCommand = createAccountCommand(account);
  const switchCommand = switchAccountCommand(account);
  const retentionDefault = retentionCommand("default");
  const onKeyInput = (next: string): void => {
    const check = parsePublicKey(next);
    if (!check.ok && check.problem === "private-key") {
      // 私钥不回显
      setKeyText("");
      setPastedPrivate(true);
      return;
    }
    setKeyText(next);
    setPastedPrivate(false);
  };
  return (
    <div className="cloud-editor cloud-guide" data-path="provide">
      <div className="cloud-editor-title cloud-title">{g.provideTitle}</div>
      <p>{g.provideIntro}</p>
      <label className="cloud-field">
        <span>{g.accountLabel}</span>
        <input
          className="pv-input cloud-mono cloud-account-input"
          value={account}
          maxLength={32}
          aria-invalid={accountOk ? undefined : true}
          onChange={(event) => setAccount(event.target.value)}
        />
        {/* 下一步拿这个名字在服务器上新建账号 */}
        <span className="cloud-field-hint">{g.accountHint}</span>
        {!accountOk && (
          <span className="cloud-field-hint" data-bad>
            {g.accountInvalid}
          </span>
        )}
      </label>
      <ol className="cloud-steps">
        <li className="cloud-step">
          <p className="cloud-step-text">{g.stepAccount}</p>
          {createCommand !== null && <CopyBox text={createCommand} where={admin} />}
          <p className="cloud-field-hint">{g.stepAccountNote}</p>
        </li>
        <li className="cloud-step">
          <p className="cloud-step-text">{g.stepClaude(accountOk ? account : "…")}</p>
          {switchCommand !== null && <CopyBox text={switchCommand} where={admin} />}
        </li>
        <li className="cloud-step">
          <p className="cloud-step-text">{g.stepRetention(CLAUDE_DEFAULT_RETENTION_DAYS, RETENTION_DAYS)}</p>
          {accountOk && retentionDefault !== null && <CopyBox text={retentionDefault} where={asAccount} preview={folded(retentionDefault)} />}
        </li>
        <li className="cloud-step">
          <p className="cloud-step-text">{g.stepKey(accountOk ? account : "…")}</p>
          <span className="cloud-field-row">
            <textarea
              className="pv-input cloud-mono cloud-key-paste"
              value={keyText}
              rows={3}
              spellCheck={false}
              placeholder={g.keyPlaceholder}
              aria-invalid={pastedPrivate || (parsed !== null && !parsed.ok) ? true : undefined}
              onChange={(event) => onKeyInput(event.target.value)}
            />
          </span>
          {local.state === "ready" && local.key !== null && keyText === "" && (
            <button type="button" className="pv-btn line cloud-use-mine" onClick={() => local.key !== null && onKeyInput(local.key.line)}>
              {g.useMine}
            </button>
          )}
          {pastedPrivate ? (
            <span className="cloud-field-hint" data-bad role="alert" data-problem="private-key">
              {g.keyProblem["private-key"]}
            </span>
          ) : parsed === null ? null : parsed.ok ? (
            <>
              {parsed.commentDropped && <span className="cloud-field-hint">{g.commentDropped}</span>}
              {accountOk && <CopyBox text={authorizeKeyCommand(parsed)} where={asAccount} />}
            </>
          ) : parsed.problem === "empty" ? null : (
            <span className="cloud-field-hint" data-bad role="alert" data-problem={parsed.problem}>
              {g.keyProblem[parsed.problem]}
            </span>
          )}
        </li>
        <li className="cloud-step">
          <p className="cloud-step-text">{g.stepTarget}</p>
          <label className="cloud-field">
            <span>{g.hostLabel}</span>
            <input
              className="pv-input cloud-mono"
              value={host}
              placeholder={g.hostPlaceholder}
              aria-invalid={hostProblem !== null ? true : undefined}
              onChange={(event) => setHost(event.target.value)}
            />
            <AddressHint problem={hostProblem} invalid={g.hostInvalid} />
          </label>
          {target === null ? <span className="cloud-field-hint">{g.targetPending}</span> : <CopyBox text={target} />}
          <p className="cloud-field-hint">{g.reach}</p>
        </li>
      </ol>
      <SharingNotice />
      <div className="cloud-editor-foot">
        <button
          type="button"
          className="pv-btn accent"
          disabled={target === null}
          onClick={() => target !== null && props.onAddHere(target)}
        >
          {g.addHere}
        </button>
        <button type="button" className="pv-btn line" onClick={props.onDone}>
          {g.done}
        </button>
        <button type="button" className="pv-btn line cloud-back" onClick={props.onBack}>
          <Icon name="arrow-left" size={14} strokeWidth={1.8} />
          {g.back}
        </button>
      </div>
    </div>
  );
}
