/**
 * 设置 › 云电脑（2026-12-05）：让用户不用手改 remote.json 就能连上云电脑。
 *
 * 版式照模型服务页的卡片墙（card-wall.css 的 .pv-cards / .pv-vcard，按钮与输入框用 providers-view.css 的
 * .pv-btn / .pv-input），不另造卡片语言：
 * - 每台云电脑一张卡：名字 + 状态角标、SSH 目标、我在这台上叫什么（可改名）、有没有 Claude Code、
 *   登录目录与有效期（过期醒目，给指引）；连不上时说原因与下一步。卡底「编辑 · 移除」，移除行内二次确认。
 * - 添加 / 编辑在墙下就地展开（不弹窗）：名字、SSH 目标、测试连接（结果就地写）；不能免密登录时给本机公钥与按平台写的
 *   命令（SetupGuide.tsx 的 KeyHandoff），不做密码框（Orbita 不保存密码）。登录目录默认自动，收在「高级」里，没有可用的才自动展开。
 * - 添加先走搭建引导（2026-12-19，SetupGuide.tsx）：提供服务器 / 加入别人的 / 跳过引导直接进表单；编辑不走引导。
 * - 我在每台云电脑上的名字（2026-12-18）：身份按云电脑各算各的，名字由本人起、同一台上不重名。连上一台还没起名的
 *   云电脑（刚添加的、或改版前加的），墙下就地展开起名面板（同添加 / 编辑那一块的版式），说清这个名字是什么、
 *   谁看得到、以后在哪改；预填我在别的云电脑上的名字。名字被占就说被占、请换一个；名册里已经有我（另一台设备
 *   起的）时可以在「这是我」里认领——认领要行内确认（写明会以谁的身份出现），确认句里给出选错时的退路
 *   （移除再添加这台云电脑：本机记着的身份清掉，名册不动）。卡上「改名」打开同一块面板。
 * - 名字太长、含控制 / 方向字符、只有看不见的字符时，在输入框下直接说为什么不能用（空着不用解释）。
 */
import { useEffect, useRef, useState } from "react";
import "../settings/card-wall.css";
import "../settings/providers-view.css";
import "./cloud.css";
import type { CloudComputer, CloudComputerDraft, CloudNameResult, CloudPerson, CloudProbe, CloudSettings, CloudUnreachable } from "@shared/remote-setup";
import { isCloudComputerName, isSshTarget, PERSON_NAME_MAX, personNameProblem } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { SettingGroup } from "../settings/SettingRow";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { healthOf, loginStateOf, needsName, shortDate } from "./cloud-view.ts";
import { GuideChooser, JoinLead, KeyHandoff, ProvideGuide, RetentionNotice, SharingNotice, type GuidePath } from "./SetupGuide.tsx";

/**
 * 添加走到哪一步：ask = 第一问（提供 / 加入 / 跳过）；provide = 提供服务器的引导；join = 加入的引导 + 表单；
 * form = 原来的表单（跳过引导，或从提供服务器那边「也在这台电脑上添加」带着 SSH 目标过来）
 */
type Editing =
  | { kind: "add"; step: "ask" | GuidePath; prefill: { name: string; ssh: string } | null }
  | { kind: "edit"; computer: CloudComputer }
  | null;

const ADD: Editing = { kind: "add", step: "ask", prefill: null };

type Reachable = Extract<CloudProbe, { reachable: true }>;

export function CloudSettingsView(props: { now?: number }) {
  const t = useT();
  const [settings, setSettings] = useState<CloudSettings | null>(null);
  /** 每台的探测结果；undefined = 正在连 */
  const [probes, setProbes] = useState<ReadonlyMap<string, CloudProbe>>(new Map());
  const [editing, setEditing] = useState<Editing>(null);
  /** 卡上点了「改名」的那一台 */
  const [renaming, setRenaming] = useState<string | null>(null);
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
  /**
   * 起名面板给哪一台：点了「改名」的那台；否则第一台连上了却还没起名的（起名是必需的，不等用户去找）。
   * 添加 / 编辑面板开着时先不出，免得两块叠在一起
   */
  const renameTarget = renaming === null ? undefined : computers.find((c) => c.id === renaming);
  const firstUnnamed = computers.find((c) => needsName(probes.get(c.id)));
  const namingComputer = editing !== null ? undefined : (renameTarget ?? firstUnnamed);
  const namingProbe = namingComputer === undefined ? undefined : probes.get(namingComputer.id);
  return (
    <div className="set-page cloud-page">
      <SettingGroup label={t.cloud.title}>
        <p className="set-row-desc cloud-intro">{t.cloud.intro}</p>
        {computers.length === 0 && editing === null ? (
          <PanelEmpty icon="server" hint={t.cloud.emptyHint} exit={{ label: t.cloud.add, onClick: () => setEditing(ADD) }}>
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
                onRename={() => setRenaming(computer.id)}
                onRemove={() => void api.remoteSetup.remove(computer.id).then((next) => apply(next))}
              />
            ))}
            {editing?.kind !== "add" && (
              <button type="button" className="pv-vcard cloud-add" onClick={() => setEditing(ADD)}>
                <Icon name="plus" size={16} strokeWidth={1.8} />
                {t.cloud.add}
              </button>
            )}
          </div>
        )}
        {editing?.kind === "add" && editing.step === "ask" && (
          <GuideChooser onPick={(step) => setEditing({ kind: "add", step, prefill: null })} onCancel={() => setEditing(null)} />
        )}
        {editing?.kind === "add" && editing.step === "provide" && (
          <ProvideGuide
            onBack={() => setEditing(ADD)}
            onDone={() => setEditing(null)}
            onAddHere={(prefill) => setEditing({ kind: "add", step: "form", prefill })}
          />
        )}
        {editing !== null && (editing.kind === "edit" || editing.step === "join" || editing.step === "form") && (
          <CloudEditor
            key={editing.kind === "edit" ? editing.computer.id : `add:${editing.step}`}
            initial={editing.kind === "edit" ? editing.computer : null}
            prefill={editing.kind === "add" ? editing.prefill : null}
            join={editing.kind === "add" && editing.step === "join" ? { onBack: () => setEditing(ADD) } : null}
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
        {namingComputer !== undefined && namingProbe !== undefined && namingProbe.reachable && (
          <IdentityEditor
            key={`${namingComputer.id}:${renameTarget === undefined ? "first" : "rename"}`}
            computer={namingComputer}
            probe={namingProbe}
            renaming={renameTarget !== undefined}
            // 预填：本机记着的这台上的名字（名册被清过时）→ 我在别的云电脑上的名字 → 空
            suggestion={namingComputer.me?.name ?? computers.find((c) => c.id !== namingComputer.id && c.me !== null)?.me?.name ?? ""}
            onCancel={renameTarget === undefined ? undefined : () => setRenaming(null)}
            onDone={(next) => {
              setRenaming(null);
              apply(next, [namingComputer.id]);
            }}
          />
        )}
      </SettingGroup>
    </div>
  );
}

/**
 * 起名 / 改名面板（墙下就地展开，同添加 / 编辑那一块的版式）：说清这个名字是什么、谁看得到、以后在哪改；
 * 名字被占就说被占、请换一个。第一次起名时，名册里已有的人列在「这是我」下面，可以认领（另一台设备上的自己）。
 */
function IdentityEditor(props: {
  computer: CloudComputer;
  probe: Reachable;
  renaming: boolean;
  suggestion: string;
  /** 第一次起名没有取消：起名是必需的 */
  onCancel: (() => void) | undefined;
  onDone: (settings: CloudSettings) => void;
}) {
  const t = useT();
  const { computer, probe } = props;
  const [name, setName] = useState(props.renaming ? (probe.me?.name ?? props.suggestion) : props.suggestion);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** 点了「这是我」里的哪一个、等确认 */
  const [adopting, setAdopting] = useState<CloudPerson | null>(null);
  const nameProblem = personNameProblem(name);
  const valid = nameProblem === null && !(props.renaming && name.trim() === probe.me?.name);
  /** 输入框下的说明：助手 / 调用的失败优先；否则本地校验不过的原因（空着不说） */
  const hint =
    problem ??
    (nameProblem === "too-long"
      ? t.cloud.identityNameProblem["too-long"](PERSON_NAME_MAX)
      : nameProblem === "bad-char" || nameProblem === "invisible"
        ? t.cloud.identityNameProblem[nameProblem]
        : null);
  const others = probe.people.filter((person) => person.id !== probe.me?.id);
  // 面板在卡片墙下面：从侧栏「起个名字」跳过来时卡片多会看不到它，打开时滚进视野并聚焦输入框
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.scrollIntoView({ block: "center" });
    inputRef.current?.focus();
  }, [computer.id]);
  const finish = (result: Promise<CloudNameResult>, attempted: string): void => {
    setBusy(true);
    setProblem(null);
    void result
      .then((outcome) => {
        if (outcome.ok) props.onDone(outcome.settings);
        else if (outcome.failure === "taken") {
          setProblem(props.renaming || others.length === 0 ? t.cloud.identityTaken(attempted) : `${t.cloud.identityTaken(attempted)} ${t.cloud.identityTakenAdopt}`);
        } else setProblem(t.cloud.identityFailed[outcome.failure]);
      })
      .catch((cause: unknown) => setProblem(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  };
  const save = (): void => {
    if (!valid || busy) return;
    const trimmed = name.trim();
    finish(api.remoteSetup.setName({ computerId: computer.id, name: trimmed }), trimmed);
  };
  return (
    <div className="cloud-editor cloud-identity" data-computer={computer.id}>
      <div className="cloud-editor-title">{props.renaming ? t.cloud.identityRenameTitle(computer.name) : t.cloud.identityTitle(computer.name)}</div>
      <p className="set-row-desc cloud-identity-intro">{t.cloud.identityIntro(computer.name)}</p>
      {!props.renaming && <p className="cloud-field-hint">{t.cloud.identityRequired}</p>}
      <label className="cloud-field">
        <span>{t.cloud.identityLabel}</span>
        <span className="cloud-field-row">
          <input
            ref={inputRef}
            className="pv-input cloud-me-input"
            value={name}
            placeholder={t.cloud.identityPlaceholder}
            aria-invalid={hint !== null ? true : undefined}
            onChange={(event) => {
              setName(event.target.value);
              setProblem(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") save();
            }}
          />
          <button type="button" className="pv-btn accent" disabled={!valid || busy} onClick={save}>
            {busy && <Icon name="loader-circle" size={13} spin />}
            {t.cloud.identitySave}
          </button>
        </span>
        {hint !== null && (
          <span className="cloud-field-hint" data-bad role="alert">
            {hint}
          </span>
        )}
      </label>
      {!props.renaming && others.length > 0 && (
        <div className="cloud-field">
          <span>{t.cloud.adoptTitle}</span>
          <span className="cloud-field-hint">{t.cloud.adoptIntro}</span>
          <div className="cloud-people">
            {others.map((person) => (
              <button
                key={person.id}
                type="button"
                className="pv-btn sm"
                disabled={busy}
                aria-pressed={adopting?.id === person.id}
                onClick={() => setAdopting(person)}
              >
                <Icon name="user" size={12} strokeWidth={1.8} />
                {person.name}
              </button>
            ))}
          </div>
          {adopting !== null && (
            <div className="cloud-adopt-confirm" role="alert">
              <span>{t.cloud.adoptAsk(adopting.name, computer.name)}</span>
              <span className="cloud-field-hint">{t.cloud.adoptUndo}</span>
              <span className="cloud-confirm">
                <button
                  type="button"
                  className="notice-exit"
                  disabled={busy}
                  onClick={() => finish(api.remoteSetup.adopt({ computerId: computer.id, personId: adopting.id }), adopting.name)}
                >
                  {t.cloud.adoptConfirm(adopting.name)}
                </button>
                <button type="button" className="notice-exit" disabled={busy} onClick={() => setAdopting(null)}>
                  {t.cloud.cancel}
                </button>
              </span>
            </div>
          )}
        </div>
      )}
      {props.onCancel !== undefined && (
        <div className="cloud-editor-foot">
          <button type="button" className="pv-btn" onClick={props.onCancel}>
            {t.cloud.cancel}
          </button>
        </div>
      )}
    </div>
  );
}

/** 一台云电脑的卡：名字 + 状态、SSH、我是谁、Claude Code、登录目录；连不上时原因与下一步 */
function CloudCard(props: {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  now: number;
  editing: boolean;
  onEdit: () => void;
  onRename: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const { computer, probe } = props;
  /** 名册里的我（连上时）；连不上 / 还在连时用本机记着的那份，不丢 */
  const shownMe = probe !== undefined && probe.reachable && probe.python3 ? probe.me : computer.me;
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
        <dt>{t.cloud.me}</dt>
        <dd data-bad={(shownMe === null && probe !== undefined && probe.reachable && probe.python3) || undefined} data-me>
          {shownMe === null ? (
            t.cloud.meNone
          ) : probe !== undefined && !probe.reachable ? (
            t.cloud.meRemembered(shownMe.name)
          ) : (
            <span className="cloud-me-name">{shownMe.name}</span>
          )}
          {shownMe !== null && probe !== undefined && probe.reachable && probe.python3 && (
            <button type="button" className="notice-exit" onClick={props.onRename}>
              {t.cloud.rename}
            </button>
          )}
        </dd>
        {probe !== undefined && probe.reachable && (
          <>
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
      {probe !== undefined && probe.reachable && probe.retention !== undefined && (
        <RetentionNotice
          retention={probe.retention}
          home={probe.home}
          account={computer.ssh.includes("@") ? (computer.ssh.split("@")[0] ?? null) : null}
        />
      )}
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
  // 看不出（没有凭据文件等）：中性的一行，不报过期、不催登录，照样能发话
  if (state.kind === "unknown") return <dd title={state.dir?.dir}>{t.cloud.loginUnknown}</dd>;
  return (
    <dd data-bad>
      <Icon name="triangle-alert" size={12} strokeWidth={1.8} />
      {state.latest === null || state.latest.expiresAt === null
        ? t.cloud.loginExpiredNoDate
        : t.cloud.loginExpired(shortDate(state.latest.expiresAt, props.now))}
    </dd>
  );
}

/**
 * 连不上：原因说成人话 + 下一步；不能免密登录时给本机公钥（发给管服务器的人）与「已能用密码登录时自己加」的命令，
 * 按本机平台写（Windows 上没有 ssh-copy-id）。原话可展开
 */
function Unreachable(props: { reason: CloudUnreachable; detail: string; ssh: string; compact?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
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
          <KeyHandoff target={props.ssh} />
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

/**
 * 添加 / 编辑：就地展开在卡片墙下面（不弹窗）。加入别人的云电脑（join）时，表单上面多一段公钥引导、
 * 保存按钮上方多一块提醒、底部多一个「上一步」；跳过引导与编辑时就是原来的表单
 */
function CloudEditor(props: {
  initial: CloudComputer | null;
  /** 从「提供服务器」的引导过来：名字与 SSH 目标预填 */
  prefill: { name: string; ssh: string } | null;
  join: { onBack: () => void } | null;
  /** 编辑时这台已有的探测结果（高级里列登录目录候选用） */
  probe: CloudProbe | undefined;
  now: number;
  onCancel: () => void;
  onSave: (draft: CloudComputerDraft) => void;
}) {
  const t = useT();
  const [name, setName] = useState(props.initial?.name ?? props.prefill?.name ?? "");
  const [ssh, setSsh] = useState(props.initial?.ssh ?? props.prefill?.ssh ?? "");
  const [loginDir, setLoginDir] = useState<string | null>(props.initial?.claudeConfigDir ?? null);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<CloudProbe | null>(null);
  const probe = tested ?? props.probe ?? null;
  const sshOk = isSshTarget(ssh.trim());
  const draft: CloudComputerDraft = { name: name.trim(), ssh: ssh.trim(), claudeConfigDir: loginDir };
  const valid = isCloudComputerName(name) && sshOk;
  // 只有候选全是明确过期的才提示（看不出的 unknown 照样能用）
  const noUsable = probe !== null && probe.reachable && probe.loginDirs.length > 0 && probe.loginDirs.every((d) => d.state === "expired");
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
      <div className="cloud-editor-title">
        {props.initial !== null ? `${t.cloud.edit} · ${props.initial.name}` : props.join !== null ? t.cloud.guide.joinTitle : t.cloud.add}
      </div>
      {props.join !== null && <JoinLead />}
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
                <label key={d.dir} data-bad={d.state === "expired" || undefined}>
                  <input type="radio" checked={loginDir === d.dir} onChange={() => setLoginDir(d.dir)} />
                  <span className="cloud-mono">{d.dir}</span>
                  <span className="cloud-sub">
                    {d.state === "unknown"
                      ? t.cloud.loginDirUnknown
                      : d.expiresAt === null
                        ? d.state === "usable"
                          ? t.cloud.loginDirSignedIn
                          : t.cloud.loginExpiredNoDate
                        : d.state === "usable"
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
      {props.join !== null && <SharingNotice />}
      <div className="cloud-editor-foot">
        {props.join !== null && (
          <>
            <button type="button" className="pv-btn cloud-back" onClick={props.join.onBack}>
              <Icon name="arrow-left" size={13} strokeWidth={1.8} />
              {t.cloud.guide.back}
            </button>
            <span className="cloud-foot-gap" />
          </>
        )}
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
