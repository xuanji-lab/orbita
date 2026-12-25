/**
 * 给谁看什么由 cloud-view.ts 定：成员看不到维护用的东西，出了只有管理员能修的问题只说一句该告诉谁。
 * 身份按互联电脑各算各的；remote.json 里的老条目照常显示、照常连，不做迁移。
 */
import { useEffect, useRef, useState } from "react";
import "../settings/providers-view.css";
import "./cloud.css";
import type {
  CloudComputer,
  CloudComputerDraft,
  CloudInvite,
  CloudMark,
  CloudMember,
  CloudNameResult,
  CloudPendingAddition,
  CloudProbe,
  CloudRoute,
  CloudSettings,
} from "@shared/remote-setup";
import { isCloudComputerName, PERSON_NAME_MAX, personNameProblem } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { Menu, type MenuItem } from "../../shell/Menu";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { relativeTime } from "../../shell/relative-time.ts";
import { SettingGroup } from "../settings/SettingRow";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { JoinCloudComputer, NamePicker } from "./JoinCloudComputer.tsx";
import { finishedComputers, nameFormOf, unfinishedRows, type JoinResume } from "./join-flow.ts";
import { UnfinishedRow } from "./UnfinishedRow.tsx";
import { RetryButton, Unreachable, Waiting } from "./ConnectHelp.tsx";
import { InviteSheet } from "./InviteSheet.tsx";
import { RouteGuide } from "./RouteGuide.tsx";
import { routeOf, routeRowOf } from "./route-guide.ts";
import {
  invitesShownOf,
  cloudRowOf,
  osOf,
  statusDetailsOf,
  loginStateOf,
  managersOf,
  memberCaptionOf,
  memberMenuOf,
  memberOrderOf,
  membersOf,
  needsName,
  pendingMemberOf,
  retentionRowOf,
  roleOf,
  rosterStateOf,
  shortDate,
  shownMeOf,
  statusDotOf,
  statusFactOf,
  statusLineOf,
  statusStartsOpen,
  viewerOf,
  type CloudRole,
  type CloudViewer,
  type PendingMember,
  type StatusFact,
} from "./cloud-view.ts";
import { PersonAvatar } from "./PersonAvatar.tsx";
import { PictureChooser } from "./PictureChooser.tsx";
import { pictureOf } from "./person-picture-urls.ts";
import { usePersonPictures } from "./usePersonPictures.ts";
import { osIconOf } from "./os-mark.ts";
import { AddressHint, Disclosure, Note, ProvideGuide, RetentionDetail } from "./SetupGuide.tsx";
import { addressProblemOf, type HostKeyConfirmed } from "./setup-guide.ts";
import { NO_LINES, type AskEditing } from "./ask-orbita.ts";
import { useAskReport } from "./ask-orbita-report.ts";
import { AskOrbitaRow } from "./AskOrbitaRow.tsx";

/** resume = 从「还没加完」接着走 */
type Editing =
  | { kind: "add"; ssh: string; resume: JoinResume | null }
  | { kind: "prepare" }
  | { kind: "edit"; computer: CloudComputer }
  | { kind: "route"; computerId: string }
  | null;

type Reachable = Extract<CloudProbe, { reachable: true }>;

function viewOfComputer(computer: CloudComputer, probe: CloudProbe | undefined, separator: string): { viewer: CloudViewer; managerNames: string } {
  const members = membersOf(probe, computer);
  const role = roleOf(shownMeOf(computer, probe), members?.people ?? null);
  return {
    viewer: viewerOf(role, rosterStateOf(members)),
    managerNames: members === null ? "" : managersOf(members.people).map((person) => person.name).join(separator),
  };
}

export function CloudSettingsView(props: { now?: number }) {
  const t = useT();
  const [settings, setSettings] = useState<CloudSettings | null>(null);
  /** undefined = 正在连 */
  const [probes, setProbes] = useState<ReadonlyMap<string, CloudProbe>>(new Map());
  const [editing, setEditing] = useState<Editing>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [pending, setPending] = useState<CloudPendingAddition[]>([]);
  const [inviting, setInviting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = props.now ?? Date.now();

  /** automatic：打开页面时自己测的那一遍（短等待、不重试）；其余都跟在人点了什么之后（慢线路上多等、超时再试） */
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
    api.remoteSetup.pendingList().then(setPending).catch(() => undefined);
  }, []);

  const askEditing = useRef<AskEditing | null>(null);
  const onListPage = editing?.kind !== "add" && editing?.kind !== "route";
  useAskReport(() => {
    const shown = settings === null ? [] : finishedComputers(settings.computers);
    return {
      page: "list",
      computers: shown.map((computer) => {
        const probe = probes.get(computer.id);
        const view = viewOfComputer(computer, probe, t.cloud.members.nameSeparator);
        return { computer, probe, status: statusLineOf(statusFactOf(probe), view.viewer, view.managerNames, computer.ssh, computer.name, t) };
      }),
      unfinished: settings === null ? [] : unfinishedRows(settings.computers, pending).map((row) => (row.kind === "pending" ? row.addition.name : row.computer.name)),
      loadError: error,
      editing: editing?.kind === "edit" ? askEditing.current : null,
      lines: NO_LINES,
    };
  }, onListPage);

  if (settings === null) {
    return (
      <div className="set-page">
        {error === null ? <PanelEmpty busy>{t.cloud.checking}</PanelEmpty> : <PanelEmpty tone="danger">{error}</PanelEmpty>}
      </div>
    );
  }
  const computers = finishedComputers(settings.computers);
  const unfinished = unfinishedRows(settings.computers, pending);
  const listEmpty = computers.length === 0 && unfinished.length === 0 && editing === null;
  /**
   * 名册被清过的那台不等用户去找，起名是必需的。从没起过名的不在这里：它是一行「还没加完」。
   * 编辑 / 邀请开着时先不出，免得几块叠在一起
   */
  const renameTarget = renaming === null ? undefined : computers.find((c) => c.id === renaming);
  const firstUnnamed = computers.find((c) => needsName(probes.get(c.id)));
  const namingComputer = editing !== null || inviting !== null ? undefined : (renameTarget ?? firstUnnamed);
  const namingProbe = namingComputer === undefined ? undefined : probes.get(namingComputer.id);
  const invitingComputer = inviting === null ? undefined : computers.find((c) => c.id === inviting);
  const invitingProbe = invitingComputer === undefined ? undefined : probes.get(invitingComputer.id);
  /** 不重测整张卡，免得闪成「正在连」 */
  const rosterChanged = (id: string, next: CloudSettings, people: CloudMember[]): void => {
    setSettings(next);
    setProbes((current) => {
      const probe = current.get(id);
      return probe === undefined || !probe.reachable ? current : new Map(current).set(id, { ...probe, people });
    });
  };
  const invitesChanged = (id: string, invites: CloudInvite[]): void => {
    setProbes((current) => {
      const probe = current.get(id);
      return probe === undefined || !probe.reachable ? current : new Map(current).set(id, { ...probe, invites });
    });
  };
  const routeChanged = (id: string, next: CloudSettings, route: CloudRoute): void => {
    setSettings(next);
    setProbes((current) => {
      const probe = current.get(id);
      return probe === undefined || !probe.reachable ? current : new Map(current).set(id, { ...probe, route });
    });
  };
  const openRoute = (id: string): void => {
    setInviting(null);
    setEditing({ kind: "route", computerId: id });
  };
  const openAdd = (): void => {
    setInviting(null);
    setEditing({ kind: "add", ssh: "", resume: null });
  };
  const routeComputer = editing?.kind === "route" ? computers.find((c) => c.id === editing.computerId) : undefined;
  if (routeComputer !== undefined) {
    const routeProbe = probes.get(routeComputer.id);
    const view = viewOfComputer(routeComputer, routeProbe, t.cloud.members.nameSeparator);
    return (
      <div className="set-page cloud-page">
        <RouteGuide
          key={routeComputer.id}
          computer={routeComputer}
          probe={routeProbe}
          viewer={view.viewer}
          managerNames={view.managerNames}
          onBack={() => setEditing(null)}
          onSaved={(next, route) => routeChanged(routeComputer.id, next, route)}
        />
      </div>
    );
  }
  if (editing?.kind === "add") {
    return (
      <div className="set-page cloud-page">
        <JoinCloudComputer
          key={`add:${editing.ssh}:${editing.resume === null ? "" : editing.resume.kind === "pending" ? editing.resume.addition.ssh : editing.resume.computer.id}`}
          settings={settings}
          initialSsh={editing.ssh}
          resume={editing.resume}
          onBack={() => setEditing(null)}
          onPrepare={() => setEditing({ kind: "prepare" })}
          onPending={setPending}
          onDone={(next) => {
            setEditing(null);
            const known = new Set(settings.computers.map((c) => c.id));
            const resumed = editing.resume?.kind === "computer" ? [editing.resume.computer.id] : [];
            apply(next, [...next.computers.filter((c) => !known.has(c.id)).map((c) => c.id), ...resumed]);
            api.remoteSetup.pendingList().then(setPending).catch(() => undefined);
          }}
        />
      </div>
    );
  }
  return (
    <div className="set-page cloud-page">
      <SettingGroup label={t.cloud.title}>
        <p className="cloud-intro cloud-secondary">{t.cloud.intro}</p>
        {listEmpty ? (
          <PanelEmpty icon="server" exit={{ label: t.cloud.add, onClick: openAdd }}>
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
                onRoute={() => openRoute(computer.id)}
                onRemove={() => void api.remoteSetup.remove(computer.id).then((next) => apply(next))}
                onSetMark={(personId, mark, value) =>
                  api.remoteSetup.setMark({ computerId: computer.id, personId, mark, value }).then((result) => {
                    if (!result.ok) {
                      // 我在另一台电脑上被取消了管理员：重新探测一次，名单与菜单跟上
                      if (result.failure === "not-manager") apply(settings, [computer.id]);
                      return t.cloud.members.failed[result.failure](computer.name);
                    }
                    rosterChanged(computer.id, result.settings, result.people);
                    return null;
                  })
                }
                onWithdraw={(inviteId) =>
                  api.remoteSetup.inviteWithdraw({ computerId: computer.id, inviteId }).then((result) => {
                    if (!result.ok) {
                      if (result.failure === "not-allowed") apply(settings, [computer.id]);
                      return t.cloud.members.withdrawFailed;
                    }
                    invitesChanged(computer.id, result.invites);
                    return null;
                  })
                }
                onRemovePerson={(person) =>
                  api.remoteSetup.removePerson({ computerId: computer.id, personId: person.id }).then((result) => {
                    if (!result.ok) {
                      if (result.failure === "not-manager") apply(settings, [computer.id]);
                      return { text: t.cloud.members.failed[result.failure](computer.name), bad: true, detail: "" };
                    }
                    rosterChanged(computer.id, result.settings, result.people);
                    const removed = t.cloud.members.removed;
                    const keys = result.keys;
                    if (keys.state === "deleted") return { text: removed.deleted(person.name, keys.count, computer.name), bad: false, detail: "" };
                    if (keys.state === "failed") return { text: removed.failed(person.name), bad: true, detail: keys.detail };
                    if (keys.state === "shared") return { text: removed.shared(person.name, keys.count), bad: true, detail: "" };
                    return { text: removed[keys.state](person.name, computer.name), bad: true, detail: "" };
                  })
                }
              />
            ))}
            {unfinished.map((row) => (
              <UnfinishedRow
                key={row.kind === "pending" ? `pending:${row.addition.ssh}` : row.computer.id}
                row={row}
                onResume={() => {
                  setInviting(null);
                  setEditing({ kind: "add", ssh: "", resume: row });
                }}
                onPendingChanged={setPending}
                onSettingsChanged={(next) => apply(next)}
              />
            ))}
            {editing?.kind !== "prepare" && (
              <AskOrbitaRow
                lead={
                  <button type="button" className="pv-btn line cloud-add" onClick={openAdd}>
                    <Icon name="plus" size={14} strokeWidth={1.8} />
                    {t.cloud.add}
                  </button>
                }
              />
            )}
          </div>
        )}
        {editing?.kind === "prepare" && (
          <ProvideGuide
            onBack={() => setEditing({ kind: "add", ssh: "", resume: null })}
            onDone={() => setEditing(null)}
            onAddHere={(ssh) => setEditing({ kind: "add", ssh, resume: null })}
          />
        )}
        {editing?.kind === "edit" && (
          <CloudEditor
            key={editing.computer.id}
            askRef={askEditing}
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
          <InviteSheet
            key={invitingComputer.id}
            computer={invitingComputer}
            probe={invitingProbe}
            route={routeOf(invitingComputer, invitingProbe)}
            {...viewOfComputer(invitingComputer, invitingProbe, t.cloud.members.nameSeparator)}
            onRoute={() => openRoute(invitingComputer.id)}
            onInvites={(invites) => invitesChanged(invitingComputer.id, invites)}
            onClose={() => setInviting(null)}
          />
        )}
        {namingComputer !== undefined && namingProbe !== undefined && namingProbe.reachable && (
          <IdentityEditor
            key={`${namingComputer.id}:${renameTarget === undefined ? "first" : "rename"}`}
            computer={namingComputer}
            probe={namingProbe}
            renaming={renameTarget !== undefined}
            // 本机记着的名字（名册被清过时）→ 我在别的互联电脑上的名字 → 空
            suggestion={namingComputer.me?.name ?? computers.find((c) => c.id !== namingComputer.id && c.me !== null)?.me?.name ?? ""}
            onCancel={renameTarget === undefined ? undefined : () => setRenaming(null)}
            onDone={(next) => {
              setRenaming(null);
              apply(next, [namingComputer.id]);
            }}
          />
        )}
        {(listEmpty || editing?.kind === "prepare") && <AskOrbitaRow />}
      </SettingGroup>
    </div>
  );
}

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
  const [pickedId, setPickedId] = useState<string | null>(null);
  const view = nameFormOf({ people: probe.people, meId: probe.me?.id ?? null, pickedId, renaming: props.renaming });
  const nameProblem = personNameProblem(name);
  const valid = nameProblem === null && !(props.renaming && name.trim() === probe.me?.name);
  /** 助手 / 调用的失败优先；空着不说 */
  const hint =
    problem ??
    (nameProblem === "too-long"
      ? t.cloud.identityNameProblem["too-long"](PERSON_NAME_MAX)
      : nameProblem === "bad-char" || nameProblem === "invisible"
        ? t.cloud.identityNameProblem[nameProblem]
        : null);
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
          setProblem(view.names.length === 0 ? t.cloud.identityTaken(attempted, computer.name) : `${t.cloud.identityTaken(attempted, computer.name)} ${t.cloud.identityTakenAdopt}`);
        } else setProblem(t.cloud.identityFailed[outcome.failure](computer.name));
      })
      .catch((cause: unknown) => setProblem(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  };
  const save = (): void => {
    if (!valid || busy) return;
    const trimmed = name.trim();
    setPickedId(null);
    finish(api.remoteSetup.setName({ computerId: computer.id, name: trimmed }), trimmed);
  };
  return (
    <div className="cloud-editor cloud-identity" data-computer={computer.id}>
      <div className="cloud-editor-title cloud-title">{props.renaming ? t.cloud.identityRenameTitle(computer.name) : t.cloud.identityTitle(computer.name)}</div>
      <p>{t.cloud.identityIntro}</p>
      <div className="cloud-field">
        <span className="cloud-field-row">
          <input
            ref={inputRef}
            className="pv-input cloud-me-input"
            value={name}
            aria-label={t.cloud.identityLabel}
            placeholder={t.cloud.identityPlaceholder}
            aria-invalid={hint !== null ? true : undefined}
            onChange={(event) => {
              setName(event.target.value);
              setProblem(null);
              setPickedId(null);
            }}
            onKeyDown={(event) => {
              if (isFieldSubmitKey(event, "enter")) save();
            }}
          />
          <button type="button" className={view.saveIsPrimary ? "pv-btn accent" : "pv-btn line"} data-role="save" disabled={!valid || busy} onClick={save}>
            {busy && pickedId === null && <Icon name="loader-circle" size={14} spin />}
            {t.cloud.identitySave}
          </button>
        </span>
        {hint !== null && (
          <span className="cloud-field-hint" data-bad role="alert">
            {hint}
          </span>
        )}
      </div>
      <NamePicker
        view={view}
        busy={busy}
        onPick={setPickedId}
        onCancel={() => setPickedId(null)}
        onConfirm={(choice) => finish(api.remoteSetup.adopt({ computerId: computer.id, personId: choice.personId }), choice.name)}
      />
      {props.onCancel !== undefined && (
        <div className="cloud-editor-foot">
          <button type="button" className="pv-btn line" onClick={props.onCancel}>
            {t.cloud.cancel}
          </button>
        </div>
      )}
    </div>
  );
}

/** 归属靠「在同一张卡里」表达，不靠缩进 */
function CloudCard(props: {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  now: number;
  editing: boolean;
  onEdit: () => void;
  onRename: () => void;
  onInvite: () => void;
  onReprobe: () => void;
  onRoute: () => void;
  onRemove: () => void;
  /** 回没改成的那一句（改成了是 null） */
  onSetMark: (personId: string, mark: CloudMark, value: boolean) => Promise<string | null>;
  /** 成了也有一句：钥匙那一半怎样了 */
  onRemovePerson: (person: CloudMember) => Promise<RemovalNotice>;
  /** 回没撤成的那一句 */
  onWithdraw: (inviteId: string) => Promise<string | null>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  /** null = 照默认（出了事展开，没事收着） */
  const [statusOpen, setStatusOpen] = useState<boolean | null>(null);
  const [reveal, setReveal] = useState(0);
  const statusRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (reveal > 0) statusRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [reveal]);
  const { computer, probe } = props;
  const row = cloudRowOf(computer, probe);
  const members = membersOf(probe, computer);
  const me = shownMeOf(computer, probe);
  const role = roleOf(me, members?.people ?? null);
  const { viewer, managerNames } = viewOfComputer(computer, probe, t.cloud.members.nameSeparator);
  const fact = statusFactOf(probe);
  const line = statusLineOf(fact, viewer, managerNames, computer.ssh, computer.name, t);
  const live = probe !== undefined && probe.reachable && probe.python3;
  return (
    <div className="cloud-item" data-editing={props.editing || undefined} data-open={open || undefined}>
      <div className="cloud-card">
        <div className="cloud-row">
          {/* 出了事的小点挂在图标右上角：一个记号，不在名字旁另起一个 */}
          <span className="cloud-os">
            <span className="cloud-os-icon" role="img" title={t.cloud.os[row.os]} aria-label={t.cloud.os[row.os]}>
              <Icon name={osIconOf(row.os)} size={16} strokeWidth={1.8} />
            </span>
            {row.dot !== null && (
              <button
                type="button"
                className="cloud-dot"
                data-tone={row.dot}
                title={line}
                aria-label={line}
                onClick={() => {
                  setOpen(true);
                  setStatusOpen(true);
                  setReveal((n) => n + 1);
                }}
              />
            )}
          </span>
          <span className="cloud-row-name cloud-title">{computer.name}</span>
          {row.count !== null && <span className="cloud-row-count cloud-secondary">{t.cloud.peopleCount(row.count)}</span>}
          <span className="row-trailing cloud-row-trailing">
            {row.invite && (
              <button type="button" className="pv-btn line" onClick={props.onInvite}>
                <Icon name="user" size={14} strokeWidth={1.8} />
                {t.cloud.invite.action}
              </button>
            )}
            <button
              type="button"
              className="quiet-control cloud-row-toggle"
              aria-expanded={open}
              aria-label={open ? t.cloud.hideDetails : t.cloud.details}
              title={open ? t.cloud.hideDetails : t.cloud.details}
              onClick={() => setOpen((v) => !v)}
            >
              <Icon name={open ? "chevron-up" : "chevron-down"} size={14} strokeWidth={1.8} />
            </button>
          </span>
        </div>
        {open && members !== null && members.people.length > 0 && (
            <MembersSection
              computer={computer}
              people={members.people}
              meId={me?.id ?? null}
              role={role}
              staleSince={members.staleSince}
              live={live && members.staleSince === null}
              onRename={props.onRename}
              onSetMark={props.onSetMark}
              onRemovePerson={props.onRemovePerson}
              invites={invitesShownOf(probe?.reachable === true ? probe.invites : undefined, row.invite && live && members.staleSince === null, props.now)}
              onWithdraw={props.onWithdraw}
            />
        )}
        {open && (
          <StatusSection
            ref={statusRef}
            computer={computer}
            probe={probe}
            fact={fact}
            viewer={viewer}
            line={line}
            now={props.now}
            open={statusOpen ?? statusStartsOpen(fact)}
            onToggle={() => setStatusOpen(!(statusOpen ?? statusStartsOpen(fact)))}
            onEdit={props.onEdit}
            onReprobe={props.onReprobe}
            onRoute={props.onRoute}
            onRemove={props.onRemove}
          />
        )}
      </div>
    </div>
  );
}

/** tone bad = 他还连得上（钥匙没删成）；detail = 写 authorized_keys 时的原话 */
interface RemovalNotice {
  text: string;
  bad: boolean;
  detail: string;
}

/** 连不上时是本机记着的那份，只读 */
function MembersSection(props: {
  computer: CloudComputer;
  people: readonly CloudMember[];
  meId: string | null;
  role: CloudRole;
  staleSince: number | null;
  live: boolean;
  onRename: () => void;
  onSetMark: (personId: string, mark: CloudMark, value: boolean) => Promise<string | null>;
  onRemovePerson: (person: CloudMember) => Promise<RemovalNotice>;
  invites: readonly { id: string; hoursLeft: number }[];
  onWithdraw: (inviteId: string) => Promise<string | null>;
}) {
  const t = useT();
  const words = t.cloud.members;
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<RemovalNotice | null>(null);
  const [asked, setAsked] = useState<PendingMember | null>(null);
  const [choosing, setChoosing] = useState(false);
  const pictures = usePersonPictures();
  const pending = pendingMemberOf(asked, props.people, props.meId, props.role, props.live);
  // 确认不作数了就清掉，免得之后条件又满足时冒出一条旧的
  useEffect(() => {
    if (asked !== null && pending === null) setAsked(null);
  }, [asked, pending]);
  const run = (personId: string, work: () => Promise<void>): void => {
    setAsked(null);
    setBusy(personId);
    setProblem(null);
    setNotice(null);
    void work()
      .catch((cause: unknown) => setProblem(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(null));
  };
  const mark = (person: CloudMember, which: CloudMark, value: boolean): void =>
    run(person.id, () => props.onSetMark(person.id, which, value).then(setProblem));
  const remove = (person: CloudMember): void => run(person.id, () => props.onRemovePerson(person).then(setNotice));
  const menuOf = (person: CloudMember): MenuItem[] =>
    memberMenuOf(person, props.people, props.meId, props.role, props.live).flatMap((item): MenuItem[] => {
      switch (item.kind) {
        case "make-manager":
          return [{ id: item.kind, label: words.makeManager, onSelect: () => mark(person, "manager", true) }];
        case "unset-manager":
          return [{ id: item.kind, label: words.unsetManager, onSelect: () => mark(person, "manager", false) }];
        case "grant-invite":
          return [{ id: item.kind, label: words.grantInvite, onSelect: () => mark(person, "invite", true) }];
        case "revoke-invite":
          return [{ id: item.kind, label: words.revokeInvite, onSelect: () => mark(person, "invite", false) }];
        case "remove":
          return [
            { id: "rule", label: "", rule: true },
            { id: item.kind, label: words.remove, danger: true, onSelect: () => setAsked({ kind: "remove", personId: person.id }) },
          ];
        case "rename-me":
          return [{ id: item.kind, label: t.cloud.renameMe, onSelect: props.onRename }];
        case "picture-me":
          return [{ id: item.kind, label: words.changePicture, onSelect: () => setChoosing(true) }];
        case "step-down":
          return [{ id: item.kind, label: words.stepDownMe, onSelect: () => setAsked({ kind: "step-down", personId: person.id }) }];
        case "step-down-blocked":
          return [{ id: item.kind, label: words.stepDownMe, subLabel: words.lastManager, disabled: true }];
      }
    });
  const pendingPerson = pending === null ? undefined : props.people.find((person) => person.id === pending.personId);
  const meName = props.people.find((person) => person.id === props.meId)?.name ?? null;
  return (
    <div className="cloud-section cloud-members" data-stale={props.staleSince !== null || undefined}>
      <div className="cloud-section-title cloud-secondary">{words.title}</div>
      {props.staleSince !== null && <p className="cloud-field-hint">{words.stale(relativeTime(props.staleSince, t))}</p>}
      <ul className="cloud-people-grid">
        {memberOrderOf(props.people, props.meId).map((person) => {
          const items = menuOf(person);
          const caption = memberCaptionOf(person, props.meId)
            .map((part) => words[part])
            .join(words.captionSeparator);
          return (
            <li key={person.id} className="cloud-person" data-busy={busy === person.id || undefined}>
              {person.id === props.meId ? (
                <button
                  type="button"
                  className="cloud-person-picture"
                  aria-label={words.changePicture}
                  title={words.changePicture}
                  onClick={() => setChoosing(true)}
                >
                  <PersonAvatar name={person.name} size={32} picture={pictureOf(pictures, props.computer.name, person.id, props.meId)} />
                </button>
              ) : (
                <PersonAvatar name={person.name} size={32} picture={pictureOf(pictures, props.computer.name, person.id, props.meId)} />
              )}
              <span className="cloud-person-text">
                <span className="cloud-person-name">{person.name}</span>
                {caption !== "" && <span className="cloud-person-caption cloud-secondary">{caption}</span>}
              </span>
              {busy === person.id && <Icon name="loader-circle" size={14} spin />}
              {items.length > 0 && busy !== person.id && (
                <Menu
                  items={items}
                  panelMinWidth={160}
                  trigger={({ open, toggle }) => (
                    <button
                      type="button"
                      className="quiet-control cloud-person-more"
                      data-open={open || undefined}
                      aria-label={words.more(person.name)}
                      title={words.more(person.name)}
                      disabled={busy !== null}
                      onClick={toggle}
                    >
                      <Icon name="ellipsis-vertical" size={14} strokeWidth={1.8} />
                    </button>
                  )}
                />
              )}
            </li>
          );
        })}
        {props.invites.map((invite) => (
          <li key={invite.id} className="cloud-person cloud-person-invite" data-invite={invite.id} data-busy={busy === invite.id || undefined}>
            <span className="cloud-invite-mark" aria-hidden="true">
              <Icon name="user" size={16} strokeWidth={1.8} />
            </span>
            <span className="cloud-person-text cloud-secondary">{words.inviting(invite.hoursLeft)}</span>
            <button type="button" className="pv-btn line" disabled={busy !== null} onClick={() => run(invite.id, () => props.onWithdraw(invite.id).then(setProblem))}>
              {busy === invite.id && <Icon name="loader-circle" size={14} spin />}
              {words.withdraw}
            </button>
          </li>
        ))}
      </ul>
      {choosing && meName !== null && <PictureChooser name={meName} onClose={() => setChoosing(false)} />}
      {pending !== null && pendingPerson !== undefined && (
        <div className="cloud-confirm cloud-member-confirm" role="alert">
          <p>
            {pending.kind === "step-down"
              ? words.stepDownAsk
              : pendingPerson.hasKey
                ? words.removeAsk.key(pendingPerson.name, props.computer.name)
                : words.removeAsk.noKey(pendingPerson.name, props.computer.name)}
          </p>
          <span className="cloud-actions">
            <button
              type="button"
              className="pv-btn danger-solid"
              disabled={busy !== null}
              onClick={() => (pending.kind === "step-down" ? mark(pendingPerson, "manager", false) : remove(pendingPerson))}
            >
              {pending.kind === "step-down" ? words.stepDownConfirm : words.removeConfirm}
            </button>
            <button type="button" className="pv-btn line" disabled={busy !== null} onClick={() => setAsked(null)}>
              {pending.kind === "step-down" ? words.stepDownKeep : words.removeKeep}
            </button>
          </span>
        </div>
      )}
      {notice !== null && <RemovalLine notice={notice} />}
      {problem !== null && (
        <span className="cloud-field-hint" data-bad role="alert">
          {problem}
        </span>
      )}
    </div>
  );
}

function RemovalLine(props: { notice: RemovalNotice }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="cloud-removed" role="status" data-bad={props.notice.bad || undefined}>
      <Note tone={props.notice.bad ? "warn" : "ok"}>{props.notice.text}</Note>
      {props.notice.detail !== "" && (
        <Disclosure open={open} onToggle={() => setOpen((v) => !v)}>
          {open ? t.cloud.hideDetail : t.cloud.showDetail}
        </Disclosure>
      )}
      {open && <pre className="cloud-detail cloud-mono">{props.notice.detail}</pre>}
    </div>
  );
}

/** 连不上的原因谁都看得到：那是这台电脑自己的连接，不是互联电脑上的维护 */
function StatusSection(props: {
  ref: React.Ref<HTMLDivElement>;
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  fact: StatusFact;
  viewer: CloudViewer;
  line: string;
  now: number;
  open: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onReprobe: () => void;
  onRoute: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const [longer, setLonger] = useState(false);
  /** 确认之后重测还报第一次连，就不再显示同一屏指纹 */
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  const { computer, probe } = props;
  const dot = statusDotOf(props.fact);
  const os = osOf(computer, probe);
  const retention = probe !== undefined && probe.reachable && probe.python3 ? retentionRowOf(probe.retention, props.viewer) : null;
  const details = statusDetailsOf(props.fact, probe, props.viewer);
  const routeRow = routeRowOf(routeOf(computer, probe), props.viewer);
  return (
    <div ref={props.ref} className="cloud-section cloud-status" data-tone={dot ?? (props.fact.kind === "checking" ? "checking" : "ok")}>
      <button type="button" className="cloud-status-head" aria-expanded={props.open} onClick={props.onToggle}>
        {/* 点在卡头系统图标那一列、展开键在卡头展开键那一列 */}
        <span className="cloud-status-mark" aria-hidden="true">
          <span className="cloud-status-dot" />
        </span>
        <span className="cloud-status-line">{props.line}</span>
        <span className="cloud-status-toggle" aria-hidden="true">
          <Icon name={props.open ? "chevron-up" : "chevron-down"} size={14} strokeWidth={1.8} />
        </span>
      </button>
      {props.open && (
        <div className="cloud-status-body">
          <dl className="cloud-facts">
            <dt>{t.cloud.address}</dt>
            <dd>{computer.ssh}</dd>
            <dt>{t.cloud.route.label}</dt>
            <dd className="route-fact" data-route-row={routeRow.kind === "set" ? routeRow.route : "unset"}>
              <span>{routeRow.kind === "set" ? t.cloud.route.kind[routeRow.route] : routeRow.pick ? t.cloud.route.unset : t.cloud.route.unsetMember}</span>
              {(routeRow.kind === "set" || routeRow.pick) && (
                <button type="button" className="pv-btn line route-fact-link" onClick={props.onRoute}>
                  {routeRow.kind === "set" ? (routeRow.link === "team" ? t.cloud.route.linkTeam : t.cloud.route.linkMine) : t.cloud.route.unsetPick}
                  <Icon name="chevron-right" size={14} strokeWidth={1.8} />
                </button>
              )}
            </dd>
            {os !== "unknown" && (
              <>
                <dt>{t.cloud.osLabel}</dt>
                <dd>{t.cloud.os[os]}</dd>
              </>
            )}
            {/* 头一行说过的不再说（statusDetailsOf） */}
            {details.claude && (
              <>
                <dt>{t.cloud.claude}</dt>
                <dd data-bad>
                  <Icon name="triangle-alert" size={14} strokeWidth={1.8} />
                  {t.cloud.claudeMissing(computer.name)}
                </dd>
              </>
            )}
            {details.login !== null && probe !== undefined && probe.reachable && <LoginRow probe={probe} computer={computer.name} how={details.login} now={props.now} t={t} />}
            {retention !== null && (
              <>
                <dt>{t.cloud.retention.label}</dt>
                <dd data-retention={retention.value.kind}>
                  <span>{retention.value.kind === "days" ? t.cloud.retention.value(retention.value.days) : t.cloud.retention.unknownValue}</span>
                  {retention.longer && (
                    <Disclosure open={longer} onToggle={() => setLonger((v) => !v)}>
                      {t.cloud.retention.longer}
                    </Disclosure>
                  )}
                </dd>
              </>
            )}
          </dl>
          {retention !== null && retention.longer && longer && probe !== undefined && probe.reachable && probe.retention !== undefined && (
            <RetentionDetail retention={probe.retention} home={probe.home} account={computer.ssh.includes("@") ? (computer.ssh.split("@")[0] ?? null) : null} />
          )}
          {probe === undefined && <Waiting label={t.cloud.checking} />}
          {/* 修好之后在这里再测一次 */}
          {details.retry && <RetryButton onRetry={props.onReprobe} />}
          {probe !== undefined && !probe.reachable && (
            <Unreachable
              headline
              reason={probe.reason}
              detail={probe.detail}
              ssh={computer.ssh}
              computer={computer.name}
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
              <div className="cloud-confirm" role="alert">
                <p>{t.cloud.removeAsk(computer.name)}</p>
                <span className="cloud-actions">
                  <button type="button" className="pv-btn danger-solid" onClick={props.onRemove}>
                    {t.cloud.removeConfirm}
                  </button>
                  <button type="button" className="pv-btn line" onClick={() => setArmed(false)}>
                    {t.cloud.cancel}
                  </button>
                </span>
              </div>
            ) : (
              <>
                <button type="button" className="pv-btn line" onClick={props.onEdit}>
                  {t.cloud.edit}
                </button>
                <button type="button" className="pv-btn line cloud-remove" onClick={() => setArmed(true)}>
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

function LoginRow(props: { probe: Extract<CloudProbe, { reachable: true }>; computer: string; how: "full" | "expired-on" | "dir" | "keychain"; now: number; t: Messages }) {
  const { t } = props;
  const state = loginStateOf(props.probe);
  if (props.how === "expired-on" && state.kind === "expired") {
    if (state.latest === null) return null;
    return (
      <>
        <dt>{t.cloud.login}</dt>
        <dd data-bad>
          <Icon name="triangle-alert" size={14} strokeWidth={1.8} />
          {state.latest.expiresAt !== null && t.cloud.loginExpiredOn(shortDate(state.latest.expiresAt, props.now))}
          <span className="cloud-sub cloud-secondary">{state.latest.dir}</span>
        </dd>
      </>
    );
  }
  if (props.how === "keychain" && state.kind === "unknown") {
    return (
      <>
        <dt>{t.cloud.login}</dt>
        <dd>
          {t.cloud.loginUnknownKeychain(props.computer)}
          {state.dir !== null && <span className="cloud-sub cloud-secondary">{state.dir.dir}</span>}
        </dd>
      </>
    );
  }
  if (props.how === "dir" && state.kind === "unknown") {
    if (state.dir === null) return null;
    return (
      <>
        <dt>{t.cloud.login}</dt>
        <dd>{state.dir.dir}</dd>
      </>
    );
  }
  return (
    <>
      <dt>{t.cloud.login}</dt>
      <LoginFact probe={props.probe} computer={props.computer} now={props.now} t={t} />
    </>
  );
}

function LoginFact(props: { probe: Extract<CloudProbe, { reachable: true }>; computer: string; now: number; t: Messages }) {
  const { t } = props;
  const state = loginStateOf(props.probe);
  if (state.kind === "ok") {
    return (
      <dd title={state.dir.dir}>{state.dir.expiresAt === null ? t.cloud.loginValidNoDate : t.cloud.loginValid(shortDate(state.dir.expiresAt, props.now))}</dd>
    );
  }
  // 看不出不报过期、不催登录，照样能发话
  if (state.kind === "unknown") {
    return <dd title={state.dir?.dir}>{props.probe.os === "macos" ? t.cloud.loginUnknownKeychain(props.computer) : t.cloud.loginUnknown}</dd>;
  }
  return (
    <dd data-bad>
      <Icon name="triangle-alert" size={14} strokeWidth={1.8} />
      {state.latest === null || state.latest.expiresAt === null
        ? t.cloud.loginExpiredNoDate(props.computer)
        : t.cloud.loginExpired(shortDate(state.latest.expiresAt, props.now), props.computer)}
      {state.latest !== null && <span className="cloud-sub cloud-secondary">{state.latest.dir}</span>}
    </dd>
  );
}

function CloudEditor(props: {
  askRef: React.RefObject<AskEditing | null>;
  initial: CloudComputer;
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
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  const probe = tested ?? props.probe ?? null;
  const sshProblem = addressProblemOf(ssh);
  const sshOk = ssh !== "" && sshProblem === null;
  const draft: CloudComputerDraft = { name: name.trim(), ssh: ssh.trim(), claudeConfigDir: loginDir };
  const valid = isCloudComputerName(name) && sshOk;
  // 看不出的 unknown 照样能用
  const noUsable = probe !== null && probe.reachable && probe.loginDirs.length > 0 && probe.loginDirs.every((d) => d.state === "expired");
  const [advanced, setAdvanced] = useState(false);
  const advancedOpen = advanced || noUsable;
  const { askRef } = props;
  useEffect(() => {
    askRef.current = { name: props.initial.name, ssh: ssh.trim(), tested };
  });
  useEffect(
    () => () => {
      askRef.current = null;
    },
    [askRef],
  );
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
      <div className="cloud-editor-title cloud-title">{`${t.cloud.edit} · ${props.initial.name}`}</div>
      <label className="cloud-field">
        <span>{t.cloud.nameLabel}</span>
        <input className="pv-input" value={name} placeholder={t.cloud.namePlaceholder} maxLength={40} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="cloud-field">
        <span>{t.cloud.sshField}</span>
        <span className="cloud-field-row">
          <input
            className="pv-input"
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
          <button type="button" className="pv-btn line" disabled={!sshOk || testing} onClick={test}>
            {testing && <Icon name="loader-circle" size={14} spin />}
            {t.cloud.test}
          </button>
        </span>
        <AddressHint problem={sshProblem} invalid={t.cloud.sshInvalid} />
      </label>
      {testing && <Waiting label={t.cloud.checking} />}
      {tested !== null &&
        (tested.reachable ? (
          <Note tone="ok" role="status">
            {`${t.cloud.testOk} ${t.cloud.claude} ${tested.claudePath === null ? t.cloud.claudeMissing(props.initial.name) : t.cloud.claudeFound}`}
          </Note>
        ) : (
          <Unreachable
            reason={tested.reason}
            detail={tested.detail}
            ssh={ssh.trim()}
            computer={props.initial.name}
            onRetry={test}
            busy={testing}
            confirmed={confirmed}
            onConfirmed={(recheck) => {
              setConfirmed({ ssh: ssh.trim(), recheck });
              test();
            }}
          />
        ))}
      <Disclosure open={advancedOpen} onToggle={() => setAdvanced(!advancedOpen)}>
        {t.cloud.advanced}
      </Disclosure>
      {advancedOpen && (
        <div className="cloud-field">
          <span>{t.cloud.loginDirLabel}</span>
          {probe === null || !probe.reachable ? (
            <span className="cloud-field-hint">{t.cloud.loginDirTestFirst(props.initial.name)}</span>
          ) : (
            <div className="cloud-radios" role="radiogroup">
              <label>
                <input type="radio" checked={loginDir === null} onChange={() => setLoginDir(null)} />
                {t.cloud.loginDirAuto}
              </label>
              {probe.loginDirs.map((d) => (
                <label key={d.dir} data-bad={d.state === "expired" || undefined}>
                  <input type="radio" checked={loginDir === d.dir} onChange={() => setLoginDir(d.dir)} />
                  <span>{d.dir}</span>
                  <span className="cloud-sub cloud-secondary">
                    {d.state === "unknown"
                      ? t.cloud.loginDirUnknown
                      : d.expiresAt === null
                        ? d.state === "usable"
                          ? t.cloud.loginDirSignedIn
                          : t.cloud.loginExpiredNoDate(props.initial.name)
                        : d.state === "usable"
                          ? t.cloud.loginDirUsable(shortDate(d.expiresAt, props.now))
                          : t.cloud.loginDirExpired(shortDate(d.expiresAt, props.now))}
                  </span>
                </label>
              ))}
              {noUsable && <span className="cloud-field-hint" data-bad>{t.cloud.loginExpiredNoDate(props.initial.name)}</span>}
            </div>
          )}
        </div>
      )}
      <div className="cloud-editor-foot">
        <button type="button" className="pv-btn accent" disabled={!valid} onClick={() => props.onSave(draft)}>
          {t.cloud.save}
        </button>
        <button type="button" className="pv-btn line" onClick={props.onCancel}>
          {t.cloud.cancel}
        </button>
      </div>
    </div>
  );
}
