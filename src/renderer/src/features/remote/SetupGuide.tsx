/**
 * 「还没有服务器？怎么准备一台」的教程（2026-12-19 起，2026-12-21 从添加的主路上挪出来，只从添加界面上一条安静的链接进）：
 * 建专用的共享账号（说清为什么不用自己的）→ 切到那个账号装 Claude Code 并登录 → 会话保留天数 → 贴队友的公钥、拿到在服务器上跑的命令
 * → 拿到发给队友的 SSH 地址（并说清两台电脑要能互相连通）；收尾按钮上方一块提醒：拿到这个登录的人看得到那个账号下的一切、
 * Claude Code 用量算谁的。
 *
 * 教程只教、不动手：命令都由用户自己复制去服务器上跑（setup-guide.ts 拼）。这里还放几样别处共用的小件：
 * 可复制的一块（CopyBox）、本机公钥（useLocalKey）、卡上的会话保留天数提示（RetentionNotice）。
 */
import { useCallback, useEffect, useState } from "react";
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

/**
 * 一条可复制的命令（或公钥、SSH 目标）；where 标明在哪儿跑，不给 = 不是命令。
 * preview：多行的长命令（会话保留天数那段 python）平时只显示这一行缩略，可展开看全文；复制的永远是全文
 */
export function CopyBox(props: { text: string; where?: { icon: IconName; label: string }; preview?: string; /** 是一段话（邀请消息）不是命令：正文字体 */ prose?: boolean }) {
  const t = useT();
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="cloud-cmd-block">
      {props.where !== undefined && (
        <span className="cloud-cmd-where">
          <Icon name={props.where.icon} size={12} strokeWidth={1.8} />
          {props.where.label}
        </span>
      )}
      <div className="cloud-cmd" data-prose={props.prose || undefined}>
        <code>{props.preview === undefined || open ? props.text : props.preview}</code>
        <button
          type="button"
          className="pv-btn sm"
          onClick={() => {
            void copyText((text) => navigator.clipboard.writeText(text), props.text).then(setCopied);
          }}
        >
          <Icon name={copied === "copied" ? "check" : copied === "failed" ? "triangle-alert" : "copy"} size={12} strokeWidth={1.8} />
          {copied === "copied" ? t.cloud.copied : t.cloud.copy}
        </button>
      </div>
      {copied === "failed" && (
        <span className="cloud-field-hint" data-bad role="status">
          {t.cloud.copyFailed}
        </span>
      )}
      {props.preview !== undefined && (
        <button type="button" className="notice-exit cloud-cmd-toggle" onClick={() => setOpen((value) => !value)}>
          {open ? t.cloud.hideCommand : t.cloud.showCommand}
        </button>
      )}
    </div>
  );
}

/** 长命令的缩略：python3 -c '…' <目录>（中间那段 python 收起来） */
function folded(command: string): string {
  return `${command.slice(0, command.indexOf("'") + 1)}…${command.slice(command.lastIndexOf("'"))}`;
}

/** 收尾按钮上方的提醒：谁拿到这个登录就看得到什么、Claude Code 的用量算谁的 */
function SharingNotice() {
  const g = useT().cloud.guide;
  return (
    <div className="cloud-notice" role="note">
      <Icon name="triangle-alert" size={14} strokeWidth={1.8} />
      <div>
        <div className="cloud-notice-title">{g.noticeTitle}</div>
        <p>{g.noticeAccess}</p>
        <p>{g.noticeBilling}</p>
      </div>
    </div>
  );
}

export type LocalKey = { state: "loading" } | { state: "failed" } | { state: "ready"; key: CloudPublicKey | null };

/** 本机公钥（主进程读 ~/.ssh 下默认身份的 *.pub）：取第一把校验得过的；refresh 重读；set 直接放上刚生成的那一把 */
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

/**
 * 卡上的会话保留天数提示：Claude Code 会删掉超过这么多天的会话。偏短（默认 30 天或一年以内）时说一句 + 改成 3650 的命令
 * （以 SSH 目标里的账号在服务器上跑；目标没写账号时说「Orbita 登录用的账号」；目录路径不安全时只说、不给命令）；
 * 读不出时中性的一句、不给命令；够长时什么都不说
 */
export function RetentionNotice(props: { computer: string; retention: CloudRetention; home: string; account: string | null }) {
  const t = useT();
  const r = t.cloud.retention;
  const notice = retentionNoticeOf(props.retention.days);
  if (notice === null) return null;
  if (notice.kind === "unknown") {
    return (
      <div className="cloud-retention" data-kind="unknown">
        <p className="cloud-retention-line">
          <Icon name="info" size={12} strokeWidth={1.8} />
          <span>{r.unknown(props.computer)}</span>
        </p>
      </div>
    );
  }
  const command = retentionCommand({ dir: props.retention.dir, home: props.home });
  const where = { icon: "server" as const, label: props.account === null ? r.runAsLogin : t.cloud.guide.runOnServerAs(props.account) };
  return (
    <div className="cloud-retention" data-kind="short">
      <p className="cloud-retention-line">
        <Icon name="clock" size={12} strokeWidth={1.8} />
        <span>{r.short(notice.days, notice.isDefault, props.computer)}</span>
      </p>
      {command === null ? (
        <p className="cloud-retention-next">{r.noCommand}</p>
      ) : (
        <>
          <p className="cloud-retention-next">{r.fix(RETENTION_DAYS)}</p>
          <CopyBox text={command} where={where} preview={folded(command)} />
        </>
      )}
    </div>
  );
}

/**
 * 地址框下面那句（添加、详情 › 编辑、搭建引导共用；problem 来自 setup-guide.ts addressProblemOf）：端口写坏了、IPv6 带端口
 * 各说各的，其余是调用方给的那句笼统的
 */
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

/** 准备一台服务器的四步；「也在这台电脑上添加」带着 SSH 地址回到添加界面 */
export function ProvideGuide(props: { onBack: () => void; onDone: () => void; onAddHere: (ssh: string) => void }) {
  const t = useT();
  const g = t.cloud.guide;
  const [account, setAccount] = useState("team");
  const [host, setHost] = useState("");
  const [keyText, setKeyText] = useState("");
  /** 刚贴进来的是私钥：框已清空，警告留到下一次输入 */
  const [pastedPrivate, setPastedPrivate] = useState(false);
  const [local] = useLocalKey();
  const accountOk = isAccountName(account);
  const hostTrimmed = host.trim();
  const target = sshTargetFor(account, hostTrimmed);
  /** 服务器地址框下面那句：只看去掉首尾空白后的（空的不说） */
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
      // 私钥不回显：不留在框里
      setKeyText("");
      setPastedPrivate(true);
      return;
    }
    setKeyText(next);
    setPastedPrivate(false);
  };
  return (
    <div className="cloud-editor cloud-guide" data-path="provide">
      <div className="cloud-editor-title">{g.provideTitle}</div>
      <p className="set-row-desc cloud-guide-intro">{g.provideIntro}</p>
      <label className="cloud-field">
        <span>{g.accountLabel}</span>
        <input
          className="pv-input cloud-mono cloud-account-input"
          value={account}
          maxLength={32}
          aria-invalid={accountOk ? undefined : true}
          onChange={(event) => setAccount(event.target.value)}
        />
        {/* 名字是自己起的，下一步拿它在服务器上新建账号（2026-12-21 用户卡在这一格） */}
        <span className="cloud-field-hint">{g.accountHint}</span>
        {!accountOk && (
          <span className="cloud-field-hint" data-bad>
            {g.accountInvalid}
          </span>
        )}
      </label>
      <ol className="cloud-steps">
        <li className="cloud-step">
          <p className="cloud-key-text">{g.stepAccount}</p>
          {createCommand !== null && <CopyBox text={createCommand} where={admin} />}
          <p className="cloud-field-hint">{g.stepAccountNote}</p>
        </li>
        <li className="cloud-step">
          <p className="cloud-key-text">{g.stepClaude(accountOk ? account : "…")}</p>
          {switchCommand !== null && <CopyBox text={switchCommand} where={admin} />}
        </li>
        <li className="cloud-step">
          <p className="cloud-key-text">{g.stepRetention(CLAUDE_DEFAULT_RETENTION_DAYS, RETENTION_DAYS)}</p>
          {accountOk && retentionDefault !== null && <CopyBox text={retentionDefault} where={asAccount} preview={folded(retentionDefault)} />}
        </li>
        <li className="cloud-step">
          <p className="cloud-key-text">{g.stepKey(accountOk ? account : "…")}</p>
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
            <button type="button" className="notice-exit cloud-use-mine" onClick={() => local.key !== null && onKeyInput(local.key.line)}>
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
          <p className="cloud-key-text">{g.stepTarget}</p>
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
        <button type="button" className="pv-btn cloud-back" onClick={props.onBack}>
          <Icon name="arrow-left" size={13} strokeWidth={1.8} />
          {g.back}
        </button>
        <span className="cloud-foot-gap" />
        <button type="button" className="pv-btn" onClick={props.onDone}>
          {g.done}
        </button>
        <button
          type="button"
          className="pv-btn accent"
          disabled={target === null}
          onClick={() => target !== null && props.onAddHere(target)}
        >
          {g.addHere}
        </button>
      </div>
    </div>
  );
}
