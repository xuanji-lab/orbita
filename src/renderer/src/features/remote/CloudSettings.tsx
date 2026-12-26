import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import "../settings/providers-view.css";
import "../settings/card-wall.css";
import "./cloud.css";
import type { CloudComputer, CloudInvite, CloudLoginDir, CloudMark, CloudMember, CloudNameResult, CloudPendingAddition, CloudProbe, CloudSettings } from "@shared/remote-setup";
import { isCloudComputerName, PERSON_NAME_MAX, personNameProblem, sameSshAddress } from "@shared/remote-setup";
import type { LineCheckDone } from "@shared/remote-line";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { isUnclaimedEscape } from "../../shell/escape-key.ts";
import { Menu, type MenuItem } from "../../shell/Menu";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { relativeTime } from "../../shell/relative-time.ts";
import { WallGroupHead } from "../settings/WallToolbar";
import { SelectButton } from "../settings/SettingControls";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { AgentTeachStep, JoinRow, NamePicker } from "./JoinCloudComputer.tsx";
import { finishedComputers, nameFormOf, unfinishedRows, type JoinResume } from "./join-flow.ts";
import { LocalKeyPanel, Unreachable } from "./ConnectHelp.tsx";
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
  type LoginState,
  type PendingMember,
} from "./cloud-view.ts";
import { PersonAvatar } from "./PersonAvatar.tsx";
import { PictureChooser } from "./PictureChooser.tsx";
import { joinSuggestion } from "./me-name-view.ts";
import { useMeProfile } from "./useMeProfile.ts";
import { pictureOf } from "./person-picture-urls.ts";
import { usePersonPictures } from "./usePersonPictures.ts";
import { AddressHint, Disclosure, Note, RetentionDetail, useLocalKey } from "./SetupGuide.tsx";
import { addressProblemOf, type HostKeyConfirmed } from "./setup-guide.ts";
import { NO_LINES, type AskPageState } from "./ask-orbita.ts";
import { addressKey, addressSaveOf, bySeen, keyAfterMove, linksLabelOf, loginChoicesOf, nameSaveOf, rowBodyOf, rowNameOf, savedBodyOf, withMove, withSeen } from "./computer-row.ts";
import { rowAvatarOf } from "./os-mark.ts";
import { OsMark } from "./OsMark.tsx";
import { computerLinks, type ComputerLinks } from "../../../../shared/remote-links.ts";
import { ErrorActions } from "./ErrorActions.tsx";
import { useLineCheck } from "./LineMeasure.tsx";
import { memberLineRow, memberLineText } from "./member-line.ts";
import { LinesPanel } from "./LinesPanel.tsx";
import { lineKindWordOf } from "./line-progress.ts";
import { CardWall, type WallItem } from "./CardWall.tsx";
import { StepList, StepActions, StepSay } from "./StepList.tsx";
import { agentTeachOf, closedLineOf, closedLineText, stepRightOf, stepRowsOf, type ClosedLine } from "./step-rows.ts";
import { cardTabOf, type CardTab } from "./card-wall.ts";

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
  const [open, setOpen] = useState<string | null>(null);
  const focusBack = useRef<string | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const [moved, setMoved] = useState<ReadonlyMap<string, string>>(new Map());
  const keyOf = (subject: CardSubject): string => keyAfterMove(moved, cardKey(subject));
  const onMoved = useCallback((from: string, to: string) => setMoved((current) => withMove(current, from, to)), []);
  const seen = useRef<readonly string[]>([]);
  const [adding, setAdding] = useState<{ serial: number } | null>(null);
  const [addingSsh, setAddingSsh] = useState<string | null>(null);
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

  // 名册被清过的那台起名是必需的：探测一说没有我、又没有别的开着，那一张就自己点开
  const needing = settings === null ? [] : finishedComputers(settings.computers).filter((c) => needsName(probes.get(c.id)));
  const needingKey = needing.map((c) => c.id).join(",");
  useEffect(() => {
    const first = needing[0];
    if (first === undefined) return;
    setOpen((current) => current ?? keyOf({ kind: "saved", computer: first }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needingKey]);

  useEffect(() => {
    const back = focusBack.current;
    if (open !== null || back === null) return;
    focusBack.current = null;
    const cell = Array.from(pageRef.current?.querySelectorAll<HTMLElement>(".cl-cell") ?? []).find((each) => each.dataset.key === back);
    cell?.querySelector<HTMLElement>(".cl-card")?.focus({ preventScroll: true });
  }, [open]);

  const onAddingTarget = useCallback((target: { ssh: string; name: string } | null) => setAddingSsh(target === null ? null : target.ssh), []);

  if (settings === null) {
    return (
      <div className="wall-page cloud-page">
        {error === null ? <PanelEmpty busy>{t.cloud.checking}</PanelEmpty> : <PanelEmpty tone="danger">{error}</PanelEmpty>}
      </div>
    );
  }
  const actions: CardActions = {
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
  const listed: CardSubject[] = [
    ...finishedComputers(settings.computers).map((computer): CardSubject => ({ kind: "saved", computer })),
    ...unfinishedRows(settings.computers, pending).map((row): CardSubject => (row.kind === "pending" ? { kind: "pending", addition: row.addition } : { kind: "unnamed", computer: row.computer })),
  ].filter((subject) => subject.kind === "new" || !held(subject.kind === "pending" ? subject.addition.ssh : subject.computer.ssh));
  seen.current = withSeen(seen.current, listed.map(keyOf));
  const subjects = bySeen(listed, keyOf, seen.current);
  const linksOf = (subject: CardSubject): ComputerLinks => {
    if (subject.kind === "pending") return computerLinks({ kind: "pending", addition: subject.addition, probe: null });
    if (subject.kind === "new") return computerLinks({ kind: "pending", addition: { ssh: "", name: "", fingerprints: [], verified: null }, probe: null });
    const { computer } = subject;
    return computerLinks({ kind: "saved", computer, probe: probes.get(computer.id) ?? null, lastReachable: lastReachable.get(computer.id) ?? null });
  };
  const openAdd = (): void => {
    setAdding((current) => ({ serial: (current?.serial ?? 0) + 1 }));
    setAddingSsh(null);
    setOpen(NEW_KEY);
  };
  const close = (key: string): void => {
    if (key === NEW_KEY) {
      setAdding(null);
      setAddingSsh(null);
      focusBack.current = ADD_KEY;
    } else focusBack.current = key;
    setOpen((current) => (current === key ? null : current));
  };
  const heldComputer = addingSsh === null ? undefined : settings.computers.find((c) => sameSshAddress(c.ssh, addingSsh));
  const items: WallItem[] = subjects.map((subject) => {
    const key = keyOf(subject);
    const computer = subject.kind === "saved" || subject.kind === "unnamed" ? subject.computer : null;
    return {
      key,
      node: (
        <ComputerCard
          cardId={key}
          subject={subject}
          probe={computer === null ? undefined : probes.get(computer.id)}
          checking={computer !== null && checking.has(computer.id)}
          links={linksOf(subject)}
          open={open === key}
          onOpen={() => setOpen(key)}
          onClose={() => close(key)}
          settings={settings}
          now={now}
          actions={actions}
          onMoved={onMoved}
        />
      ),
    };
  });
  if (adding !== null) {
    items.push({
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
          open={open === NEW_KEY}
          onOpen={() => setOpen(NEW_KEY)}
          onClose={() => close(NEW_KEY)}
          onTarget={onAddingTarget}
          settings={settings}
          now={now}
          actions={actions}
        />
      ),
    });
  }
  if (adding === null || addingSsh !== null) {
    items.push({
      key: ADD_KEY,
      node: (
        <button type="button" className="pv-vcard blank cl-card cl-add-card" data-add onClick={openAdd}>
          <Icon name="plus" size={16} strokeWidth={1.8} />
          <span>{t.cloud.add}</span>
        </button>
      ),
    });
  }
  return (
    <div className="wall-page cloud-page" ref={pageRef}>
      <div className="wall">
        <section className="pv-wall-group">
          <WallGroupHead title={t.cloud.title} />
          <p className="cl-lead">{t.cloud.intro}</p>
          <CardWall items={items} openKey={open} label={t.cloud.title} />
        </section>
      </div>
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

function SavedState(props: { computer: CloudComputer; links: ComputerLinks; checking: boolean; people: number | null; measured: LineCheckDone | null; comparing: boolean }) {
  const t = useT();
  const check = useLineCheck({ computerId: props.computer.id });
  const result = props.measured ?? check.done;
  const line: Parameters<typeof closedLineOf>[0]["line"] =
    props.comparing || check.state.kind === "measuring"
      ? "measuring"
      : result !== null && result.outcome === "measured" && result.medianMs !== null
        ? { kind: lineKindWordOf(result.kind, result, t.cloud.line), ms: Math.round(result.medianMs) }
        : null;
  return <CardStateText line={closedLineOf({ links: props.links, saved: true, checking: props.checking, people: props.people, line })} />;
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
  held?: CloudComputer;
  heldLinks?: ComputerLinks | null;
  onTarget?: (target: { ssh: string; name: string } | null) => void;
  onMoved?: (from: string, to: string) => void;
}) {
  const t = useT();
  const w = t.cloud.cards;
  const rows = t.cloud.rows;
  const { subject, actions } = props;
  const [joining, setJoining] = useState(subject.kind !== "saved" && props.open);
  const [finished, setFinished] = useState(false);
  const finish = useCallback(() => setFinished(true), []);
  const [liveLinks, setLiveLinks] = useState<ComputerLinks | null>(null);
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
      <SavedState computer={savedComputer} links={props.heldLinks ?? props.links} checking={props.checking} people={count} measured={measured} comparing={comparing} />
    ) : (
      <CardStateText line={closedLineOf({ links: headLinks, saved: false, checking: false, people: null, line: null })} />
    );
  const remove = (): Promise<void> => {
    if (subject.kind === "pending") return api.remoteSetup.pendingForget({ ssh: subject.addition.ssh }).then(actions.setPending);
    if (computer !== null) return api.remoteSetup.remove(computer.id).then((next) => actions.apply(next));
    if (joinedTarget !== null)
      return api.remoteSetup.pendingForget({ ssh: joinedTarget.ssh }).then((list) => {
        actions.setPending(list);
        props.onClose();
      });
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
        <button type="button" ref={headRef} className="cl-card-head-main" aria-expanded onClick={props.onClose}>
          <SystemMark os={avatar} />
          <span className="pv-vcard-text cl-card-text">
            <span className="pv-vcard-name" data-placeholder={shownName.placeholder || undefined}>
              {shownName.text}
            </span>
            {stateLine}
          </span>
          <Squares links={headLinks} />
        </button>
        <button type="button" className="pv-btn line cl-icon-btn" data-collapse aria-label={w.collapse} title={w.collapse} onClick={props.onClose}>
          <Icon name="chevron-up" size={14} strokeWidth={1.8} />
        </button>
      </div>
      {stepsShown ? (
        <div className="cl-body">
          <JoinRow
            settings={props.settings}
            initialText=""
            resume={resume}
            joined={joined}
            onTarget={reportTarget}
            onLinks={setLiveLinks}
            onPending={actions.setPending}
            onMoved={props.onMoved}
            onFinished={finish}
            onDone={(next) => {
              const known = new Set(props.settings.computers.filter((c) => c.me !== null).map((c) => c.id));
              actions.apply(
                next,
                next.computers.filter((c) => c.me !== null && !known.has(c.id)).map((c) => c.id),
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
          onInUse={setMeasured}
          onMeasuring={setComparing}
          onRemove={remove}
        />
      )}
    </section>
  );
}

/** 二段式照模型服务里删服务商：就地换成后果、标红的确认与取消 */
function RemoveRow(props: { label: string; description: string | null; name: string | null; pending: boolean; onRemove: () => Promise<void> }) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (armed) confirmRef.current?.focus({ preventScroll: true });
  }, [armed]);
  const ask = props.pending ? t.cloud.rows.removePending : t.cloud.removeAsk(props.name ?? "");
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
  opened: "line" | null;
  onInUse: (result: LineCheckDone) => void;
  onMeasuring: (measuring: boolean) => void;
  onRemove: () => Promise<void>;
}) {
  const t = useT();
  const rows = t.cloud.rows;
  const w = t.cloud.cards;
  const { computer, probe, links, actions } = props;
  const me = useMeProfile();
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  const [tab, setTab] = useState<CardTab>(cardTabOf(props.opened));
  const [asked, setAsked] = useState(props.opened === "line");
  const takeAsk = useCallback(() => setAsked(false), []);
  const body = savedBodyOf(links, probe);
  const reprobe = (): void => actions.apply(props.settings, [computer.id]);
  const view = viewOfComputer(computer, probe, t.cloud.members.nameSeparator);
  const snapshot = (): AskPageState => ({
    page: "list",
    computers: [{ computer, probe, status: statusLineOf(statusFactOf(probe), view.viewer, view.managerNames, computer.ssh, computer.name, t) }],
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
      right: stepRightOf(row, { ssh: computer.ssh, verified: null, codeUsed: false, name: null, loginUnknown: false }, null, w, rows),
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
  const seenAt = membersOf(probe, computer)?.staleSince ?? null;
  const tabNames: Record<CardTab, string> = { members: rows.members, lines: rows.line, details: rows.details };
  const pick = (next: CardTab): void => {
    setTab(next);
    requestAnimationFrame(() => tabsRef.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus({ preventScroll: true }));
  };
  const order: CardTab[] = ["members", "lines", "details"];
  return (
    <>
      {reason !== null && reason !== "login-unknown" && (
        <div className="cl-problem" data-reason={reason}>
          {teach !== null && probe !== undefined && probe.reachable ? (
            <div className="cl-row cl-problem-row">
              <span className="cl-row-text">
                <span className="cl-row-name" data-bad>
                  {rows.linkBroken[reason]}
                </span>
              </span>
              <div className="cl-row-under">
                <AgentTeachStep teach={teach} probe={probe} ssh={computer.ssh} computer={computer.name} snapshot={snapshot} />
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
        {tab === "members" && <MembersTab computer={computer} probe={probe} settings={props.settings} now={props.now} actions={actions} onRename={() => setTab("details")} onLines={() => setTab("lines")} />}
        {tab === "lines" && (
          <LinesPanel computer={computer} probe={probe} viewer={view.viewer} onInUse={props.onInUse} onMeasuring={props.onMeasuring} asked={asked} onAskTaken={takeAsk} />
        )}
        {tab === "details" && <DetailsPanel computer={computer} probe={probe} viewer={view.viewer} now={props.now} settings={props.settings} actions={actions} onRemove={props.onRemove} />}
      </div>
    </>
  );
}

function KeyToSend() {
  const [local, , setKey] = useLocalKey();
  return <LocalKeyPanel local={local} onGenerated={setKey} note="" primary={false} />;
}

function MembersTab(props: { computer: CloudComputer; probe: CloudProbe | undefined; settings: CloudSettings; now: number; actions: CardActions; onRename: () => void; onLines: () => void }) {
  const t = useT();
  const rows = t.cloud.rows;
  const { computer, probe, actions } = props;
  const [inviting, setInviting] = useState(false);
  const inviteButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (inviting || !refocus.current) return;
    refocus.current = false;
    inviteButton.current?.focus();
  }, [inviting]);
  const row = cloudRowOf(computer, probe);
  const members = membersOf(probe, computer);
  const me = shownMeOf(computer, probe);
  const role = roleOf(me, members?.people ?? null);
  const { viewer, managerNames } = viewOfComputer(computer, probe, t.cloud.members.nameSeparator);
  const live = probe !== undefined && probe.reachable && probe.python3;
  return (
    <div className="cl-members">
      {members === null || members.people.length === 0 ? (
        <p className="cl-step-say">{rows.noMembers}</p>
      ) : (
        <MembersSection
          computer={computer}
          people={members.people}
          meId={me?.id ?? null}
          role={role}
          staleSince={members.staleSince}
          live={live && members.staleSince === null}
          onRename={props.onRename}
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
      {row.invite && !inviting && (
        <div className="cl-row cl-row-last" data-row="invite">
          <span className="cl-row-text" />
          <span className="cl-row-end">
            <button type="button" className="pv-btn line" data-invite ref={inviteButton} onClick={() => setInviting(true)}>
              {t.cloud.invite.action}
            </button>
          </span>
        </div>
      )}
      {inviting && probe !== undefined && probe.reachable && (
        <InviteSheet
          computer={computer}
          probe={probe}
          route={routeOf(computer, probe)}
          viewer={viewer}
          managerNames={managerNames}
          onRoute={props.onLines}
          onInvites={(invites) => actions.invitesChanged(computer.id, invites)}
          onClose={() => {
            refocus.current = true;
            setInviting(false);
          }}
        />
      )}
    </div>
  );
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
  onRemove: () => Promise<void>;
}) {
  const t = useT();
  const w = t.cloud.cards;
  const [longer, setLonger] = useState(false);
  const { computer, probe, actions } = props;
  const os = osOf(computer, probe);
  const reachable = probe !== undefined && probe.reachable ? probe : null;
  const retention = reachable !== null && reachable.python3 ? retentionRowOf(reachable.retention, props.viewer) : null;
  const me = shownMeOf(computer, probe);
  const login = reachable !== null && reachable.python3 && reachable.claudePath !== null ? loginStateOf(reachable) : null;
  const choices = reachable !== null && reachable.python3 ? loginChoicesOf(reachable.loginDirs) : null;
  const saved = (next: CloudSettings, reprobe: boolean): void => actions.apply(next, reprobe ? [computer.id] : []);
  return (
    <div className="cl-details">
      <NameField computer={computer} onSaved={(next) => saved(next, false)} />
      <AddressField computer={computer} onSaved={(next) => saved(next, true)} />
      {os !== "unknown" && <DetailRow label={t.cloud.osLabel} row="os" value={<span className="cloud-secondary">{t.cloud.os[os]}</span>} />}
      {reachable !== null && login !== null && (
        <DetailRow
          label={t.cloud.login}
          row="login"
          title={choices === null && login.kind !== "expired" ? login.dir?.dir : undefined}
          value={
            choices === null ? (
              <span className="cloud-secondary">
                <LoginValue state={login} probe={reachable} computer={computer.name} now={props.now} t={t} />
              </span>
            ) : (
              <LoginChoice
                choices={choices}
                current={computer.claudeConfigDir}
                computer={computer.name}
                now={props.now}
                onPick={(dir) => {
                  void api.remoteSetup.update({ id: computer.id, name: computer.name, ssh: computer.ssh, claudeConfigDir: dir }).then((next) => saved(next, true));
                }}
              />
            )
          }
        />
      )}
      {retention !== null && (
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
      {me !== null && <MeField computer={computer} probe={reachable} name={me.name} onDone={(next) => saved(next, true)} />}
      <RemoveRow label={w.removeComputer} description={w.removeComputerDesc} name={computer.name} pending={false} onRemove={props.onRemove} />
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

/** 先连一次再存：存下一个连不上的地址，整张卡就坏了 */
function AddressField(props: { computer: CloudComputer; onSaved: (next: CloudSettings) => void }) {
  const t = useT();
  const { computer } = props;
  const [draft, setDraft] = useState(computer.ssh);
  const [connecting, setConnecting] = useState(false);
  const [failed, setFailed] = useState<Extract<CloudProbe, { reachable: false }> | null>(null);
  const [confirmed, setConfirmed] = useState<HostKeyConfirmed | null>(null);
  useLayoutEffect(() => setDraft(computer.ssh), [computer.ssh]);
  const state = addressSaveOf(draft, computer.ssh, addressProblemOf(draft), connecting);
  const save = (): void => {
    if (!state.enabled) return;
    const next = { name: computer.name, ssh: draft.trim(), claudeConfigDir: computer.claudeConfigDir };
    setConnecting(true);
    setFailed(null);
    void api.remoteSetup
      .probe({ draft: next })
      .then(async (probe) => {
        if (!probe.reachable) {
          setFailed(probe);
          return;
        }
        props.onSaved(await api.remoteSetup.update({ id: computer.id, ...next }));
      })
      .finally(() => setConnecting(false));
  };
  return (
    <InlineField
      label={t.cloud.address}
      row="address"
      value={computer.ssh}
      draft={draft}
      onDraft={(next) => {
        setDraft(next);
        setFailed(null);
      }}
      canSave={state.enabled}
      busy={connecting}
      onSave={save}
      invalid={state.problem !== null}
      placeholder={t.cloud.sshPlaceholder}
      under={
        state.problem !== null ? (
          <AddressHint problem={state.problem} invalid={t.cloud.sshInvalid} />
        ) : failed !== null ? (
          <Unreachable
            reason={failed.reason}
            detail={failed.detail}
            ssh={draft.trim()}
            computer={computer.name}
            onRetry={save}
            busy={connecting}
            confirmed={confirmed}
            onConfirmed={(recheck) => {
              setConfirmed({ ssh: draft.trim(), recheck });
              save();
            }}
          />
        ) : null
      }
    />
  );
}

/** 改名字要那边的助手来写，连不上、没有 python3 时只读 */
function MeField(props: { computer: CloudComputer; probe: Reachable | null; name: string; onDone: (next: CloudSettings) => void }) {
  const t = useT();
  const { computer } = props;
  const [draft, setDraft] = useState(props.name);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useLayoutEffect(() => setDraft(props.name), [props.name]);
  const nameProblem = personNameProblem(draft);
  const editable = props.probe !== null && props.probe.python3;
  const hint =
    problem ??
    (nameProblem === "too-long"
      ? t.cloud.identityNameProblem["too-long"](PERSON_NAME_MAX)
      : nameProblem === "bad-char" || nameProblem === "invisible"
        ? t.cloud.identityNameProblem[nameProblem]
        : null);
  const canSave = editable && nameProblem === null && draft.trim() !== props.name;
  const save = (): void => {
    if (!canSave || busy) return;
    const trimmed = draft.trim();
    setBusy(true);
    setProblem(null);
    void api.remoteSetup
      .setName({ computerId: computer.id, name: trimmed })
      .then((outcome) => {
        if (outcome.ok) props.onDone(outcome.settings);
        else if (outcome.failure === "taken") setProblem(t.cloud.identityTaken(trimmed, computer.name));
        else setProblem(t.cloud.identityFailed[outcome.failure](computer.name));
      })
      .catch((cause: unknown) => setProblem(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <InlineField
      label={t.cloud.rows.meName}
      row="me"
      value={props.name}
      draft={draft}
      onDraft={(next) => {
        setDraft(next);
        setProblem(null);
      }}
      canSave={canSave}
      busy={busy}
      onSave={save}
      invalid={hint !== null && draft !== props.name}
      disabled={!editable}
      placeholder={t.cloud.identityPlaceholder}
      under={
        hint !== null && draft !== props.name ? (
          <span className="cloud-field-hint" data-bad role="alert">
            {hint}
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
            { id: item.kind, label: words.remove, icon: "trash-2", danger: true, keepOpen: true, onSelect: () => setAsked({ kind: "remove", personId: person.id }) },
          ];
        case "rename-me":
          return [{ id: item.kind, label: t.cloud.renameMe, onSelect: props.onRename }];
        case "picture-me":
          return [{ id: item.kind, label: words.changePicture, onSelect: () => setChoosing(true) }];
        case "step-down":
          return [{ id: item.kind, label: words.stepDownMe, keepOpen: true, onSelect: () => setAsked({ kind: "step-down", personId: person.id }) }];
        case "step-down-blocked":
          return [{ id: item.kind, label: words.stepDownMe, subLabel: words.lastManager, disabled: true }];
      }
    });
  /** 二段式照侧栏移除共享工作区：菜单里第二屏是后果、取消与标红的确认 */
  const confirmOf = (person: CloudMember): MenuItem[] | null => {
    if (pending === null || pending.personId !== person.id) return null;
    const stepDown = pending.kind === "step-down";
    const ask = stepDown ? words.stepDownAsk : person.hasKey ? words.removeAsk.key(person.name, props.computer.name) : words.removeAsk.noKey(person.name, props.computer.name);
    return [
      { id: "ask", label: ask, fact: true },
      { id: "cancel", label: stepDown ? words.stepDownKeep : words.removeKeep, icon: "x", keepOpen: true, onSelect: () => setAsked(null) },
      {
        id: "confirm",
        label: stepDown ? words.stepDownConfirm : words.removeConfirm,
        icon: stepDown ? undefined : "trash-2",
        danger: true,
        disabled: busy !== null,
        onSelect: () => (stepDown ? mark(person, "manager", false) : remove(person)),
      },
    ];
  };
  const meName = props.people.find((person) => person.id === props.meId)?.name ?? null;
  return (
    <div className="cloud-members" data-stale={props.staleSince !== null || undefined}>
      {props.staleSince !== null && <p className="cl-step-say">{words.stale(relativeTime(props.staleSince, t))}</p>}
      <ul className="cl-rows cl-people">
        {memberOrderOf(props.people, props.meId).map((person) => {
          const items = confirmOf(person) ?? menuOf(person);
          const caption = memberCaptionOf(person, props.meId)
            .map((part) => words[part])
            .join(words.captionSeparator);
          return (
            <li key={person.id} className="cl-row cloud-person" data-busy={busy === person.id || undefined}>
              {person.id === props.meId ? (
                <button type="button" className="cloud-person-picture" aria-label={words.changePicture} title={words.changePicture} onClick={() => setChoosing(true)}>
                  <PersonAvatar name={person.name} size={24} picture={pictureOf(pictures, props.computer.name, person.id, props.meId)} />
                </button>
              ) : (
                <PersonAvatar name={person.name} size={24} picture={pictureOf(pictures, props.computer.name, person.id, props.meId)} />
              )}
              <span className="cl-row-name cloud-person-name">{person.name}</span>
              <span className="cl-row-fact">
                {caption !== "" && <span className="cloud-person-caption cloud-secondary">{caption}</span>}
                <MemberLine line={person.line} now={props.now} />
              </span>
              <span className="cl-row-end">
                {busy === person.id && <Icon name="loader-circle" size={14} spin />}
                {items.length > 0 && busy !== person.id && (
                  <Menu
                    items={items}
                    align="end"
                    panelMinWidth={200}
                    panelMaxWidth={280}
                    onOpenChange={(open) => {
                      if (!open) setAsked((was) => (was?.personId === person.id ? null : was));
                    }}
                    trigger={({ open, toggle }) => (
                      <button
                        type="button"
                        className="quiet-control cl-more"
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
              </span>
            </li>
          );
        })}
        {props.invites.map((invite) => (
          <li key={invite.id} className="cl-row cloud-person-invite" data-invite={invite.id} data-busy={busy === invite.id || undefined}>
            <span className="cloud-invite-mark" aria-hidden="true">
              <Icon name="user" size={14} strokeWidth={1.8} />
            </span>
            <span className="cl-row-fact cloud-secondary">{words.inviting(invite.hoursLeft)}</span>
            <span className="cl-row-end">
              <button type="button" className="pv-btn line" disabled={busy !== null} onClick={() => run(invite.id, () => props.onWithdraw(invite.id).then(setProblem))}>
                {busy === invite.id && <Icon name="loader-circle" size={14} spin />}
                {words.withdraw}
              </button>
            </span>
          </li>
        ))}
      </ul>
      {choosing && meName !== null && <PictureChooser name={meName} onClose={() => setChoosing(false)} />}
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

/** 「Claude Code 登录」那一格的话；过期时那句话就是在告诉人到那边重新登录 */
function LoginValue(props: { state: LoginState; probe: Reachable; computer: string; now: number; t: Messages }) {
  const { t, state } = props;
  if (state.kind === "ok") return <span>{state.dir.expiresAt === null ? t.cloud.loginValidNoDate : t.cloud.loginValid(shortDate(state.dir.expiresAt, props.now))}</span>;
  // 看不出不报过期、不催登录，照样能发话
  if (state.kind === "unknown") return <span>{props.probe.os === "macos" ? t.cloud.loginUnknownKeychain(props.computer) : t.cloud.loginUnknown}</span>;
  return (
    <>
      <Icon name="triangle-alert" size={14} strokeWidth={1.8} />
      <span>
        {state.latest === null || state.latest.expiresAt === null
          ? t.cloud.loginExpiredNoDate(props.computer)
          : t.cloud.loginExpired(shortDate(state.latest.expiresAt, props.now), props.computer)}
      </span>
      {state.latest !== null && <span className="cloud-sub cloud-secondary">{state.latest.dir}</span>}
    </>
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
