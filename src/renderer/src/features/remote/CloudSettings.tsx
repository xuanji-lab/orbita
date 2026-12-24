/**
 * 设置 › 云电脑（2026-12-05；2026-12-21 起一条路添加、卡片一行）：让用户不用手改 remote.json 就能连上云电脑。
 *
 * - 每台云电脑一行：名字、SSH 地址、我在那里是谁、状态（在线 / 连不上 / 要处理）；连上了的多一个「邀请同事」。
 *   改名、改我的名字、Claude Code 登录目录、会话保留天数、移除、连不上的原因与原话都收在「详情」里。
 * - 添加（AddCloudComputer.tsx）：只问 SSH 地址，连不上就地给下一步，通了就加上、接着起名；
 *   「还没有服务器？怎么准备一台」点开才是原来的教程（SetupGuide.tsx）。编辑（详情里）还是原来的表单。
 * - 邀请同事（InviteSheet.tsx）：可以直接发出去的一段话（含主机指纹）+ 把同事的公钥加到这台云电脑上。
 * - 我在每台云电脑上的名字（2026-12-18）：身份按云电脑各算各的，名字由本人起、同一台上不重名。刚加上的、或连上了却还没起名的
 *   云电脑，墙下就地展开起名面板，说清这个名字是什么、谁看得到、以后在哪改；预填我在别的云电脑上的名字。名字被占就说被占；
 *   名册里已经有我（另一台设备起的）时可以在「这是我」里认领——认领要行内确认，确认句里给出选错时的退路。
 * - 改版前已经配好的云电脑（remote.json 里的老条目）照常显示、照常连，不用做任何迁移。
 */
import { useEffect, useRef, useState } from "react";
import "../settings/providers-view.css";
import "./cloud.css";
import type { CloudComputer, CloudComputerDraft, CloudNameResult, CloudPerson, CloudProbe, CloudSettings } from "@shared/remote-setup";
import { isCloudComputerName, PERSON_NAME_MAX, personNameProblem } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { SettingGroup } from "../settings/SettingRow";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { AddCloudComputer } from "./AddCloudComputer.tsx";
import { Unreachable, Waiting } from "./ConnectHelp.tsx";
import { InviteSheet } from "./InviteSheet.tsx";
import { healthOf, loginStateOf, needsName, shortDate } from "./cloud-view.ts";
import { AddressHint, ProvideGuide, RetentionNotice } from "./SetupGuide.tsx";
import { addressProblemOf, type HostKeyConfirmed } from "./setup-guide.ts";

/** 墙下展开的是哪一块：添加（只问地址）/ 教程 / 编辑某一台 */
type Editing = { kind: "add"; ssh: string } | { kind: "prepare" } | { kind: "edit"; computer: CloudComputer } | null;

type Reachable = Extract<CloudProbe, { reachable: true }>;

export function CloudSettingsView(props: { now?: number }) {
  const t = useT();
  const [settings, setSettings] = useState<CloudSettings | null>(null);
  /** 每台的探测结果；undefined = 正在连 */
  const [probes, setProbes] = useState<ReadonlyMap<string, CloudProbe>>(new Map());
  const [editing, setEditing] = useState<Editing>(null);
  /** 卡上点了「改我的名字」的那一台 */
  const [renaming, setRenaming] = useState<string | null>(null);
  /** 刚加上、接着起名的那一台，与连上了但缺的那一样（一句话） */
  const [justAdded, setJustAdded] = useState<{ id: string; note: string | null } | null>(null);
  /** 点了「邀请同事」的那一台 */
  const [inviting, setInviting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = props.now ?? Date.now();

  /** automatic：打开页面时自己测的那一遍（照旧的短等待、不重试）；其余都跟在人点了什么之后（慢线路上多等、超时再试） */
  const probeAll = (computers: readonly CloudComputer[], automatic = false): void => {
    for (const computer of computers) {
      void api.remoteSetup
        .probe({ id: computer.id, automatic })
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
        probeAll(next.computers, true);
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
   * 起名面板给哪一台：点了「改我的名字」的那台；否则刚加上的那台；否则第一台连上了却还没起名的（起名是必需的，不等用户去找）。
   * 添加 / 编辑 / 邀请开着时先不出，免得几块叠在一起
   */
  const renameTarget = renaming === null ? undefined : computers.find((c) => c.id === renaming);
  const addedTarget = justAdded === null ? undefined : computers.find((c) => c.id === justAdded.id && needsName(probes.get(c.id)));
  const firstUnnamed = computers.find((c) => needsName(probes.get(c.id)));
  const namingComputer = editing !== null || inviting !== null ? undefined : (renameTarget ?? addedTarget ?? firstUnnamed);
  const namingProbe = namingComputer === undefined ? undefined : probes.get(namingComputer.id);
  const invitingComputer = inviting === null ? undefined : computers.find((c) => c.id === inviting);
  const invitingProbe = invitingComputer === undefined ? undefined : probes.get(invitingComputer.id);
  const openAdd = (): void => {
    setInviting(null);
    setEditing({ kind: "add", ssh: "" });
  };
  return (
    <div className="set-page cloud-page">
      <SettingGroup label={t.cloud.title}>
        <p className="set-row-desc cloud-intro">{t.cloud.intro}</p>
        {computers.length === 0 && editing === null ? (
          <PanelEmpty icon="server" hint={t.cloud.emptyHint} exit={{ label: t.cloud.add, onClick: openAdd }}>
            {t.cloud.empty}
          </PanelEmpty>
        ) : (
          <div className="cloud-list">
            {computers.map((computer) => (
              <CloudCard
                key={computer.id}
                computer={computer}
                probe={probes.get(computer.id)}
                now={now}
                editing={editing?.kind === "edit" && editing.computer.id === computer.id}
                onEdit={() => {
                  setInviting(null);
                  setEditing({ kind: "edit", computer });
                }}
                onRename={() => setRenaming(computer.id)}
                onInvite={() => {
                  setEditing(null);
                  setInviting(computer.id);
                }}
                onReprobe={() => apply(settings, [computer.id])}
                onRemove={() => void api.remoteSetup.remove(computer.id).then((next) => apply(next))}
              />
            ))}
            {editing?.kind !== "add" && editing?.kind !== "prepare" && (
              <button type="button" className="pv-btn cloud-add" onClick={openAdd}>
                <Icon name="plus" size={14} strokeWidth={1.8} />
                {t.cloud.add}
              </button>
            )}
          </div>
        )}
        {editing?.kind === "add" && (
          <AddCloudComputer
            key={`add:${editing.ssh}`}
            settings={settings}
            initialSsh={editing.ssh}
            onCancel={() => setEditing(null)}
            onPrepare={() => setEditing({ kind: "prepare" })}
            onAdded={(next, id, note) => {
              setEditing(null);
              setJustAdded({ id, note });
              apply(next, [id]);
            }}
          />
        )}
        {editing?.kind === "prepare" && (
          <ProvideGuide
            onBack={() => setEditing({ kind: "add", ssh: "" })}
            onDone={() => setEditing(null)}
            onAddHere={(ssh) => setEditing({ kind: "add", ssh })}
          />
        )}
        {editing?.kind === "edit" && (
          <CloudEditor
            key={editing.computer.id}
            initial={editing.computer}
            probe={probes.get(editing.computer.id)}
            now={now}
            onCancel={() => setEditing(null)}
            onSave={(draft) => {
              const id = editing.computer.id;
              void api.remoteSetup
                .update({ id, ...draft })
                .then((next) => apply(next, [id]))
                .then(() => setEditing(null));
            }}
          />
        )}
        {invitingComputer !== undefined && invitingProbe !== undefined && invitingProbe.reachable && (
          <InviteSheet key={invitingComputer.id} computer={invitingComputer} probe={invitingProbe} onClose={() => setInviting(null)} />
        )}
        {namingComputer !== undefined && namingProbe !== undefined && namingProbe.reachable && (
          <IdentityEditor
            key={`${namingComputer.id}:${renameTarget === undefined ? "first" : "rename"}`}
            computer={namingComputer}
            probe={namingProbe}
            renaming={renameTarget !== undefined}
            note={renameTarget === undefined && justAdded?.id === namingComputer.id ? justAdded.note : null}
            // 预填：本机记着的这台上的名字（名册被清过时）→ 我在别的云电脑上的名字 → 空
            suggestion={namingComputer.me?.name ?? computers.find((c) => c.id !== namingComputer.id && c.me !== null)?.me?.name ?? ""}
            onCancel={renameTarget === undefined ? undefined : () => setRenaming(null)}
            onDone={(next) => {
              setRenaming(null);
              setJustAdded(null);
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
  /** 刚加上时，连上了但缺的那一样（一句话；没有是 null） */
  note: string | null;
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
      {props.note !== null && (
        <p className="cloud-connect-note" role="status">
          <Icon name="info" size={12} strokeWidth={1.8} />
          <span>{props.note}</span>
        </p>
      )}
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
              if (isFieldSubmitKey(event, "enter")) save();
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

/**
 * 一台云电脑：默认一行（名字、SSH 地址、我是谁、状态；连上了的多「邀请同事」），其余收在「详情」里：
 * Claude Code、登录目录、会话保留天数、连不上的原因与下一步（不接受钥 / 第一次连就地处理）、原话，以及改名、改我的名字、移除
 */
function CloudCard(props: {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  now: number;
  editing: boolean;
  onEdit: () => void;
  onRename: () => void;
  onInvite: () => void;
  onReprobe: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [armed, setArmed] = useState(false);
  /** 在这张卡上确认过主机指纹的那一次（确认之后重测还报第一次连，就不再显示同一屏指纹） */
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  const { computer, probe } = props;
  /** 名册里的我（连上时）；连不上 / 还在连时用本机记着的那份，不丢 */
  const shownMe = probe !== undefined && probe.reachable && probe.python3 ? probe.me : computer.me;
  const health = probe === undefined ? null : healthOf(probe);
  const connected = probe !== undefined && probe.reachable && probe.python3;
  return (
    <div className="cloud-card" data-health={health ?? "checking"} data-editing={props.editing || undefined} data-open={open || undefined}>
      <div className="cloud-row">
        <span className="cloud-row-name">{computer.name}</span>
        <span className="cloud-mono cloud-row-ssh">{computer.ssh}</span>
        <span className="cloud-row-me" data-me data-bad={(shownMe === null && connected) || undefined}>
          {shownMe === null ? t.cloud.meNone : probe !== undefined && !probe.reachable ? t.cloud.meRemembered(shownMe.name) : t.cloud.meIs(shownMe.name)}
        </span>
        <span className="row-trailing cloud-row-trailing">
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
          {connected && (
            <button type="button" className="pv-btn sm" onClick={props.onInvite}>
              <Icon name="user" size={12} strokeWidth={1.8} />
              {t.cloud.invite.action}
            </button>
          )}
          <button type="button" className="pv-btn sm cloud-details-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? t.cloud.hideDetails : t.cloud.details}
            <Icon name={open ? "chevron-up" : "chevron-down"} size={12} strokeWidth={1.8} />
          </button>
        </span>
      </div>
      {open && (
        <div className="cloud-details">
          {probe !== undefined && probe.reachable && (
            <dl className="cloud-facts">
              <dt>{t.cloud.claude}</dt>
              <dd data-bad={probe.claudePath === null || !probe.python3 || undefined}>
                {probe.claudePath === null ? t.cloud.claudeMissing : t.cloud.claudeFound}
                {!probe.python3 && <span className="cloud-sub">{t.cloud.python3Missing}</span>}
              </dd>
              <dt>{t.cloud.login}</dt>
              <LoginFact probe={probe} now={props.now} t={t} />
            </dl>
          )}
          {probe !== undefined && probe.reachable && probe.retention !== undefined && (
            <RetentionNotice
              retention={probe.retention}
              home={probe.home}
              account={computer.ssh.includes("@") ? (computer.ssh.split("@")[0] ?? null) : null}
            />
          )}
          {probe === undefined && <Waiting label={t.cloud.checking} />}
          {probe !== undefined && !probe.reachable && (
            <Unreachable
              reason={probe.reason}
              detail={probe.detail}
              ssh={computer.ssh}
              onRetry={props.onReprobe}
              confirmed={confirmed}
              onConfirmed={(recheck) => {
                setConfirmed({ ssh: computer.ssh, recheck });
                props.onReprobe();
              }}
            />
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
                {shownMe !== null && connected && (
                  <button type="button" className="pv-btn sm" onClick={props.onRename}>
                    {t.cloud.renameMe}
                  </button>
                )}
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
      )}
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
 * 编辑（详情里）：就地展开在卡片下面（不弹窗）：显示名、SSH 地址、测试连接、Claude Code 登录目录（收在「高级」里）
 */
function CloudEditor(props: {
  initial: CloudComputer;
  /** 编辑时这台已有的探测结果（高级里列登录目录候选用） */
  probe: CloudProbe | undefined;
  now: number;
  onCancel: () => void;
  onSave: (draft: CloudComputerDraft) => void;
}) {
  const t = useT();
  const [name, setName] = useState(props.initial.name);
  const [ssh, setSsh] = useState(props.initial.ssh);
  const [loginDir, setLoginDir] = useState<string | null>(props.initial.claudeConfigDir);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<CloudProbe | null>(null);
  /** 在这个表单里确认过主机指纹的那一次 */
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  const probe = tested ?? props.probe ?? null;
  const sshProblem = addressProblemOf(ssh);
  const sshOk = ssh !== "" && sshProblem === null;
  const draft: CloudComputerDraft = { name: name.trim(), ssh: ssh.trim(), claudeConfigDir: loginDir };
  const valid = isCloudComputerName(name) && sshOk;
  // 只有候选全是明确过期的才提示（看不出的 unknown 照样能用）
  const noUsable = probe !== null && probe.reachable && probe.loginDirs.length > 0 && probe.loginDirs.every((d) => d.state === "expired");
  const [advanced, setAdvanced] = useState(false);
  const advancedOpen = advanced || noUsable;
  const test = (): void => {
    if (!sshOk || testing) return;
    setTesting(true);
    setTested(null);
    void api.remoteSetup
      .probe({ draft: { name: name.trim() === "" ? ssh.trim() : name.trim(), ssh: ssh.trim(), claudeConfigDir: loginDir } })
      .then(setTested)
      .finally(() => setTesting(false));
  };
  return (
    <div className="cloud-editor">
      <div className="cloud-editor-title">{`${t.cloud.edit} · ${props.initial.name}`}</div>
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
              if (isFieldSubmitKey(e, "enter")) test();
            }}
          />
          <button type="button" className="pv-btn" disabled={!sshOk || testing} onClick={test}>
            {testing && <Icon name="loader-circle" size={13} spin />}
            {t.cloud.test}
          </button>
        </span>
        <AddressHint problem={sshProblem} invalid={t.cloud.sshInvalid} />
      </label>
      {testing && <Waiting label={t.cloud.checking} />}
      {tested !== null &&
        (tested.reachable ? (
          <p className="cloud-test-ok" role="status">
            <Icon name="circle-check" size={13} strokeWidth={1.8} />
            {t.cloud.testOk}{" "}
            {tested.claudePath === null ? t.cloud.claudeMissing : `${t.cloud.claude} ${t.cloud.claudeFound}`}
          </p>
        ) : (
          <Unreachable
            reason={tested.reason}
            detail={tested.detail}
            ssh={ssh.trim()}
            onRetry={test}
            busy={testing}
            confirmed={confirmed}
            onConfirmed={(recheck) => {
              setConfirmed({ ssh: ssh.trim(), recheck });
              test();
            }}
          />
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
