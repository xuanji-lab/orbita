/** 教程只教、不动手：命令都由用户自己复制去服务器上跑（setup-guide.ts 拼）。 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { CloudPublicKey, CloudRetention, SshAddressProblem } from "@shared/remote-setup";
import { parsePublicKey } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon, type IconName } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import {
  copyText,
  RETENTION_DAYS,
  retentionCommand,
  retentionNoticeOf,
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

