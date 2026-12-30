import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import "../settings/providers-view.css";
import "../settings/card-wall.css";
import "./cloud.css";
import type { CloudComputer, CloudLoginDir, CloudNameResult, CloudPendingAddition, CloudProbe, CloudSettings } from "@shared/remote-setup";
import { isCloudComputerName, PERSON_NAME_MAX, personNameProblem, sameSshAddress } from "@shared/remote-setup";
import { TEAM_NAME_MAX, teamComputerStatus, teamOfLocalComputer, type CloudTeam } from "@shared/remote-team";
import type { LineCheckDone } from "@shared/remote-line";
import type { LinkedAgentId } from "@shared/remote-agent";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { isUnclaimedEscape } from "../../shell/escape-key.ts";
import { Menu, type MenuItem } from "../../shell/Menu";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { relativeTime } from "../../shell/relative-time.ts";
import { useCloudLinks } from "../../shell/use-cloud-links.ts";
import { WallButton, WallGroupHead, WallToolbar } from "../settings/WallToolbar";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { SelectButton } from "../settings/SettingControls";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { AgentTeachStep, JoinRow, NamePicker } from "./JoinCloudComputer.tsx";
import { nameFailedLine, RemoteConfigUnreadableContext, remoteEmptyLine, settingsUnreadable } from "./config-unreadable.ts";
import { recheckRemoteConfig } from "./config-recheck.ts";
import { finishedComputers, nameFormOf, unfinishedRows, type JoinResume } from "./join-flow.ts";
import { LocalKeyPanel, Unreachable } from "./ConnectHelp.tsx";
import {
  managersOf,
  membersOf,
  needsName,
  osOf,
  retentionRowOf,
  roleOf,
  rosterStateOf,
  shortDate,
  shownMeOf,
  statusFactOf,
  statusLineOf,
  viewerOf,
  type CloudViewer,
} from "./cloud-view.ts";
import { joinSuggestion } from "./me-name-view.ts";
import { useMeProfile } from "./useMeProfile.ts";
import { Disclosure, RetentionDetail, useLocalKey } from "./SetupGuide.tsx";
import { addressProblemOf, type HostKeyConfirmed } from "./setup-guide.ts";
import { askFactsOf, NO_LINES, type AskPageState } from "./ask-orbita.ts";
import { addressKey, bySeen, detailRowsOf, keyAfterMove, linksLabelOf, loginDirChoicesOf, nameSaveOf, rowBodyOf, rowNameOf, savedBodyOf, withMove, withSeen } from "./computer-row.ts";
import { rowAvatarOf } from "./os-mark.ts";
import { OsMark } from "./OsMark.tsx";
import { computerLinks, type ComputerLinks } from "../../../../shared/remote-links.ts";
import { ownModelRunsLinked } from "../../../../shared/remote-agent.ts";
import type { ProviderDto } from "@shared/provider";
import { pickerProvidersOf } from "./remote-engine-pick.ts";
import { accountOfSsh, noteClaudeCode, OwnModelContext } from "./linked-agent.ts";
import { TerminalButton } from "./JoinCloudComputer.tsx";
import { AgentsPanel } from "./AgentsPanel.tsx";
import { agentsIpc } from "./agents-ipc.ts";
import { onComputerAgents, takeComputerAgents } from "./agents-open.ts";
import { claudeLoginRemote, sshSessionCommand } from "./terminal-command.ts";
import { ErrorActions } from "./ErrorActions.tsx";
import { useLineCheck } from "./LineMeasure.tsx";
import { LinesPanel } from "./LinesPanel.tsx";
import { lineKindWordOf } from "./line-progress.ts";
import { CardWall, type WallItem } from "./CardWall.tsx";
import { StepList, StepActions, StepSay } from "./StepList.tsx";
import { agentTeachOf, closedLineOf, closedLineText, stepRightOf, stepRowsOf, type ClosedLine } from "./step-rows.ts";
import { cardTabOf, type CardTab } from "./card-wall.ts";
import { TeamBlock } from "./TeamBlock.tsx";
import { clearGroup, closeIn, forgetCard, isOpenAnywhere, keepLive, openIn, openOf, PROVISIONAL_GROUP, START_GROUP, UNFINISHED_GROUP, type OpenCards } from "./open-cards.ts";
import { teamSource, useTeams } from "./team-source.ts";
import { forgetPendingTeam, pendingTeamOf, resumeTeamOf } from "./pending-team.ts";
import { onInvitationHandoff, takeHandedInvitation } from "./invite-handoff.ts";
import { createTeamReady, inviteComputerOf, provisionalReachedOf, teamBlockOf, teamComputerWaiting, teamsPageOf } from "./team-view.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

/** unnamed：旧版存进本机配置、还没起名的那台 */
type CardSubject =
  | { kind: "saved"; computer: CloudComputer }
  | { kind: "unnamed"; computer: CloudComputer }
  | { kind: "pending"; addition: CloudPendingAddition }
  | { kind: "new" };

const ADD_KEY = "add";
const NEW_KEY = "new";

function cardKey(subject: CardSubject): string {
  if (subject.kind === "new") return NEW_KEY;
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

interface CardActions {
  apply: (next: CloudSettings, reprobe?: readonly string[]) => void;
  setPending: (list: CloudPendingAddition[]) => void;
}

/** teamId null = 从「粘贴邀请码」进来的加入 */
interface Adding {
  serial: number;
  teamId: string | null;
  initialText?: string;
}

/** 电脑展开后去掉它的那一行：团队的（管理员）、只从本机（升级后还没连上过的）、没有 */
type TeamDone = { teamId: string; computerId: string | null; localId: string | null };

type CardRemoval = { kind: "team"; teamId: string; computerId: string } | { kind: "local" } | null;

/** 互联关着：只有这一句和打开它的键，不读设置、不探测（一个连接都不发） */
export function CloudSettingsOff(props: { onTurnOn: () => void }) {
  const t = useT();
  return (
    <div className="wall-page cloud-page" data-interconnect-off>
      <div className="wall">
        <WallToolbar label={t.cloud.title}>
          <span className="cl-toolbar-end">
            <WallButton icon={FEATURE_ICON.interconnect} label={t.cloud.turnOn} onClick={props.onTurnOn} />
          </span>
        </WallToolbar>
        <p className="cl-lead">{t.cloud.off}</p>
      </div>
    </div>
  );
}

export function CloudSettingsView(props: { now?: number; providers?: readonly ProviderDto[] }) {
  const t = useT();
  const configUnreadable = useContext(RemoteConfigUnreadableContext);
  const [settings, setSettings] = useState<CloudSettings | null>(null);
  const [probes, setProbes] = useState<ReadonlyMap<string, CloudProbe>>(new Map());
  /** 这次运行里上一次连上时的探测：连不上时后面几格按它算 */
  const [lastReachable, setLastReachable] = useState<ReadonlyMap<string, Reachable>>(new Map());
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<CloudPendingAddition[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<OpenCards>({});
  const focusBack = useRef<string | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const [moved, setMoved] = useState<ReadonlyMap<string, string>>(new Map());
  const keyOf = (subject: CardSubject): string => keyAfterMove(moved, cardKey(subject));
  const onMoved = useCallback((from: string, to: string) => setMoved((current) => withMove(current, from, to)), []);
  const seen = useRef<readonly string[]>([]);
  const [adding, setAdding] = useState<Adding | null>(null);
  const [addingSsh, setAddingSsh] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const teams = useTeams();
  const now = props.now ?? Date.now();
  const ownModel = ownModelRunsLinked(pickerProvidersOf(props.providers ?? []));
  const synced = useRef(new Set<string>());
  useEffect(() => {
    if (teams === null) return;
    for (const teamId of provisionalReachedOf(teams, (localId) => probes.get(localId)?.reachable === true)) {
      if (synced.current.has(teamId)) continue;
      synced.current.add(teamId);
      void teamSource.sync({ teamId }).catch(() => undefined);
    }
  }, [teams, probes]);

  /** automatic：打开页面时自己测的那一遍（短等待、不重试）；其余都跟在人点了什么之后 */
  const probeAll = (computers: readonly CloudComputer[], automatic = false): void => {
    if (computers.length === 0) return;
    setChecking((current) => new Set([...current, ...computers.map((c) => c.id)]));
    for (const computer of computers) {
      void api.remoteSetup
        .probe({ id: computer.id, automatic })
        .then((probe) => {
          noteClaudeCode(computer.name, probe);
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
    recheckRemoteConfig();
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
  // 侧栏的轮询读到 remote.json 能读 / 不能读了：电脑列表跟着重取（读不出来时它只是读得出来的那部分）
  const unreadableSeen = useRef(configUnreadable);
  useEffect(() => {
    if (unreadableSeen.current === configUnreadable) return;
    unreadableSeen.current = configUnreadable;
    api.remoteSetup.get().then(setSettings).catch(() => undefined);
  }, [configUnreadable]);

  // 名册被清过的那台起名是必需的：探测一说没有我、又没有别的开着，那一张就自己点开
  const needing = settings === null ? [] : finishedComputers(settings.computers).filter((c) => needsName(probes.get(c.id)));
  const needingKey = needing.map((c) => c.id).join(",");
  const groupOfComputer = (id: string): string => {
    const found = teams === null ? null : teamOfLocalComputer(teams, id);
    return found === null ? UNFINISHED_GROUP : found.team.provisional === true ? PROVISIONAL_GROUP : found.team.id;
  };
  useEffect(() => {
    const first = needing[0];
    if (first === undefined) return;
    const group = groupOfComputer(first.id);
    setOpen((current) => (openOf(current, group) === null ? openIn(current, group, keyOf({ kind: "saved", computer: first })) : current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needingKey]);

  const liveKeys =
    settings === null
      ? null
      : [
          ...finishedComputers(settings.computers).map((computer) => keyOf({ kind: "saved", computer })),
          ...unfinishedRows(settings.computers, pending).map((row) => keyOf(row.kind === "pending" ? { kind: "pending", addition: row.addition } : { kind: "unnamed", computer: row.computer })),
          ...(adding === null ? [] : [NEW_KEY]),
        ].join("\n");
  useEffect(() => {
    if (liveKeys === null) return;
    const live = new Set(liveKeys.split("\n"));
    setOpen((current) => keepLive(current, live));
  }, [liveKeys]);

  useEffect(() => {
    const back = focusBack.current;
    if (back === null || isOpenAnywhere(open, back)) return;
    focusBack.current = null;
    const target = Array.from(pageRef.current?.querySelectorAll<HTMLElement>("[data-focus-key]") ?? []).find((each) => each.dataset.focusKey === back);
    if (target !== undefined) {
      target.focus({ preventScroll: true });
      return;
    }
    const cell = Array.from(pageRef.current?.querySelectorAll<HTMLElement>(".cl-cell") ?? []).find((each) => each.dataset.key === back);
    cell?.querySelector<HTMLElement>(".cl-card")?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    const take = (): void => {
      const text = takeHandedInvitation();
      if (text === null) return;
      setCreating(false);
      setAdding((current) => ({ serial: (current?.serial ?? 0) + 1, teamId: null, initialText: text }));
      setAddingSsh(null);
      setOpen((current) => openIn(forgetCard(current, NEW_KEY), START_GROUP, NEW_KEY));
    };
    take();
    return onInvitationHandoff(take);
  }, []);

  const [agentsAsk, setAgentsAsk] = useState<{ computerId: string; serial: number } | null>(null);
  useEffect(() => {
    const take = (): void => {
      const computerId = takeComputerAgents();
      if (computerId !== null) setAgentsAsk((current) => ({ computerId, serial: (current?.serial ?? 0) + 1 }));
    };
    take();
    return onComputerAgents(take);
  }, []);
  const agentsComputer = agentsAsk === null || settings === null || teams === null ? undefined : finishedComputers(settings.computers).find((c) => c.id === agentsAsk.computerId);
  useEffect(() => {
    if (agentsComputer === undefined) return;
    setOpen((current) => openIn(current, groupOfComputer(agentsComputer.id), keyOf({ kind: "saved", computer: agentsComputer })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentsComputer?.id, agentsAsk?.serial]);

  const onAddingTarget = useCallback((target: { ssh: string; name: string } | null) => setAddingSsh(target === null ? null : target.ssh), []);

  if (settings === null || teams === null) {
    return (
      <div className="wall-page cloud-page">
        {error === null ? <PanelEmpty busy>{t.cloud.checking}</PanelEmpty> : <PanelEmpty tone="danger">{error}</PanelEmpty>}
      </div>
    );
  }
  const unreadable = settingsUnreadable(configUnreadable, settings);
  const teamDone = (done: TeamDone): void => {
    focusBack.current = `${ADD_KEY}:${done.teamId}`;
    setAdding(null);
    setAddingSsh(null);
    setOpen((current) => forgetCard(clearGroup(current, done.teamId), NEW_KEY));
    requestAnimationFrame(() => pageRef.current?.querySelector(`[data-team="${done.teamId}"]`)?.scrollIntoView({ block: "start" }));
  };
  const actions: CardActions = {
    apply,
    setPending,
  };
  const held = (ssh: string): boolean => adding !== null && addingSsh !== null && sameSshAddress(ssh, addingSsh);
  const listed: CardSubject[] = [
    ...finishedComputers(settings.computers).map((computer): CardSubject => ({ kind: "saved", computer })),
    ...unfinishedRows(settings.computers, pending).map((row): CardSubject => (row.kind === "pending" ? { kind: "pending", addition: row.addition } : { kind: "unnamed", computer: row.computer })),
  ].filter((subject) => subject.kind === "new" || !held(subject.kind === "pending" ? subject.addition.ssh : subject.computer.ssh));
  seen.current = withSeen(seen.current, listed.map(keyOf));
  const subjects = bySeen(listed, keyOf, seen.current);
  const linksOf = (subject: CardSubject): ComputerLinks => {
    if (subject.kind === "pending") return computerLinks({ kind: "pending", addition: subject.addition, probe: null }, { ownModel });
    if (subject.kind === "new") return computerLinks({ kind: "pending", addition: { ssh: "", name: "", fingerprints: [], verified: null }, probe: null }, { ownModel });
    const { computer } = subject;
    return computerLinks({ kind: "saved", computer, probe: probes.get(computer.id) ?? null, lastReachable: lastReachable.get(computer.id) ?? null }, { ownModel });
  };
  const openAdd = (teamId: string | null): void => {
    setCreating(false);
    setAdding((current) => ({ serial: (current?.serial ?? 0) + 1, teamId }));
    setAddingSsh(null);
    setOpen((current) => openIn(forgetCard(current, NEW_KEY), teamId ?? START_GROUP, NEW_KEY));
  };
  const close = (group: string, key: string): void => {
    if (key === NEW_KEY) {
      focusBack.current = adding?.teamId === null ? PASTE_KEY : `${ADD_KEY}:${adding?.teamId ?? ""}`;
      setAdding(null);
      setAddingSsh(null);
    } else focusBack.current = key;
    setAgentsAsk(null);
    setOpen((current) => closeIn(current, group, key));
  };
  const removalOf = (computer: CloudComputer): CardRemoval => {
    const found = teamOfLocalComputer(teams, computer.id);
    if (found === null) return { kind: "local" };
    const kind = teamBlockOf(found.team).removeComputer;
    return kind === "team" ? { kind, teamId: found.team.id, computerId: found.computer.id } : kind === null ? null : { kind };
  };
  const heldComputer = addingSsh === null ? undefined : settings.computers.find((c) => sameSshAddress(c.ssh, addingSsh));
  const teamIds = teams.teams.filter((team) => team.provisional !== true).map((team) => team.id);
  const cards = subjects.map((subject) => {
    const key = keyOf(subject);
    const computer = subject.kind === "saved" || subject.kind === "unnamed" ? subject.computer : null;
    const resume = resumeTeamOf(subject.kind === "pending" ? pendingTeamOf(subject.addition.ssh) : null, teamIds);
    const item = (group: string): WallItem => ({
      key,
      node: (
        <ComputerCard
          cardId={key}
          subject={subject}
          probe={computer === null ? undefined : probes.get(computer.id)}
          checking={computer !== null && checking.has(computer.id)}
          links={linksOf(subject)}
          open={openOf(open, group) === key}
          onOpen={() => setOpen((current) => openIn(current, group, key))}
          onClose={() => close(group, key)}
          settings={settings}
          now={now}
          actions={actions}
          removal={computer === null ? { kind: "local" } : removalOf(computer)}
          teamName={computer === null ? null : (teamOfLocalComputer(teams, computer.id)?.team.name ?? null)}
          onMoved={onMoved}
          team={resume.team}
          teamJoin={resume.teamJoin}
          onTeamDone={teamDone}
          agentsAsk={computer !== null && agentsAsk?.computerId === computer.id ? agentsAsk.serial : 0}
        />
      ),
    });
    return { key, item, localId: computer?.id ?? null, teamId: resume.team?.id ?? null };
  });
  const newGroup = adding === null ? null : (adding.teamId ?? START_GROUP);
  const newCard: WallItem | null =
    adding === null || newGroup === null
      ? null
      : {
          key: NEW_KEY,
          node: (
            <ComputerCard
              key={`new-${String(adding.serial)}`}
              cardId={NEW_KEY}
              subject={{ kind: "new" }}
              probe={heldComputer === undefined ? undefined : probes.get(heldComputer.id)}
              held={heldComputer}
              heldLinks={heldComputer === undefined || heldComputer.me === null ? null : linksOf({ kind: "saved", computer: heldComputer })}
              checking={heldComputer !== undefined && checking.has(heldComputer.id)}
              links={linksOf({ kind: "new" })}
              open={openOf(open, newGroup) === NEW_KEY}
              onOpen={() => setOpen((current) => openIn(current, newGroup, NEW_KEY))}
              onClose={() => close(newGroup, NEW_KEY)}
              onTarget={onAddingTarget}
              team={adding.teamId === null ? null : { id: adding.teamId }}
              initialText={adding.initialText}
              onTeamDone={teamDone}
              settings={settings}
              now={now}
              actions={actions}
              removal={{ kind: "local" }}
            />
          ),
        };
  const placed = new Set<string>();
  const itemsOf = (team: CloudTeam, group: string): WallItem[] =>
    team.computers.map((computer): WallItem => {
      const card = teamComputerWaiting(computer) ? undefined : cards.find((each) => each.localId === computer.localId);
      if (card === undefined) return { key: `team:${computer.id}`, node: <WaitingCard name={computer.name} say={t.team.contact[teamComputerStatus(computer)]} /> };
      placed.add(card.key);
      return card.item(group);
    });
  const provisional = teams.teams.filter((team) => team.provisional === true);
  const provisionalItems = provisional.flatMap((team) => itemsOf(team, PROVISIONAL_GROUP));
  const blocks = teams.teams.filter((team) => team.provisional !== true).map((team) => {
    const items = itemsOf(team, team.id);
    for (const card of cards) {
      if (card.teamId !== team.id || placed.has(card.key)) continue;
      placed.add(card.key);
      items.push(card.item(team.id));
    }
    const here = newCard !== null && adding?.teamId === team.id;
    if (here) items.push(newCard);
    const invite = inviteComputerOf(team);
    const inviteLocal = invite === null ? undefined : settings.computers.find((computer) => computer.id === invite.localId);
    const inviteProbe = inviteLocal === undefined ? undefined : probes.get(inviteLocal.id);
    const pictureHost = settings.computers.find((computer) => team.computers.some((each) => each.localId === computer.id))?.name ?? null;
    const firstKey = items[0]?.key ?? null;
    return (
      <TeamBlock
        key={team.id}
        team={team}
        wall={items.length === 0 ? null : <CardWall items={items} openKey={openOf(open, team.id)} label={team.name} />}
        adding={here}
        inviteTarget={inviteLocal !== undefined && inviteProbe !== undefined && inviteProbe.reachable ? { computer: inviteLocal, probe: inviteProbe } : null}
        pictureHost={pictureHost}
        now={now}
        onAddComputer={() => openAdd(team.id)}
        onRoute={() => {
          if (firstKey !== null) setOpen((current) => openIn(current, team.id, firstKey));
        }}
      />
    );
  });
  const loose = cards.filter((each) => !placed.has(each.key)).map((each) => each.item(UNFINISHED_GROUP));
  const startBusy = creating || (newCard !== null && adding?.teamId === null);
  return (
    <OwnModelContext.Provider value={ownModel}>
    <div className="wall-page cloud-page" ref={pageRef}>
      <div className="wall">
        <WallToolbar label={t.cloud.title}>
          <span className="cl-toolbar-end">
            <WallButton
              icon="plus"
              label={t.team.create}
              pressed={creating}
              data={{ "data-focus-key": CREATE_KEY }}
              onClick={() => {
                if (creating) return;
                if (adding !== null) close(newGroup ?? START_GROUP, NEW_KEY);
                setCreating(true);
              }}
            />
            <WallButton
              icon="clipboard"
              label={t.team.paste}
              pressed={newCard !== null && adding?.teamId === null}
              data={{ "data-focus-key": PASTE_KEY }}
              onClick={() => {
                if (adding !== null && adding.teamId === null) return;
                openAdd(null);
              }}
            />
          </span>
        </WallToolbar>
        <p className="cl-lead">{t.cloud.intro}</p>
        {api.ownSshKey !== null && (
          <p className="cl-lead cl-own-key" data-own-key>
            <Icon name="key" size={14} />
            {t.cloud.ownKey}
          </p>
        )}
        {(unreadable || teamsPageOf(teams) === "none") && !startBusy && <p className="cl-team-say">{remoteEmptyLine(unreadable, t.team.none, t)}</p>}
        {creating && (
          <section className="pv-wall-group cl-start" data-team="start">
            <WallGroupHead title={t.team.create} />
            <CreateTeam
              onCancel={() => {
                focusBack.current = CREATE_KEY;
                setCreating(false);
              }}
              onCreated={(teamId) => openAdd(teamId)}
            />
          </section>
        )}
        {newCard !== null && adding?.teamId === null && (
          <section className="pv-wall-group cl-start" data-team="start">
            <WallGroupHead title={t.team.paste} />
            <CardWall items={[newCard]} openKey={openOf(open, START_GROUP)} label={t.team.paste} />
          </section>
        )}
        {blocks}
        {provisionalItems.length > 0 && (
          <section className="pv-wall-group cl-team" data-team="provisional" aria-label={t.team.provisional}>
            <WallGroupHead title={t.team.provisional} />
            <CardWall items={provisionalItems} openKey={openOf(open, PROVISIONAL_GROUP)} label={t.team.provisional} />
          </section>
        )}
        {loose.length > 0 && (
          <section className="pv-wall-group cl-team" data-team="unfinished" aria-label={t.team.unfinished}>
            <WallGroupHead title={t.team.unfinished} />
            <CardWall items={loose} openKey={openOf(open, UNFINISHED_GROUP)} label={t.team.unfinished} />
          </section>
        )}
      </div>
    </div>
    </OwnModelContext.Provider>
  );
}

const CREATE_KEY = "team-create";
const PASTE_KEY = "team-paste";

/** 只问团队叫什么；「我」还没有名字时多问一句我在团队里叫什么 */
function CreateTeam(props: { onCancel: () => void; onCreated: (teamId: string) => void }) {
  const t = useT();
  const w = t.team;
  const me = useMeProfile();
  const [name, setName] = useState("");
  const [myName, setMyName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const profileName = me.name ?? "";
  const askMine = personNameProblem(profileName) !== null;
  const shownMine = askMine ? myName : profileName;
  const ready = createTeamReady(name, shownMine) && !busy;
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);
  const save = (): void => {
    if (!ready) return;
    setBusy(true);
    setProblem(null);
    void teamSource
      .create({ name: name.trim(), myName: shownMine.trim() })
      .then((result) => (result.ok ? props.onCreated(result.teamId) : setProblem(w.failed.invalid)))
      .catch((cause: unknown) => setProblem(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  };
  const keys = (event: React.KeyboardEvent): void => {
    if (isFieldSubmitKey(event, "enter")) save();
    else if (isUnclaimedEscape(event.nativeEvent)) {
      event.preventDefault();
      props.onCancel();
    }
  };
  return (
    <div className="cl-team-create" data-step="create">
      <StepSay>{w.createAsk}</StepSay>
      {problem !== null && (
        <span className="cloud-field-hint" data-bad role="alert">
          {problem}
        </span>
      )}
      <StepActions>
        <input
          ref={inputRef}
          className="pv-input"
          value={name}
          maxLength={TEAM_NAME_MAX}
          aria-label={w.createLabel}
          placeholder={w.createLabel}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={keys}
        />
        {askMine && (
          <input
            className="pv-input"
            value={myName}
            maxLength={PERSON_NAME_MAX}
            aria-label={w.myNameLabel}
            placeholder={w.myNameLabel}
            onChange={(event) => setMyName(event.target.value)}
            onKeyDown={keys}
          />
        )}
        <button type="button" className="pv-btn line" data-role="save" disabled={!ready} onClick={save}>
          {busy && <Icon name="loader-circle" size={14} spin />}
          {w.createConfirm}
        </button>
      </StepActions>
    </div>
  );
}

/** 团队里有、这台设备上还没有的那台：只有名字和一句话，不能点 */
function WaitingCard(props: { name: string; say: string }) {
  return (
    <div className="pv-vcard cl-card cl-card-waiting" data-row="waiting">
      <span className="pv-vcard-top">
        <span className="pv-logo-tile cl-mark" data-pending aria-hidden="true" />
      </span>
      <span className="pv-vcard-text cl-card-text">
        <span className="pv-vcard-name">{props.name}</span>
        <span className="pv-vcard-note cl-card-state">{props.say}</span>
      </span>
    </div>
  );
}

function SystemMark(props: { os: ReturnType<typeof rowAvatarOf> }) {
  const t = useT();
  const { os } = props;
  if (os.kind === "pending") return <span className="pv-logo-tile cl-mark" data-pending aria-hidden="true" />;
  return (
    <span className="pv-logo-tile cl-mark">
      <OsMark os={os.os} size={22} label={t.cloud.os[os.os]} />
    </span>
  );
}

function Squares(props: { links: ComputerLinks }) {
  const rows = useT().cloud.rows;
  return (
    <span className="cl-squares" role="img" aria-label={linksLabelOf(props.links, rows)}>
      {props.links.links.map((link) => (
        <i key={link.id} data-state={link.state} />
      ))}
    </span>
  );
}

function SavedState(props: { computer: CloudComputer; links: ComputerLinks; checking: boolean; measured: LineCheckDone | null; comparing: boolean }) {
  const t = useT();
  const check = useLineCheck({ computerId: props.computer.id });
  const result = props.measured ?? check.done;
  const line: Parameters<typeof closedLineOf>[0]["line"] =
    props.comparing || check.state.kind === "measuring"
      ? "measuring"
      : result !== null && result.outcome === "measured" && result.medianMs !== null
        ? { kind: lineKindWordOf(result.kind, result, t.cloud.line), ms: Math.round(result.medianMs) }
        : null;
  return <CardStateText line={closedLineOf({ links: props.links, saved: true, checking: props.checking, people: null, line })} />;
}

function CardStateText(props: { line: ClosedLine }) {
  const t = useT();
  return (
    <span className="pv-vcard-note cl-card-state" data-state={props.line.kind}>
      {closedLineText(props.line, t.cloud.cards, t.cloud.rows, t.cloud.peopleCount)}
    </span>
  );
}

function ComputerCard(props: {
  /** 没加完的那台换了地址，卡也不能换（不然动画和焦点都断了） */
  cardId: string;
  subject: CardSubject;
  probe: CloudProbe | undefined;
  checking: boolean;
  links: ComputerLinks;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  settings: CloudSettings;
  now: number;
  actions: CardActions;
  removal: CardRemoval;
  /** 这台所在的团队；不在团队里是 null */
  teamName?: string | null;
  held?: CloudComputer;
  heldLinks?: ComputerLinks | null;
  onTarget?: (target: { ssh: string; name: string } | null) => void;
  onMoved?: (from: string, to: string) => void;
  /** 在这个团队里加电脑（「加电脑」与新建团队之后那一串）；贴邀请码进来的是 null */
  team?: { id: string } | null;
  teamJoin?: boolean;
  onTeamDone?: (done: TeamDone) => void;
  initialText?: string | undefined;
  /** 别处要这台的「智能体」：每要一次加一 */
  agentsAsk?: number;
}) {
  const t = useT();
  const w = t.cloud.cards;
  const rows = t.cloud.rows;
  const { subject, actions } = props;
  const [joining, setJoining] = useState(subject.kind !== "saved" && props.open);
  const [finished, setFinished] = useState(false);
  const finish = useCallback(() => setFinished(true), []);
  const [liveLinks, setLiveLinks] = useState<ComputerLinks | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [joinedTarget, setJoinedTarget] = useState<{ ssh: string; name: string } | null>(null);
  const [measured, setMeasured] = useState<LineCheckDone | null>(null);
  const [comparing, setComparing] = useState(false);
  useEffect(() => {
    if (!props.open) {
      setJoining(false);
      setFinished(false);
    } else if (subject.kind !== "saved") setJoining(true);
  }, [props.open, subject.kind]);
  const computer = subject.kind === "saved" || subject.kind === "unnamed" ? subject.computer : (props.held ?? null);
  const savedComputer = subject.kind === "saved" ? subject.computer : props.held !== undefined && props.held.me !== null ? props.held : null;
  const headLinks = (joining || subject.kind !== "saved") && liveLinks !== null ? liveLinks : (props.heldLinks ?? props.links);
  const name = subject.kind === "pending" ? subject.addition.name : subject.kind === "new" ? (computer?.name ?? joinedTarget?.name ?? null) : subject.computer.name;
  const shownName = rowNameOf(name, rows);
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
  const recheckId = savedComputer?.id ?? null;
  const { apply } = actions;
  const settingsNow = props.settings;
  const recheck = useCallback(() => {
    if (recheckId !== null) apply(settingsNow, [recheckId]);
  }, [apply, settingsNow, recheckId]);
  const joined = savedComputer === null ? null : { links: props.heldLinks ?? props.links, name: shownMeOf(savedComputer, props.probe)?.name ?? null, probe: props.probe, recheck };
  const stored = subject.kind !== "new" || joinedTarget !== null;
  const body = rowBodyOf({ savedRow: subject.kind === "saved", stored: savedComputer !== null, joining, finished });
  const avatar = rowAvatarOf(computer === null ? null : osOf(computer, props.probe));
  const stepsShown = body.kind === "join" || savedComputer === null;
  const stateLine =
    !stepsShown && savedComputer !== null ? (
      <SavedState computer={savedComputer} links={props.heldLinks ?? props.links} checking={props.checking} measured={measured} comparing={comparing} />
    ) : note !== null ? (
      <span className="pv-vcard-note cl-card-state" data-state="unfinished">
        {note}
      </span>
    ) : (
      <CardStateText line={closedLineOf({ links: headLinks, saved: false, checking: false, people: null, line: null })} />
    );
  const { removal } = props;
  const remove = (): Promise<void> => {
    if (subject.kind === "pending") {
      forgetPendingTeam(subject.addition.ssh);
      return api.remoteSetup.pendingForget({ ssh: subject.addition.ssh }).then(actions.setPending);
    }
    if (removal !== null && removal.kind === "team")
      return teamSource.removeComputer({ teamId: removal.teamId, computerId: removal.computerId }).then(async () => actions.apply(await api.remoteSetup.get()));
    if (computer !== null) return api.remoteSetup.remove(computer.id).then((next) => actions.apply(next));
    if (joinedTarget !== null) {
      forgetPendingTeam(joinedTarget.ssh);
      return api.remoteSetup.pendingForget({ ssh: joinedTarget.ssh }).then((list) => {
        actions.setPending(list);
        props.onClose();
      });
    }
    return Promise.resolve();
  };

  const cardRef = useRef<HTMLElement>(null);
  const headRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!props.open) return;
    const card = cardRef.current;
    if (card === null || card.contains(document.activeElement)) return;
    headRef.current?.focus({ preventScroll: true });
  }, [props.open]);

  if (!props.open) {
    return (
      <button type="button" className="pv-vcard cl-card" data-row={subject.kind} aria-expanded={false} onClick={props.onOpen}>
        <span className="pv-vcard-top">
          <SystemMark os={avatar} />
          <Squares links={headLinks} />
        </span>
        <span className="pv-vcard-text cl-card-text">
          <span className="pv-vcard-name" data-placeholder={shownName.placeholder || undefined}>
            {shownName.text}
          </span>
          {stateLine}
        </span>
      </button>
    );
  }
  return (
    <section
      ref={cardRef}
      className="pv-vcard cl-card"
      data-open
      data-row={subject.kind}
      aria-label={shownName.text}
      onKeyDown={(event) => {
        if (!isUnclaimedEscape(event.nativeEvent)) return;
        event.preventDefault();
        props.onClose();
      }}
    >
      <div className="cl-card-head">
        <div className="cl-card-head-main">
          <SystemMark os={avatar} />
          <span className="pv-vcard-text cl-card-text">
            <span className="pv-vcard-name" data-placeholder={shownName.placeholder || undefined}>
              {shownName.text}
            </span>
            {stateLine}
          </span>
          <Squares links={headLinks} />
        </div>
        <button type="button" ref={headRef} className="pv-btn line cl-icon-btn" data-collapse aria-expanded aria-label={w.collapse} title={w.collapse} onClick={props.onClose}>
          <Icon name="chevron-up" size={14} strokeWidth={1.8} />
        </button>
      </div>
      {stepsShown ? (
        <div className="cl-body">
          <JoinRow
            settings={props.settings}
            initialText={props.initialText ?? ""}
            resume={resume}
            joined={joined}
            onTarget={reportTarget}
            onLinks={setLiveLinks}
            onPending={actions.setPending}
            onMoved={props.onMoved}
            onFinished={finish}
            team={props.team ?? null}
            teamJoin={props.teamJoin === true}
            onNote={setNote}
            {...(props.onTeamDone === undefined ? {} : { onTeamDone: props.onTeamDone })}
            onDone={(next) => {
              const known = new Set(props.settings.computers.filter((c) => c.me !== null).map((c) => c.id));
              const fresh = next.computers.filter((c) => c.me !== null && !known.has(c.id));
              actions.apply(
                next,
                fresh.map((c) => c.id),
              );
              api.remoteSetup.pendingList().then(actions.setPending).catch(() => undefined);
            }}
          />
          {stored && <RemoveRow label={w.removePending} description={null} pending={computer === null} name={shownName.placeholder ? null : shownName.text} onRemove={remove} />}
        </div>
      ) : (
        <SavedBody
          computer={savedComputer}
          probe={props.probe}
          checking={props.checking}
          links={props.heldLinks ?? props.links}
          settings={props.settings}
          now={props.now}
          actions={actions}
          opened={body.opened}
          agentsAsk={props.agentsAsk ?? 0}
          onInUse={setMeasured}
          onMeasuring={setComparing}
          removal={removal}
          teamName={props.teamName ?? null}
          onRemove={remove}
        />
      )}
    </section>
  );
}

/** 二段式照模型服务里删服务商：就地换成后果、标红的确认与取消 */
function RemoveRow(props: { label: string; description: string | null; ask?: string; name: string | null; pending: boolean; onRemove: () => Promise<void> }) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (armed) confirmRef.current?.focus({ preventScroll: true });
  }, [armed]);
  const ask = props.ask ?? (props.pending ? t.cloud.rows.removePending : t.cloud.removeAsk(props.name ?? ""));
  return (
    <div className="cl-row cl-remove" data-row="remove" data-armed={armed || undefined}>
      <span className="cl-row-text">
        <span className="cl-row-name">{props.label}</span>
        {armed ? (
          <span className="cl-row-desc cloud-secondary" role="alert">
            {ask}
          </span>
        ) : (
          props.description !== null && <span className="cl-row-desc cloud-secondary">{props.description}</span>
        )}
      </span>
      <span className="cl-row-end">
        {armed ? (
          <>
            <button type="button" className="pv-btn line" disabled={busy} onClick={() => setArmed(false)}>
              {t.cloud.cancel}
            </button>
            <button
              type="button"
              ref={confirmRef}
              className="pv-btn danger-solid"
              data-confirm
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void props.onRemove().finally(() => setBusy(false));
              }}
            >
              {busy && <Icon name="loader-circle" size={14} spin />}
              {t.cloud.removeConfirm}
            </button>
          </>
        ) : (
          <button type="button" className="pv-btn line" data-remove onClick={() => setArmed(true)}>
            {t.cloud.cards.action.remove}
          </button>
        )}
      </span>
    </div>
  );
}

/** 连不上时标签里照样是记着的那份：比空着更有用 */
function SavedBody(props: {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  checking: boolean;
  links: ComputerLinks;
  settings: CloudSettings;
  now: number;
  actions: CardActions;
  opened: "line" | "agents" | null;
  /** 别处要这台的「智能体」：每要一次加一 */
  agentsAsk: number;
  onInUse: (result: LineCheckDone) => void;
  onMeasuring: (measuring: boolean) => void;
  removal: CardRemoval;
  teamName: string | null;
  onRemove: () => Promise<void>;
}) {
  const t = useT();
  const rows = t.cloud.rows;
  const w = t.cloud.cards;
  const { computer, probe, links, actions } = props;
  const me = useMeProfile();
  const ownModel = useContext(OwnModelContext);
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  const [tab, setTab] = useState<CardTab>(cardTabOf(props.agentsAsk > 0 ? "agents" : props.opened));
  const [asked, setAsked] = useState(props.opened === "line");
  const takeAsk = useCallback(() => setAsked(false), []);
  useEffect(() => {
    if (props.agentsAsk > 0) setTab("agents");
  }, [props.agentsAsk]);
  const finishedShown = useRef(new Set<LinkedAgentId>());
  const onFinishedShown = useCallback((agent: LinkedAgentId) => {
    finishedShown.current.add(agent);
  }, []);
  useEffect(() => {
    const shown = finishedShown.current;
    const computerId = computer.id;
    return () => {
      for (const agent of shown) void agentsIpc.updateSeen({ computerId, agent }).catch(() => undefined);
      shown.clear();
    };
  }, [computer.id]);
  const body = savedBodyOf(links, probe);
  const reprobe = (): void => actions.apply(props.settings, [computer.id]);
  const view = viewOfComputer(computer, probe, t.cloud.members.nameSeparator);
  const snapshot = (): AskPageState => ({
    page: "list",
    computers: [
      {
        computer,
        probe,
        status: statusLineOf(statusFactOf(probe), view.viewer, view.managerNames, computer.ssh, computer.name, t),
        facts: askFactsOf({ computer, probe, links, teamName: props.teamName, ownModel }, t),
      },
    ],
    unfinished: [],
    loadError: null,
    editing: null,
    lines: NO_LINES,
  });
  const tabsRef = useRef<HTMLDivElement>(null);
  if (body === "name" && probe !== undefined && probe.reachable) {
    const others = joinSuggestion(me.name, props.settings.computers, computer.id);
    const items = stepRowsOf(links).map((row) => ({
      id: row.id,
      name: rows.linkName[row.id],
      state: row.state,
      broken: false,
      right: stepRightOf(row, { ssh: computer.ssh, verified: null, codeUsed: false, name: null, loginUnknown: false, ownModel: links.links[4]?.ownModel === true }, null, w, rows),
    }));
    return (
      <div className="cl-body">
        <StepList
          items={items}
          label={computer.name}
          current={<IdentityEditor computer={computer} probe={probe} suggestion={computer.me?.name ?? others} onDone={(next) => actions.apply(next, [computer.id])} />}
        />
      </div>
    );
  }
  const broken = body === "broken" ? links.links.find((link) => link.state === "broken") : undefined;
  const reason = broken !== undefined && broken.state === "broken" ? broken.reason : null;
  const unreachable = probe !== undefined && !probe.reachable ? probe : null;
  const teach = agentTeachOf(reason);
  const asksAgent = teach !== null && teach.kind === "install" && teach.missing === "claude";
  const reached = probe !== undefined && probe.reachable && probe.python3 ? probe : null;
  const claudeThere = reached?.claudePath ?? null;
  const ownModelWhy = links.links[4]?.ownModel === true && reached !== null ? (claudeThere === null ? "claude" : "login") : null;
  const seenAt = membersOf(probe, computer)?.staleSince ?? null;
  const tabNames: Record<CardTab, string> = { lines: rows.line, details: rows.details, agents: rows.agents };
  const loginDirChoices = loginDirChoicesOf(probe !== undefined && probe.reachable ? probe : null);
  const pick = (next: CardTab): void => {
    setTab(next);
    requestAnimationFrame(() => tabsRef.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus({ preventScroll: true }));
  };
  const order: CardTab[] = ["details", "lines", "agents"];
  return (
    <>
      {reason !== null && reason !== "login-unknown" && (
        <div className="cl-problem" data-reason={reason}>
          {teach !== null && probe !== undefined && probe.reachable ? (
            <div className="cl-row cl-problem-row">
              <span className="cl-row-text">
                <span className="cl-row-name" data-bad>
                  {asksAgent ? w.agentPick.question : rows.linkBroken[reason]}
                </span>
              </span>
              <div className="cl-row-under">
                <AgentTeachStep teach={teach} probe={probe} ssh={computer.ssh} computer={computer.name} configDir={computer.claudeConfigDir} snapshot={snapshot} asked={asksAgent} orbitaRow={tab === "agents"} onRecheck={reprobe} />
              </div>
            </div>
          ) : (
            <div className="cl-row cl-problem-row">
              <span className="cl-row-text">
                <span className="cl-row-name" data-bad>
                  {props.checking ? w.checking : rows.linkBroken[reason]}
                </span>
                <span className="cl-row-desc cloud-secondary">{seenAt === null ? w.neverSeen : w.lastSeen(relativeTime(seenAt, t))}</span>
              </span>
              <span className="cl-row-end">
                <ErrorActions retry={reason === "host-key" ? null : { label: rows.retry, busy: props.checking, onRetry: reprobe }} snapshot={snapshot} />
              </span>
              {reason === "host-key" && unreachable !== null && (
                <div className="cl-row-under">
                  <Unreachable
                    quiet
                    reason="host-key"
                    detail={unreachable.detail}
                    ssh={computer.ssh}
                    computer={computer.name}
                    onRetry={reprobe}
                    confirmed={confirmed}
                    onConfirmed={(recheck) => {
                      setConfirmed({ ssh: computer.ssh, recheck });
                      reprobe();
                    }}
                  />
                </div>
              )}
              {reason === "no-key" && (
                <div className="cl-row-under">
                  <KeyToSend />
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {reason === null && ownModelWhy !== null && reached !== null && (
        <div className="cl-problem" data-reason="own-model">
          <div className="cl-row cl-problem-row">
            <span className="cl-row-text">
              <span className="cl-row-name">{w.ownModelRow}</span>
            </span>
            <div className="cl-row-under">
              <StepSay>{w.say.ownModel(computer.name, accountOfSsh(computer.ssh), ownModelWhy)}</StepSay>
              {claudeThere !== null && (
                <StepActions>
                  <TerminalButton
                    label={w.action.loginThere}
                    build={(shell) => sshSessionCommand(computer.ssh, shell, claudeLoginRemote(claudeThere, reached.loginDir?.dir ?? reached.loginDirs[0]?.dir ?? null, reached.home))}
                  />
                </StepActions>
              )}
            </div>
          </div>
        </div>
      )}
      <div
        className="cl-tabs"
        role="tablist"
        aria-label={w.tabs(computer.name)}
        ref={tabsRef}
        onKeyDown={(event) => {
          if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
          event.preventDefault();
          const at = order.indexOf(tab);
          const next = order[(at + (event.key === "ArrowRight" ? 1 : order.length - 1)) % order.length];
          if (next !== undefined) pick(next);
        }}
      >
        {order.map((each) => (
          <button
            key={each}
            type="button"
            role="tab"
            className="cl-tab"
            data-tab={each}
            id={`cl-tab-${computer.id}-${each}`}
            aria-selected={tab === each}
            aria-controls={`cl-panel-${computer.id}`}
            tabIndex={tab === each ? 0 : -1}
            onClick={() => setTab(each)}
          >
            {tabNames[each]}
          </button>
        ))}
      </div>
      <div className="cl-body" role="tabpanel" id={`cl-panel-${computer.id}`} aria-labelledby={`cl-tab-${computer.id}-${tab}`} data-panel={tab}>
        {tab === "lines" && (
          <LinesPanel computer={computer} computers={props.settings.computers} probe={probe} viewer={view.viewer} onInUse={props.onInUse} onMeasuring={props.onMeasuring} asked={asked} onAskTaken={takeAsk} />
        )}
        {tab === "details" && (
          <DetailsPanel
            computer={computer}
            probe={probe}
            viewer={view.viewer}
            now={props.now}
            settings={props.settings}
            actions={actions}
            removal={props.removal}
            teamName={props.teamName}
            onRemove={props.onRemove}
          />
        )}
        {tab === "agents" && (
          <AgentsPanel
            computer={computer}
            probe={probe !== undefined && probe.reachable ? probe : null}
            checking={props.checking}
            now={props.now}
            pickerAbove={asksAgent}
            loginDirRow={loginDirChoices === null ? null : <LoginDirRow computer={computer} choices={loginDirChoices} now={props.now} onSaved={(next) => actions.apply(next, [computer.id])} />}
            snapshot={snapshot}
            onFinishedShown={onFinishedShown}
            onRecheck={reprobe}
          />
        )}
      </div>
    </>
  );
}

function KeyToSend() {
  const [local, , setKey] = useLocalKey();
  return <LocalKeyPanel local={local} onGenerated={setKey} note="" primary={false} />;
}

function DetailRow(props: { label: string; row: string; value: React.ReactNode; under?: React.ReactNode; title?: string }) {
  return (
    <div className="cl-row cl-detail" data-row={props.row}>
      <span className="cl-row-name">{props.label}</span>
      <span className="cl-row-end cl-detail-value" title={props.title}>
        {props.value}
      </span>
      {props.under !== undefined && props.under !== null && props.under !== false && <div className="cl-row-under">{props.under}</div>}
    </div>
  );
}

function DetailsPanel(props: {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  viewer: CloudViewer;
  now: number;
  settings: CloudSettings;
  actions: CardActions;
  removal: CardRemoval;
  teamName: string | null;
  onRemove: () => Promise<void>;
}) {
  const t = useT();
  const w = t.cloud.cards;
  const [longer, setLonger] = useState(false);
  const { computer, probe, actions } = props;
  const os = osOf(computer, probe);
  const reachable = probe !== undefined && probe.reachable ? probe : null;
  const retention = reachable !== null && reachable.python3 ? retentionRowOf(reachable.retention, props.viewer) : null;
  const saved = (next: CloudSettings): void => actions.apply(next, []);
  const account = accountOfSsh(computer.ssh);
  const shown = detailRowsOf({ account, os, retention: retention !== null, removal: props.removal !== null });
  const waiting = useCloudLinks().filter((link) => link.computerId === computer.id && link.state === "pending-unlink").length;
  const waitingAsk = waiting > 0 ? t.cloud.removeAskWaiting(computer.name, waiting) : "";
  return (
    <div className="cl-details">
      <NameField computer={computer} onSaved={saved} />
      {shown.includes("account") && account !== null && (
        <DetailRow label={props.teamName === null ? t.cloud.accountLabel : t.cloud.teamAccountLabel} row="account" value={<span className="cloud-secondary">{account}</span>} />
      )}
      <DetailRow label={t.cloud.address} row="address" value={<span className="cloud-secondary">{computer.ssh}</span>} />
      {shown.includes("os") && <DetailRow label={t.cloud.osLabel} row="os" value={<span className="cloud-secondary">{t.cloud.os[os]}</span>} />}
      {shown.includes("retention") && retention !== null && (
        <DetailRow
          label={t.cloud.retention.label}
          row="retention"
          value={
            <>
              <span className="cloud-secondary">{retention.value.kind === "days" ? t.cloud.retention.value(retention.value.days) : t.cloud.retention.unknownValue}</span>
              {retention.longer && (
                <Disclosure open={longer} onToggle={() => setLonger((v) => !v)}>
                  {t.cloud.retention.longer}
                </Disclosure>
              )}
            </>
          }
          under={
            retention.longer && longer && reachable !== null && reachable.retention !== undefined ? (
              <RetentionDetail retention={reachable.retention} home={reachable.home} account={computer.ssh.includes("@") ? (computer.ssh.split("@")[0] ?? null) : null} />
            ) : null
          }
        />
      )}
      {shown.includes("remove") &&
        props.removal !== null &&
        (props.removal.kind === "team" ? (
          <RemoveRow
            label={t.team.removeComputer}
            description={t.team.removeComputerDesc}
            ask={`${t.team.removeComputerAsk(computer.name)}${waitingAsk}`}
            name={computer.name}
            pending={false}
            onRemove={props.onRemove}
          />
        ) : (
          <RemoveRow
            label={w.removeComputer}
            description={w.removeComputerDesc}
            ask={`${t.cloud.removeAsk(computer.name)}${waitingAsk}`}
            name={computer.name}
            pending={false}
            onRemove={props.onRemove}
          />
        ))}
    </div>
  );
}

/** 没改过时 Esc 不在这里吞掉，照常收起卡片 */
function InlineField(props: {
  label: string;
  row: string;
  value: string;
  draft: string;
  onDraft: (next: string) => void;
  canSave: boolean;
  busy: boolean;
  onSave: () => void;
  invalid: boolean;
  placeholder?: string;
  maxLength?: number;
  mono?: boolean;
  under?: React.ReactNode;
  disabled?: boolean;
}) {
  const t = useT();
  const dirty = props.draft !== props.value;
  return (
    <DetailRow
      label={props.label}
      row={props.row}
      value={
        <>
          {(dirty || props.busy) && (
            <button type="button" className="pv-btn line" data-role="save" disabled={!props.canSave || props.busy} onClick={props.onSave}>
              {props.busy && <Icon name="loader-circle" size={14} spin />}
              {t.cloud.cards.action.save}
            </button>
          )}
          <input
            className="pv-input cl-field"
            value={props.draft}
            spellCheck={false}
            maxLength={props.maxLength}
            disabled={props.disabled}
            aria-label={props.label}
            placeholder={props.placeholder}
            aria-invalid={props.invalid || undefined}
            onChange={(event) => props.onDraft(event.target.value)}
            onKeyDown={(event) => {
              if (isFieldSubmitKey(event, "enter")) {
                event.preventDefault();
                if (props.canSave && !props.busy) props.onSave();
              } else if (event.key === "Escape" && !event.nativeEvent.isComposing && dirty) {
                event.preventDefault();
                props.onDraft(props.value);
              }
            }}
          />
        </>
      }
      under={props.under}
    />
  );
}

function NameField(props: { computer: CloudComputer; onSaved: (next: CloudSettings) => void }) {
  const t = useT();
  const { computer } = props;
  const [draft, setDraft] = useState(computer.name);
  const [saving, setSaving] = useState(false);
  useLayoutEffect(() => setDraft(computer.name), [computer.name]);
  const state = nameSaveOf(draft, computer.name, isCloudComputerName);
  const save = (): void => {
    if (!state.enabled || saving) return;
    setSaving(true);
    void api.remoteSetup
      .update({ id: computer.id, name: draft.trim(), ssh: computer.ssh, claudeConfigDir: computer.claudeConfigDir })
      .then(props.onSaved)
      .finally(() => setSaving(false));
  };
  return (
    <InlineField
      label={t.cloud.nameLabel}
      row="name"
      value={computer.name}
      draft={draft}
      onDraft={setDraft}
      canSave={state.enabled}
      busy={saving}
      onSave={save}
      invalid={state.invalid}
      maxLength={40}
      under={
        state.invalid ? (
          <span className="cloud-field-hint" data-bad role="alert">
            {t.cloud.nameInvalid}
          </span>
        ) : null
      }
    />
  );
}

function IdentityEditor(props: { computer: CloudComputer; probe: Reachable; suggestion: string; onDone: (settings: CloudSettings) => void }) {
  const t = useT();
  const { computer, probe } = props;
  const [name, setName] = useState(props.suggestion);
  const [typed, setTyped] = useState(false);
  useEffect(() => {
    if (!typed) setName(props.suggestion);
  }, [props.suggestion, typed]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const view = nameFormOf({ people: probe.people, meId: probe.me?.id ?? null, pickedId, renaming: false, busy });
  const nameProblem = personNameProblem(name);
  const valid = nameProblem === null;
  const hint =
    problem ??
    (nameProblem === "too-long"
      ? t.cloud.identityNameProblem["too-long"](PERSON_NAME_MAX)
      : nameProblem === "bad-char" || nameProblem === "invisible"
        ? t.cloud.identityNameProblem[nameProblem]
        : null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, [computer.id]);
  const finish = (result: Promise<CloudNameResult>, attempted: string): void => {
    setBusy(true);
    setProblem(null);
    void result
      .then((outcome) => {
        if (outcome.ok) props.onDone(outcome.settings);
        else if (outcome.failure === "taken") {
          setProblem(view.names.length === 0 ? t.cloud.identityTaken(attempted, computer.name) : `${t.cloud.identityTaken(attempted, computer.name)} ${t.cloud.identityTakenAdopt}`);
        } else setProblem(nameFailedLine(outcome.failure, computer.name, t));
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
    <div className="cloud-identity" data-computer={computer.id}>
      <StepSay>{t.cloud.rows.todo.named}</StepSay>
      {hint !== null && (
        <span className="cloud-field-hint" data-bad role="alert">
          {hint}
        </span>
      )}
      <StepActions>
        <input
          ref={inputRef}
          className="pv-input cloud-me-input"
          data-focus
          value={name}
          aria-label={t.cloud.identityLabel}
          placeholder={t.cloud.identityPlaceholder}
          aria-invalid={hint !== null ? true : undefined}
          onChange={(event) => {
            setName(event.target.value);
            setTyped(true);
            setProblem(null);
            setPickedId(null);
          }}
          onKeyDown={(event) => {
            if (isFieldSubmitKey(event, "enter")) save();
          }}
        />
        <button type="button" className="pv-btn line" data-role="save" disabled={!valid || busy} onClick={save}>
          {busy && pickedId === null && <Icon name="loader-circle" size={14} spin />}
          {t.cloud.cards.action.save}
        </button>
      </StepActions>
      <NamePicker
        view={view}
        onPick={setPickedId}
        onConfirm={(choice) => finish(api.remoteSetup.adopt({ computerId: computer.id, personId: choice.personId }), choice.name)}
      />
    </div>
  );
}

/** 「Claude Code 登录目录」那一行：放在「智能体」页 Claude Code 那几行后面 */
function LoginDirRow(props: { computer: CloudComputer; choices: ({ dir: null } | CloudLoginDir)[]; now: number; onSaved: (next: CloudSettings) => void }) {
  const t = useT();
  const { computer } = props;
  return (
    <DetailRow
      label={t.cloud.loginDirLabel}
      row="login-dir"
      value={
        <LoginChoice
          choices={props.choices}
          current={computer.claudeConfigDir}
          computer={computer.name}
          now={props.now}
          onPick={(dir) => {
            void api.remoteSetup.update({ id: computer.id, name: computer.name, ssh: computer.ssh, claudeConfigDir: dir }).then(props.onSaved);
          }}
        />
      }
    />
  );
}

/** 几个登录目录时选用哪一个：设置页的下拉；「自动」在最前 */
function LoginChoice(props: { choices: ({ dir: null } | CloudLoginDir)[]; current: string | null; computer: string; now: number; onPick: (dir: string | null) => void }) {
  const t = useT();
  const stateOf = (d: CloudLoginDir): string =>
    d.state === "unknown"
      ? t.cloud.loginDirUnknown
      : d.expiresAt === null
        ? d.state === "usable"
          ? t.cloud.loginDirSignedIn
          : t.cloud.loginExpiredNoDate(props.computer)
        : d.state === "usable"
          ? t.cloud.loginDirUsable(shortDate(d.expiresAt, props.now))
          : t.cloud.loginDirExpired(shortDate(d.expiresAt, props.now));
  const items: MenuItem[] = props.choices.map((choice) =>
    choice.dir === null
      ? { id: "auto", label: t.cloud.loginDirAuto, checked: props.current === null, onSelect: () => props.onPick(null) }
      : { id: choice.dir, label: choice.dir, subLabel: stateOf(choice), checked: props.current === choice.dir, onSelect: () => props.onPick(choice.dir) },
  );
  const label = props.current ?? t.cloud.loginDirAuto;
  return (
    <Menu
      items={items}
      panelMinWidth={240}
      trigger={({ open, toggle }) => (
        <SelectButton open={open} onClick={toggle} title={`${t.cloud.loginDirLabel}: ${label}`}>
          {label}
        </SelectButton>
      )}
    />
  );
}
