/**
 * 设置 › 云电脑 › 添加 的搭建引导（2026-12-19）。添加一台云电脑先问一句：服务器是你提供的，还是加入别人的；
 * 第三个同样大小的选项「跳过引导」直接进原来的名字 + SSH 目标表单。编辑已有的一台不走引导。
 *
 * - 提供服务器：建专用的共享账号（说清为什么不用自己的）→ 切到那个账号装 Claude Code 并登录 → 贴队友的公钥、
 *   拿到在服务器上跑的命令 → 拿到发给队友的 SSH 目标（并说清两台电脑要能互相连通）。
 * - 加入别人的：这台电脑有没有公钥（没有就给生成命令）→ 公钥 + 复制 + 「发给管服务器的人」→ 原来的表单与测试连接。
 * - 两条路的收尾按钮上方都有一块提醒：拿到这个登录的人看得到那个账号下的一切；云电脑上的 Claude Code 用量算在
 *   在那里登录的人头上。
 *
 * Orbita 只教、不动手：命令都由用户自己复制去跑（setup-guide.ts 拼，标明在服务器上还是这台电脑上跑、按本机平台写）；
 * 不存密码、不在服务器上跑任何命令、不读私钥——本机只经主进程读 ~/.ssh 下默认身份的 *.pub。
 * 连不上里的 no-key 一条也用这里的 KeyHandoff，不再给一条光秃秃的 ssh-copy-id。
 */
import { useCallback, useEffect, useState } from "react";
import type { CloudPublicKey, CloudRetention } from "@shared/remote-setup";
import { parsePublicKey } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon, type IconName } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import {
  authorizeKeyCommand,
  CLAUDE_DEFAULT_RETENTION_DAYS,
  clientShellOf,
  copyText,
  createAccountCommand,
  isAccountName,
  isServerHost,
  KEYGEN_COMMAND,
  passwordInstallCommand,
  RETENTION_DAYS,
  retentionCommand,
  retentionNoticeOf,
  sshTargetFor,
  switchAccountCommand,
} from "./setup-guide.ts";

/** 选了哪条路（「跳过」= 原来的表单） */
export type GuidePath = "provide" | "join" | "form";

/**
 * 一条可复制的命令（或公钥、SSH 目标）；where 标明在哪儿跑，不给 = 不是命令。
 * preview：多行的长命令（会话保留天数那段 python）平时只显示这一行缩略，可展开看全文；复制的永远是全文
 */
function CopyBox(props: { text: string; where?: { icon: IconName; label: string }; preview?: string }) {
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
      <div className="cloud-cmd">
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

/** 第一问：提供 / 加入 / 跳过，三个一样大的选项 */
export function GuideChooser(props: { onPick: (path: GuidePath) => void; onCancel: () => void }) {
  const t = useT();
  const g = t.cloud.guide;
  const choices: { path: GuidePath; icon: IconName; title: string; hint: string }[] = [
    { path: "provide", icon: "server", title: g.provide, hint: g.provideHint },
    { path: "join", icon: "log-in", title: g.join, hint: g.joinHint },
    { path: "form", icon: "arrow-right", title: g.skip, hint: g.skipHint },
  ];
  return (
    <div className="cloud-editor cloud-guide">
      <div className="cloud-editor-title">{t.cloud.add}</div>
      <p className="set-row-desc cloud-guide-intro">{g.ask}</p>
      <div className="cloud-choices">
        {choices.map((choice) => (
          <button key={choice.path} type="button" className="cloud-choice" data-path={choice.path} onClick={() => props.onPick(choice.path)}>
            <Icon name={choice.icon} size={16} strokeWidth={1.8} />
            <span className="cloud-choice-text">
              <span className="cloud-choice-title">{choice.title}</span>
              <span className="cloud-choice-hint">{choice.hint}</span>
            </span>
          </button>
        ))}
      </div>
      <div className="cloud-editor-foot">
        <button type="button" className="pv-btn" onClick={props.onCancel}>
          {t.cloud.cancel}
        </button>
      </div>
    </div>
  );
}

/** 收尾按钮上方的提醒：谁拿到这个登录就看得到什么、Claude Code 的用量算谁的 */
export function SharingNotice() {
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

type LocalKey = { state: "loading" } | { state: "failed" } | { state: "ready"; key: CloudPublicKey | null };

/** 本机公钥（主进程读 ~/.ssh 下默认身份的 *.pub）：取第一把校验得过的；refresh 重读（生成完密钥后「重新检查」） */
function useLocalKey(): [LocalKey, () => void] {
  const [local, setLocal] = useState<LocalKey>({ state: "loading" });
  const refresh = useCallback((): void => {
    setLocal({ state: "loading" });
    api.remoteSetup
      .localKeys()
      .then((keys) => setLocal({ state: "ready", key: keys.find((key) => parsePublicKey(key.line).ok) ?? null }))
      .catch(() => setLocal({ state: "failed" }));
  }, []);
  useEffect(refresh, [refresh]);
  return [local, refresh];
}

/**
 * 加入的一方：这台电脑的公钥（没有就给生成命令 + 重新检查）、复制、「发给管服务器的人」。
 * 给了 SSH 目标（连不上里的 no-key）时，再给一条「已经能用密码登录时自己加」的命令，按本机平台写
 */
export function KeyHandoff(props: { target: string | null }) {
  const t = useT();
  const g = t.cloud.guide;
  const shell = clientShellOf(api.platform);
  const here = { icon: "monitor" as const, label: g.runHere[shell] };
  const [local, refresh] = useLocalKey();
  const checkAgain = (
    <button type="button" className="pv-btn sm cloud-key-again" onClick={refresh}>
      <Icon name="refresh-cw" size={12} strokeWidth={1.8} />
      {g.checkAgain}
    </button>
  );
  if (local.state === "loading") return <p className="cloud-field-hint">{g.keyChecking}</p>;
  if (local.state === "failed") {
    return (
      <div className="cloud-key">
        <p className="cloud-key-text" data-bad>
          {g.keyFailed}
        </p>
        {checkAgain}
      </div>
    );
  }
  if (local.key === null) {
    return (
      <div className="cloud-key" data-key="none">
        <p className="cloud-key-text">{g.noKey}</p>
        <CopyBox text={KEYGEN_COMMAND} where={here} />
        {checkAgain}
      </div>
    );
  }
  const install = props.target === null ? null : passwordInstallCommand(shell, props.target, local.key.file, local.key.line);
  return (
    <div className="cloud-key" data-key="found">
      <span className="cloud-key-label">{g.keyLabel(local.key.file)}</span>
      <CopyBox text={local.key.line} />
      <p className="cloud-key-text">{g.keySend}</p>
      {install !== null && (
        <>
          <p className="cloud-key-text">{g.passwordAlt}</p>
          <CopyBox text={install} where={here} />
        </>
      )}
    </div>
  );
}

/**
 * 卡上的会话保留天数提示：Claude Code 会删掉超过这么多天的会话。偏短（默认 30 天或一年以内）时说一句 + 改成 3650 的命令
 * （以 SSH 目标里的账号在服务器上跑；目标没写账号时说「Orbita 登录用的账号」；目录路径不安全时只说、不给命令）；
 * 读不出时中性的一句、不给命令；够长时什么都不说
 */
export function RetentionNotice(props: { retention: CloudRetention; home: string; account: string | null }) {
  const t = useT();
  const r = t.cloud.retention;
  const notice = retentionNoticeOf(props.retention.days);
  if (notice === null) return null;
  if (notice.kind === "unknown") {
    return (
      <div className="cloud-retention" data-kind="unknown">
        <p className="cloud-retention-line">
          <Icon name="info" size={12} strokeWidth={1.8} />
          <span>{r.unknown}</span>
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
        <span>{r.short(notice.days, notice.isDefault)}</span>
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

/** 加入一方在表单上面的那一段：说明 + 第 1 步公钥 + 第 2 步提示填 SSH 目标（表单本身是原来的那一块） */
export function JoinLead() {
  const g = useT().cloud.guide;
  return (
    <>
      <p className="set-row-desc cloud-guide-intro">{g.joinIntro}</p>
      <ol className="cloud-steps">
        <li className="cloud-step">
          <KeyHandoff target={null} />
        </li>
        <li className="cloud-step">
          <p className="cloud-key-text">{g.joinTarget}</p>
        </li>
      </ol>
    </>
  );
}

/** 提供服务器的四步；「也在这台电脑上添加」带着 SSH 目标进原来的表单 */
export function ProvideGuide(props: { onBack: () => void; onDone: () => void; onAddHere: (prefill: { name: string; ssh: string }) => void }) {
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
              aria-invalid={hostTrimmed !== "" && !isServerHost(hostTrimmed) ? true : undefined}
              onChange={(event) => setHost(event.target.value)}
            />
            {hostTrimmed !== "" && !isServerHost(hostTrimmed) && (
              <span className="cloud-field-hint" data-bad>
                {g.hostInvalid}
              </span>
            )}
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
          onClick={() => target !== null && props.onAddHere({ name: hostTrimmed, ssh: target })}
        >
          {g.addHere}
        </button>
      </div>
    </div>
  );
}
