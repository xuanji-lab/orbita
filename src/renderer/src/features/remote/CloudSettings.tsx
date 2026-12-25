/**
 * 互联设置：一台一行，存下的和没加完的是同一种行；加一台、量线路、修坏了的都在点开的那一行里。
 * 给谁看什么由 cloud-view.ts 定；行头的五个格子与终端里的「[n/5]」都从 computerLinks（shared/remote-links.ts）来。
 */
import { useCallback, useEffect, useRef, useState } from "react";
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
  CloudSettings,
} from "@shared/remote-setup";
import { isCloudComputerName, PERSON_NAME_MAX, personNameProblem, sameSshAddress } from "@shared/remote-setup";
import type { LineCheckDone } from "@shared/remote-line";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { Menu, type MenuItem } from "../../shell/Menu";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { relativeTime } from "../../shell/relative-time.ts";
import { SettingGroup } from "../settings/SettingRow";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { AgentSheet, JoinRow, NamePicker } from "./JoinCloudComputer.tsx";
import { finishedComputers, nameFormOf, unfinishedRows, type JoinResume } from "./join-flow.ts";
import { LocalKeyPanel, Unreachable, Waiting } from "./ConnectHelp.tsx";
import { InviteSheet } from "./InviteSheet.tsx";
import { routeOf } from "./route-guide.ts";
import {
  cloudRowOf,
  invitesShownOf,
  loginStateOf,
  managersOf,
  memberCaptionOf,
  memberMenuOf,
  memberOrderOf,
  membersOf,
  needsName,
  osOf,
  pendingMemberOf,
  retentionRowOf,
  roleOf,
  rosterStateOf,
  shortDate,
  shownMeOf,
  statusFactOf,
  statusLineOf,
  viewerOf,
  type CloudRole,
  type CloudViewer,
  type PendingMember,
} from "./cloud-view.ts";
import { PersonAvatar } from "./PersonAvatar.tsx";
import { PictureChooser } from "./PictureChooser.tsx";
import { pictureOf } from "./person-picture-urls.ts";
import { usePersonPictures } from "./usePersonPictures.ts";
import { AddressHint, Disclosure, Note, ProvideGuide, RetentionDetail, useLocalKey } from "./SetupGuide.tsx";
import { addressProblemOf, type HostKeyConfirmed } from "./setup-guide.ts";
import { NO_LINES, type AskPageState } from "./ask-orbita.ts";
import { addressKey, bySeen, keyAfterMove, linksLabelOf, membersSummaryOf, rowNameOf, savedBodyOf, withMove, withSeen } from "./computer-row.ts";
import { computerLinks, type ComputerLinks } from "../../../../shared/remote-links.ts";
import { terminalLines } from "./terminal.ts";
import { Terminal } from "./Terminal.tsx";
import { ErrorActions } from "./ErrorActions.tsx";
import { useLineCheck } from "./LineMeasure.tsx";
import { memberLineRow, memberLineText } from "./member-line.ts";
import { LinesPanel } from "./LinesPanel.tsx";
import { lineRowOf, summaryStateOf } from "./line-view.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

/** unnamed = 旧版存进本机配置、还没起名的那台；new = 刚点「添加互联电脑」多出来的那一行 */
type RowSubject =
  | { kind: "saved"; computer: CloudComputer }
  | { kind: "unnamed"; computer: CloudComputer }
  | { kind: "pending"; addition: CloudPendingAddition }
  | { kind: "new" };

function rowKey(subject: RowSubject): string {
  if (subject.kind === "new") return "new";
  return addressKey(subject.kind === "pending" ? subject.addition.ssh : subject.computer.ssh);
}

function viewOfComputer(computer: CloudComputer, probe: CloudProbe | undefined, separator: string): { viewer: CloudViewer; managerNames: string } {
  const members = membersOf(probe, computer);
  const role = roleOf(shownMeOf(computer, probe), members?.people ?? null);
  return {
    viewer: viewerOf(role, rosterStateOf(members)),
    managerNames: members === null ? "" : managersOf(members.people).map((person) => person.name).join(separator),
  };
}

/** 页面上要改设置、名册、邀请、线路的那几样，一行一行往下传 */
interface RowActions {
  apply: (next: CloudSettings, reprobe?: readonly string[]) => void;
  rosterChanged: (id: string, next: CloudSettings, people: CloudMember[]) => void;
  invitesChanged: (id: string, invites: CloudInvite[]) => void;
  setPending: (list: CloudPendingAddition[]) => void;
}

export function CloudSettingsView(props: { now?: number }) {
  const t = useT();
  const [settings, setSettings] = useState<CloudSettings | null>(null);
  const [probes, setProbes] = useState<ReadonlyMap<string, CloudProbe>>(new Map());
  /** 这次运行里上一次连上时的探测：连不上时后面几格按它算 */
  const [lastReachable, setLastReachable] = useState<ReadonlyMap<string, Reachable>>(new Map());
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<CloudPendingAddition[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [moved, setMoved] = useState<ReadonlyMap<string, string>>(new Map());
  const keyOf = (subject: RowSubject): string => keyAfterMove(moved, rowKey(subject));
  const onMoved = useCallback((from: string, to: string) => setMoved((current) => withMove(current, from, to)), []);
  const seen = useRef<readonly string[]>([]);
  /** 新的一行：text = 带进输入框的（从「自己准备一台」回来时的地址） */
  const [adding, setAdding] = useState<{ text: string; serial: number } | null>(null);
  const [addingSsh, setAddingSsh] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const now = props.now ?? Date.now();

  /** automatic：打开页面时自己测的那一遍（短等待、不重试）；其余都跟在人点了什么之后 */
  const probeAll = (computers: readonly CloudComputer[], automatic = false): void => {
    if (computers.length === 0) return;
    setChecking((current) => new Set([...current, ...computers.map((c) => c.id)]));
    for (const computer of computers) {
      void api.remoteSetup
        .probe({ id: computer.id, automatic })
        .then((probe) => {
          setProbes((current) => new Map(current).set(computer.id, probe));
          if (probe.reachable) setLastReachable((current) => new Map(current).set(computer.id, probe));
        })
        .catch(() => undefined)
        .finally(() =>
          setChecking((current) => {
            const next = new Set(current);
            next.delete(computer.id);
            return next;
          }),
        );
    }
  };
  const apply = (next: CloudSettings, reprobe: readonly string[] = []): void => {
    setSettings(next);
    if (reprobe.length > 0) probeAll(next.computers.filter((c) => reprobe.includes(c.id)));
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 名册被清过的那台起名是必需的：探测一说没有我，那一行就自己点开
  const needing = settings === null ? [] : finishedComputers(settings.computers).filter((c) => needsName(probes.get(c.id)));
  const needingKey = needing.map((c) => c.id).join(",");
  useEffect(() => {
    if (needing.length === 0) return;
    setOpen((current) => new Set([...current, ...needing.map((c) => keyOf({ kind: "saved", computer: c }))]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needingKey]);

  const onAddingTarget = useCallback((target: { ssh: string; name: string } | null) => setAddingSsh(target === null ? null : target.ssh), []);

  if (settings === null) {
    return (
      <div className="set-page">
        {error === null ? <PanelEmpty busy>{t.cloud.checking}</PanelEmpty> : <PanelEmpty tone="danger">{error}</PanelEmpty>}
      </div>
    );
  }
  const actions: RowActions = {
    apply,
    rosterChanged: (id, next, people) => {
      setSettings(next);
      setProbes((current) => {
        const probe = current.get(id);
        return probe === undefined || !probe.reachable ? current : new Map(current).set(id, { ...probe, people });
      });
    },
    invitesChanged: (id, invites) =>
      setProbes((current) => {
        const probe = current.get(id);
        return probe === undefined || !probe.reachable ? current : new Map(current).set(id, { ...probe, invites });
      }),
    setPending,
  };
  const held = (ssh: string): boolean => adding !== null && addingSsh !== null && sameSshAddress(ssh, addingSsh);
  const listed: RowSubject[] = [
    ...finishedComputers(settings.computers).map((computer): RowSubject => ({ kind: "saved", computer })),
    ...unfinishedRows(settings.computers, pending).map((row): RowSubject => (row.kind === "pending" ? { kind: "pending", addition: row.addition } : { kind: "unnamed", computer: row.computer })),
  ].filter((subject) => subject.kind === "new" || !held(subject.kind === "pending" ? subject.addition.ssh : subject.computer.ssh));
  seen.current = withSeen(seen.current, listed.map(keyOf));
  const subjects = bySeen(listed, keyOf, seen.current);
  const toggle = (key: string): void =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const linksOf = (subject: RowSubject): ComputerLinks => {
    if (subject.kind === "pending") return computerLinks({ kind: "pending", addition: subject.addition, probe: null });
    if (subject.kind === "new") return computerLinks({ kind: "pending", addition: { ssh: "", name: "", fingerprints: [], verified: null }, probe: null });
    const { computer } = subject;
    return computerLinks({ kind: "saved", computer, probe: probes.get(computer.id) ?? null, lastReachable: lastReachable.get(computer.id) ?? null });
  };
  const openAdd = (text = ""): void => {
    setPreparing(false);
    setAgentOpen(false);
    setAdding((current) => ({ text, serial: (current?.serial ?? 0) + 1 }));
    setAddingSsh(null);
    setOpen((current) => new Set(current).add("new"));
  };
  const closeAdd = (): void => {
    setAdding(null);
    setAddingSsh(null);
    setOpen((current) => {
      const next = new Set(current);
      next.delete("new");
      return next;
    });
  };
  const heldComputer = addingSsh === null ? undefined : settings.computers.find((c) => sameSshAddress(c.ssh, addingSsh));
  const addingOpen = adding !== null && (heldComputer === undefined || heldComputer.me === null);
  const empty = subjects.length === 0 && adding === null;
  return (
    <div className="set-page cloud-page">
      <SettingGroup label={t.cloud.title}>
        <p className="cloud-intro cloud-secondary">{t.cloud.intro}</p>
        {!empty && (
          <ul className="cl-list">
            {subjects.map((subject) => {
              const key = keyOf(subject);
              const computer = subject.kind === "saved" || subject.kind === "unnamed" ? subject.computer : null;
              return (
                <ComputerRow
                  key={key}
                  rowId={key}
                  subject={subject}
                  probe={computer === null ? undefined : probes.get(computer.id)}
                  checking={computer !== null && checking.has(computer.id)}
                  links={linksOf(subject)}
                  open={open.has(key)}
                  onToggle={() => toggle(key)}
                  settings={settings}
                  now={now}
                  actions={actions}
                  onMoved={onMoved}
                />
              );
            })}
            {adding !== null && (
              <ComputerRow
                key={`new-${adding.serial}`}
                rowId="new"
                subject={{ kind: "new" }}
                initialText={adding.text}
                probe={heldComputer === undefined ? undefined : probes.get(heldComputer.id)}
                held={heldComputer}
                heldLinks={heldComputer === undefined || heldComputer.me === null ? null : linksOf({ kind: "saved", computer: heldComputer })}
                checking={heldComputer !== undefined && checking.has(heldComputer.id)}
                links={linksOf({ kind: "new" })}
                open={open.has("new")}
                onToggle={closeAdd}
                onTarget={onAddingTarget}
                settings={settings}
                now={now}
                actions={actions}
              />
            )}
          </ul>
        )}
        <div className="cl-add">
          <button type="button" className="pv-btn line" disabled={addingOpen} onClick={() => openAdd()}>
            <Icon name="plus" size={14} strokeWidth={1.8} />
            {t.cloud.add}
          </button>
          {empty && (
            <button type="button" className="pv-btn line" aria-expanded={agentOpen} data-agent-toggle onClick={() => setAgentOpen((v) => !v)}>
              <Icon name="bot" size={14} strokeWidth={1.8} />
              {t.cloud.agent.action}
            </button>
          )}
        </div>
        {empty && agentOpen && !preparing && <AgentSheet onSelf={() => setPreparing(true)} />}
        {empty && preparing && <ProvideGuide onBack={() => setPreparing(false)} onDone={() => setPreparing(false)} onAddHere={(ssh) => openAdd(ssh)} />}
      </SettingGroup>
    </div>
  );
}

function ComputerRow(props: {
  /** 行的 key：没加完的那台换了地址也不变 */
  rowId: string;
  subject: RowSubject;
  probe: CloudProbe | undefined;
  checking: boolean;
  links: ComputerLinks;
  open: boolean;
  onToggle: () => void;
  settings: CloudSettings;
  now: number;
  actions: RowActions;
  initialText?: string;
  /** 新的一行起好名字之后存下的那台 */
  held?: CloudComputer;
  heldLinks?: ComputerLinks | null;
  onTarget?: (target: { ssh: string; name: string } | null) => void;
  onMoved?: (from: string, to: string) => void;
}) {
  const t = useT();
  const rows = t.cloud.rows;
  const { subject, actions } = props;
  /** 点开时还没加完：这一行一直是加的那一屏，起好名字之后终端接着打第 4、5 环，收起才换回平常的样子 */
  const [joining, setJoining] = useState(subject.kind !== "saved" && props.open);
  const [liveLinks, setLiveLinks] = useState<ComputerLinks | null>(null);
  const [joinedTarget, setJoinedTarget] = useState<{ ssh: string; name: string } | null>(null);
  useEffect(() => {
    if (!props.open) setJoining(false);
    else if (subject.kind !== "saved") setJoining(true);
  }, [props.open, subject.kind]);
  const bodyId = `cl-body-${props.rowId}`;
  const computer = subject.kind === "saved" || subject.kind === "unnamed" ? subject.computer : (props.held ?? null);
  const savedComputer = subject.kind === "saved" ? subject.computer : props.held !== undefined && props.held.me !== null ? props.held : null;
  const headLinks = (joining || subject.kind !== "saved") && liveLinks !== null ? liveLinks : (props.heldLinks ?? props.links);
  const name = subject.kind === "pending" ? subject.addition.name : subject.kind === "new" ? (computer?.name ?? joinedTarget?.name ?? null) : subject.computer.name;
  const shownName = rowNameOf(name, rows);
  const count = computer === null ? null : cloudRowOf(computer, props.probe).count;
  const resume: JoinResume | null =
    subject.kind === "pending" ? { kind: "pending", addition: subject.addition } : subject.kind === "unnamed" ? { kind: "computer", computer: subject.computer } : null;
  const { onTarget } = props;
  const reportTarget = useCallback(
    (target: { ssh: string; name: string } | null) => {
      setJoinedTarget(target);
      onTarget?.(target);
    },
    [onTarget],
  );
  const joined =
    savedComputer === null
      ? null
      : { links: props.heldLinks ?? props.links, name: shownMeOf(savedComputer, props.probe)?.name ?? null };
  const stored = subject.kind !== "new" || joinedTarget !== null;
  const remove = (): Promise<void> => {
    if (subject.kind === "pending") return api.remoteSetup.pendingForget({ ssh: subject.addition.ssh }).then(actions.setPending);
    if (computer !== null) return api.remoteSetup.remove(computer.id).then((next) => actions.apply(next));
    if (joinedTarget !== null)
      return api.remoteSetup.pendingForget({ ssh: joinedTarget.ssh }).then((list) => {
        actions.setPending(list);
        props.onToggle();
      });
    return Promise.resolve();
  };
  return (
    <li className="cl-item" data-open={props.open || undefined} data-row={subject.kind}>
      <button type="button" className="cl-head" aria-expanded={props.open} aria-controls={props.open ? bodyId : undefined} onClick={props.onToggle}>
        <span className="cl-title">
          <span className={shownName.placeholder ? "cl-name cloud-secondary" : "cl-name cloud-title"} data-placeholder={shownName.placeholder || undefined}>
            {shownName.text}
          </span>
          {count !== null && <span className="cl-count cloud-secondary">{t.cloud.peopleCount(count)}</span>}
        </span>
        <span className="cl-squares" role="img" aria-label={linksLabelOf(headLinks, rows)}>
          {headLinks.links.map((link) => (
            <i key={link.id} data-state={link.state} />
          ))}
        </span>
        <span className="cl-n cloud-secondary" aria-hidden="true">
          {rows.count(headLinks.okCount)}
        </span>
      </button>
      {props.open && (
        <div className="cl-body" id={bodyId}>
          {joining || subject.kind !== "saved" ? (
            <JoinRow
              settings={props.settings}
              initialText={props.initialText ?? ""}
              resume={resume}
              joined={joined}
              onTarget={reportTarget}
              onLinks={setLiveLinks}
              onPending={actions.setPending}
              onMoved={props.onMoved}
              onDone={(next) => {
                const known = new Set(props.settings.computers.filter((c) => c.me !== null).map((c) => c.id));
                actions.apply(
                  next,
                  next.computers.filter((c) => c.me !== null && !known.has(c.id)).map((c) => c.id),
                );
                api.remoteSetup.pendingList().then(actions.setPending).catch(() => undefined);
              }}
            />
          ) : (
            <SavedBody computer={subject.computer} probe={props.probe} checking={props.checking} links={props.links} settings={props.settings} now={props.now} actions={actions} />
          )}
          {stored && <RemoveFromDevice name={shownName.placeholder ? null : shownName.text} pending={computer === null} onRemove={remove} />}
        </div>
      )}
    </li>
  );
}

function RemoveFromDevice(props: { name: string | null; pending: boolean; onRemove: () => Promise<void> }) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!armed) {
    return (
      <div className="cl-remove">
        <button type="button" className="pv-btn line" onClick={() => setArmed(true)}>
          {t.cloud.rows.remove}
        </button>
      </div>
    );
  }
  return (
    <div className="cl-remove cloud-confirm" role="alert">
      <p>{props.pending ? t.cloud.rows.removePending : t.cloud.removeAsk(props.name ?? "")}</p>
      <span className="cloud-actions">
        <button
          type="button"
          className="pv-btn danger-solid"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void props.onRemove().finally(() => setBusy(false));
          }}
        >
          {t.cloud.removeConfirm}
        </button>
        <button type="button" className="pv-btn line" disabled={busy} onClick={() => setArmed(false)}>
          {t.cloud.cancel}
        </button>
      </span>
    </div>
  );
}

/** 点开一台存下的：坏了先是那一次检查；名册里没有我了只差起名字；其余是成员、线路、详情三行 */
function SavedBody(props: {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  checking: boolean;
  links: ComputerLinks;
  settings: CloudSettings;
  now: number;
  actions: RowActions;
}) {
  const t = useT();
  const rows = t.cloud.rows;
  const { computer, probe, links, actions } = props;
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  const body = savedBodyOf(links, probe);
  const reprobe = (): void => actions.apply(props.settings, [computer.id]);
  const me = shownMeOf(computer, probe);
  const view = viewOfComputer(computer, probe, t.cloud.members.nameSeparator);
  const snapshot = (): AskPageState => ({
    page: "list",
    computers: [{ computer, probe, status: statusLineOf(statusFactOf(probe), view.viewer, view.managerNames, computer.ssh, computer.name, t) }],
    unfinished: [],
    loadError: null,
    editing: null,
    lines: NO_LINES,
  });
  const lines = terminalLines(
    {
      ssh: computer.ssh,
      log: { links, words: probe !== undefined && !probe.reachable ? probe.detail : null, verified: null, codeUsed: false, name: me?.name ?? null, invited: false, hostChecking: false, shown: null },
      measure: null,
      advice: null,
      stopNote: null,
    },
    rows,
    t.cloud.line,
  );
  if (body === "name" && probe !== undefined && probe.reachable) {
    const others = props.settings.computers.find((c) => c.id !== computer.id && c.me !== null)?.me?.name ?? "";
    return (
      <>
        <Terminal lines={lines} working={false} />
        <IdentityEditor computer={computer} probe={probe} renaming={false} suggestion={computer.me?.name ?? others} onCancel={undefined} onDone={(next) => actions.apply(next, [computer.id])} />
      </>
    );
  }
  const reason = probe !== undefined && !probe.reachable ? probe.reason : null;
  return (
    <>
      {body === "broken" && (
        <>
          <Terminal lines={lines} working={props.checking} />
          {reason === "host-key" && probe !== undefined && !probe.reachable && (
            <Unreachable
              quiet
              reason="host-key"
              detail={probe.detail}
              ssh={computer.ssh}
              computer={computer.name}
              onRetry={reprobe}
              confirmed={confirmed}
              onConfirmed={(recheck) => {
                setConfirmed({ ssh: computer.ssh, recheck });
                reprobe();
              }}
            />
          )}
          {reason === "no-key" && <KeyToSend />}
          <ErrorActions retry={reason === "host-key" ? null : { label: rows.retry, busy: props.checking, onRetry: reprobe }} snapshot={snapshot} />
        </>
      )}
      <FactRows computer={computer} probe={probe} settings={props.settings} now={props.now} actions={actions} />
    </>
  );
}

function KeyToSend() {
  const [local, , setKey] = useLocalKey();
  return <LocalKeyPanel local={local} onGenerated={setKey} note="" primary={false} />;
}

type FactOpen = "members" | "line" | "details" | null;

/** 成员、线路、详情：每一行整行是按钮，点开在它下面；「邀请同事」在成员那一行的行尾 */
function FactRows(props: { computer: CloudComputer; probe: CloudProbe | undefined; settings: CloudSettings; now: number; actions: RowActions }) {
  const t = useT();
  const rows = t.cloud.rows;
  const { computer, probe, actions } = props;
  const [opened, setOpened] = useState<FactOpen>(null);
  const [inviting, setInviting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const line = useLineCheck({ computerId: computer.id });
  const row = cloudRowOf(computer, probe);
  const members = membersOf(probe, computer);
  const me = shownMeOf(computer, probe);
  const role = roleOf(me, members?.people ?? null);
  const { viewer, managerNames } = viewOfComputer(computer, probe, t.cloud.members.nameSeparator);
  const live = probe !== undefined && probe.reachable && probe.python3;
  const os = osOf(computer, probe);
  const [measured, setMeasured] = useState<LineCheckDone | null>(null);
  const [comparing, setComparing] = useState(false);
  const lineState = summaryStateOf(line.state, measured, comparing, t.cloud.line);
  const lineShown = lineRowOf(lineState, lineState.kind === "done" && lineState.view.measuredAt !== null ? relativeTime(lineState.view.measuredAt, t) : null, t.cloud.line);
  const flip = (which: Exclude<FactOpen, null>): void => setOpened((current) => (current === which ? null : which));
  const others = props.settings.computers.find((c) => c.id !== computer.id && c.me !== null)?.me?.name ?? "";
  return (
    <div className="cl-facts">
      <FactRow
        label={rows.members}
        open={opened === "members"}
        onToggle={() => {
          if (opened === "members") setInviting(false);
          flip("members");
        }}
        value={members === null ? rows.noMembers : membersSummaryOf(members.people, me?.id ?? null, rows)}
        end={
          row.invite ? (
            <button
              type="button"
              className="pv-btn line"
              data-invite
              onClick={() => {
                setOpened("members");
                setInviting(true);
              }}
            >
              {t.cloud.invite.action}
            </button>
          ) : null
        }
      >
        {members !== null && members.people.length > 0 && (
          <MembersSection
            computer={computer}
            people={members.people}
            meId={me?.id ?? null}
            role={role}
            staleSince={members.staleSince}
            live={live && members.staleSince === null}
            onRename={() => {
              setOpened("details");
              setRenaming(true);
            }}
            onSetMark={(personId, mark, value) =>
              api.remoteSetup.setMark({ computerId: computer.id, personId, mark, value }).then((result) => {
                if (!result.ok) {
                  if (result.failure === "not-manager") actions.apply(props.settings, [computer.id]);
                  return t.cloud.members.failed[result.failure](computer.name);
                }
                actions.rosterChanged(computer.id, result.settings, result.people);
                return null;
              })
            }
            onRemovePerson={(person) =>
              api.remoteSetup.removePerson({ computerId: computer.id, personId: person.id }).then((result) => {
                if (!result.ok) {
                  if (result.failure === "not-manager") actions.apply(props.settings, [computer.id]);
                  return { text: t.cloud.members.failed[result.failure](computer.name), bad: true, detail: "" };
                }
                actions.rosterChanged(computer.id, result.settings, result.people);
                const removed = t.cloud.members.removed;
                const keys = result.keys;
                if (keys.state === "deleted") return { text: removed.deleted(person.name, keys.count, computer.name), bad: false, detail: "" };
                if (keys.state === "failed") return { text: removed.failed(person.name), bad: true, detail: keys.detail };
                if (keys.state === "shared") return { text: removed.shared(person.name, keys.count), bad: true, detail: "" };
                return { text: removed[keys.state](person.name, computer.name), bad: true, detail: "" };
              })
            }
            invites={invitesShownOf(probe?.reachable === true ? probe.invites : undefined, row.invite && live && members.staleSince === null, props.now)}
            now={props.now}
            onWithdraw={(inviteId) =>
              api.remoteSetup.inviteWithdraw({ computerId: computer.id, inviteId }).then((result) => {
                if (!result.ok) {
                  if (result.failure === "not-allowed") actions.apply(props.settings, [computer.id]);
                  return t.cloud.members.withdrawFailed;
                }
                actions.invitesChanged(computer.id, result.invites);
                return null;
              })
            }
          />
        )}
        {inviting && probe !== undefined && probe.reachable && (
          <InviteSheet
            computer={computer}
            probe={probe}
            route={routeOf(computer, probe)}
            viewer={viewer}
            managerNames={managerNames}
            onRoute={() => {
              setInviting(false);
              setOpened("line");
            }}
            onInvites={(invites) => actions.invitesChanged(computer.id, invites)}
            onClose={() => setInviting(false)}
          />
        )}
      </FactRow>
      <FactRow
        label={rows.line}
        open={opened === "line"}
        onToggle={() => flip("line")}
        value={
          <>
            {lineShown.tone !== null && <span className="cl-dot" data-tone={lineShown.tone} aria-hidden="true" />}
            <span>{lineShown.text}</span>
          </>
        }
      >
        <LinesPanel computer={computer} probe={probe} viewer={viewer} onInUse={setMeasured} onMeasuring={setComparing} />
      </FactRow>
      <FactRow label={rows.details} open={opened === "details"} onToggle={() => flip("details")} value={rows.detailsSummary(computer.ssh, os === "unknown" ? null : t.cloud.os[os])}>
        <DetailsPanel computer={computer} probe={probe} viewer={viewer} now={props.now} onEdit={() => setEditing(true)} onRename={() => setRenaming(true)} />
        {editing && (
          <CloudEditor
            key={computer.id}
            initial={computer}
            probe={probe}
            now={props.now}
            onCancel={() => setEditing(false)}
            onSave={(draft) => {
              void api.remoteSetup
                .update({ id: computer.id, ...draft })
                .then((next) => actions.apply(next, [computer.id]))
                .then(() => setEditing(false));
            }}
          />
        )}
        {renaming && probe !== undefined && probe.reachable && (
          <IdentityEditor
            computer={computer}
            probe={probe}
            renaming
            suggestion={computer.me?.name ?? others}
            onCancel={() => setRenaming(false)}
            onDone={(next) => {
              setRenaming(false);
              actions.apply(next, [computer.id]);
            }}
          />
        )}
      </FactRow>
    </div>
  );
}

function FactRow(props: { label: string; value: React.ReactNode; open: boolean; onToggle: () => void; end?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="cl-fact" data-open={props.open || undefined}>
      <div className="cl-fact-row">
        <button type="button" className="cl-fact-head" aria-expanded={props.open} onClick={props.onToggle}>
          <span className="cl-fact-label cloud-secondary">{props.label}</span>
          <span className="cl-fact-value">{props.value}</span>
        </button>
        {props.end !== null && props.end !== undefined && <span className="cl-fact-end">{props.end}</span>}
      </div>
      {props.open && <div className="cl-fact-body">{props.children}</div>}
    </div>
  );
}

/** 卡上以前的那些事实：地址（可改）、系统、Claude Code、登录、记录保留多久、我在这台上的名字（可改） */
function DetailsPanel(props: { computer: CloudComputer; probe: CloudProbe | undefined; viewer: CloudViewer; now: number; onEdit: () => void; onRename: () => void }) {
  const t = useT();
  const [longer, setLonger] = useState(false);
  const { computer, probe } = props;
  const os = osOf(computer, probe);
  const reachable = probe !== undefined && probe.reachable ? probe : null;
  const retention = reachable !== null && reachable.python3 ? retentionRowOf(reachable.retention, props.viewer) : null;
  const me = shownMeOf(computer, probe);
  return (
    <>
      <dl className="cl-details">
        <dt>{t.cloud.address}</dt>
        <dd>
          <span>{computer.ssh}</span>
          <button type="button" className="pv-btn line" data-edit onClick={props.onEdit}>
            {t.cloud.edit}
          </button>
        </dd>
        {os !== "unknown" && (
          <>
            <dt>{t.cloud.osLabel}</dt>
            <dd>{t.cloud.os[os]}</dd>
          </>
        )}
        {reachable !== null && reachable.claudePath === null && (
          <>
            <dt>{t.cloud.claude}</dt>
            <dd data-bad>
              <Icon name="triangle-alert" size={14} strokeWidth={1.8} />
              {t.cloud.claudeMissing(computer.name)}
            </dd>
          </>
        )}
        {reachable !== null && reachable.python3 && (
          <>
            <dt>{t.cloud.login}</dt>
            <LoginFact probe={reachable} computer={computer.name} now={props.now} t={t} />
          </>
        )}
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
        {me !== null && (
          <>
            <dt>{t.cloud.rows.meName}</dt>
            <dd>
              <span>{me.name}</span>
              {reachable !== null && reachable.python3 && (
                <button type="button" className="pv-btn line" data-rename onClick={props.onRename}>
                  {t.cloud.renameMe}
                </button>
              )}
            </dd>
          </>
        )}
      </dl>
      {retention !== null && retention.longer && longer && reachable !== null && reachable.retention !== undefined && (
        <RetentionDetail retention={reachable.retention} home={reachable.home} account={computer.ssh.includes("@") ? (computer.ssh.split("@")[0] ?? null) : null} />
      )}
    </>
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
  // 从侧栏「起个名字」跳过来时那一行可能在下面：打开时滚进视野并聚焦输入框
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
          <button type="button" className="pv-btn line" data-role="save" disabled={!valid || busy} onClick={save}>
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

/** tone bad = 他还连得上（钥匙没删成）；detail = 写 authorized_keys 时的原话 */
interface RemovalNotice {
  text: string;
  bad: boolean;
  detail: string;
}

/** 名字后面他走的线：只是信息，不能点；没报过的什么都不画 */
function MemberLine(props: { line: CloudMember["line"]; now: number }) {
  const t = useT();
  const row = memberLineRow(props.line, props.now, t.cloud.memberLine);
  if (row === null) return null;
  return (
    <span className="cloud-person-line cloud-secondary" data-faded={row.faded || undefined}>
      {memberLineText(row, t.cloud.memberLine, t.cloud.line.ms)}
    </span>
  );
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
  now: number;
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
              <MemberLine line={person.line} now={props.now} />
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
