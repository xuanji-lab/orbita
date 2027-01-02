import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CloudComputer, CloudInviteCreateResult, CloudInviteWithdrawResult, CloudProbe } from "@shared/remote-setup";
import { TEAM_NAME_MAX, type CloudTeam, type TeamFailure, type TeamMemberRow, type TeamRole } from "@shared/remote-team";
import { Icon } from "../../shell/Icon";
import { WallButton, WallGroupHead } from "../settings/WallToolbar";
import { useT } from "../../locale.ts";
import { InviteSheet } from "./InviteSheet.tsx";
import { PersonAvatar } from "./PersonAvatar.tsx";
import { pictureOf } from "./person-picture-urls.ts";
import { usePersonPictures } from "./usePersonPictures.ts";
import { routeOf } from "./route-guide.ts";
import { StepActions, StepSay } from "./StepList.tsx";
import { showInvites, showTeams, teamSource } from "./team-source.ts";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { isUnclaimedEscape } from "../../shell/escape-key.ts";
import { failureNeedsSync, hoursLeftOf, memberActionsOf, memberLinesOf, memberStripOf, missedNamesOf, rolePickerOf, saveTeamName, teamBlockOf, teamInviteAsCloud, teamRenameReady, teamWithdrawAsCloud } from "./team-view.ts";
import { configUnreadableLine } from "./config-unreadable.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

export interface InviteTarget {
  computer: CloudComputer;
  probe: Reachable;
}

export function TeamBlock(props: {
  team: CloudTeam;
  /** 这个团队的电脑那一面墙；还没有电脑、也没在加时是 null */
  wall: ReactNode;
  /** 加电脑那一串正开在这一块里 */
  adding: boolean;
  /** 邀请消息里写的那一台（这次连上的第一台）；一台都没连上是 null */
  inviteTarget: InviteTarget | null;
  /** 头像图按本机给那台起的名字存 */
  pictureHost: string | null;
  now: number;
  onAddComputer: () => void;
  onRoute: () => void;
}) {
  const t = useT();
  const w = t.team;
  const { team } = props;
  const view = teamBlockOf(team);
  const [open, setOpen] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [missed, setMissed] = useState<string[]>([]);
  const inviteButton = useRef<HTMLButtonElement>(null);
  const [renaming, setRenaming] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const refocusRename = useRef(false);
  useEffect(() => {
    if (renaming || !refocusRename.current) return;
    refocusRename.current = false;
    renameButton.current?.focus();
  }, [renaming]);
  const refocus = useRef(false);
  useEffect(() => {
    if (inviting || !refocus.current) return;
    refocus.current = false;
    inviteButton.current?.focus();
  }, [inviting]);
  const pictures = usePersonPictures();
  const pictureFor = (personId: string): string | undefined => (props.pictureHost === null ? undefined : pictureOf(pictures, props.pictureHost, personId, team.me));
  const strip = memberStripOf(team);
  const target = props.inviteTarget;
  const managerNames = team.members
    .filter((member) => member.role === "manager")
    .map((member) => member.name)
    .join(t.cloud.members.nameSeparator);
  const inviteSource = {
    create: (): Promise<CloudInviteCreateResult> =>
      teamSource.inviteCreate({ teamId: team.id }).then((result) => {
        if (result.ok) {
          setMissed(missedNamesOf(team, result.missed));
          showInvites(team.id, result.invites);
        }
        return teamInviteAsCloud(result);
      }),
    withdraw: (inviteId: string): Promise<CloudInviteWithdrawResult> =>
      teamSource.inviteWithdraw({ teamId: team.id, inviteId }).then((result) => {
        if (result.ok) showInvites(team.id, result.invites);
        return teamWithdrawAsCloud(result);
      }),
  };
  return (
    <section className="pv-wall-group cl-team" data-team={team.id} aria-label={team.name}>
      {renaming ? (
        <TeamRename
          team={team}
          onDone={() => {
            refocusRename.current = true;
            setRenaming(false);
          }}
        />
      ) : (
        <WallGroupHead
          title={team.name}
          end={
            (view.rename || view.invite || view.addComputer) && (
              <>
                {view.rename && <WallButton icon="pencil-line" label={w.rename} buttonRef={renameButton} data={{ "data-rename": true }} onClick={() => setRenaming(true)} />}
                {view.invite && (
                  <WallButton
                    icon="user"
                    label={w.invite}
                    pressed={inviting}
                    buttonRef={inviteButton}
                    data={{ "data-invite": true }}
                    onClick={() => {
                      if (inviting) {
                        setInviting(false);
                        return;
                      }
                      setMissed([]);
                      setInviting(true);
                    }}
                  />
                )}
                {view.addComputer && (
                  <WallButton
                    icon="server"
                    label={w.addComputer}
                    pressed={props.adding}
                    data={{ "data-add-computer": true, "data-focus-key": `add:${team.id}` }}
                    onClick={() => {
                      if (!props.adding) props.onAddComputer();
                    }}
                  />
                )}
              </>
            )
          }
        />
      )}
      {team.members.length > 0 && (
        <div className="cl-team-members" data-row="members">
          <button type="button" className="cl-team-strip" aria-expanded={open} aria-label={w.members(team.members.length)} onClick={() => setOpen((was) => !was)}>
            {strip.shown.map((member) => (
              <span key={member.id} className="cl-team-person-chip">
                <PersonAvatar name={member.name} size={20} picture={pictureFor(member.id)} />
                <span className="cl-team-chip-name">{member.name}</span>
              </span>
            ))}
            {strip.more > 0 && <span className="cloud-secondary">{w.more(strip.more)}</span>}
            <Icon name={open ? "chevron-up" : "chevron-down"} size={14} strokeWidth={1.8} />
          </button>
        </div>
      )}
      {open && <MemberList team={team} pictureFor={pictureFor} now={props.now} showInvites={view.invite} />}
      {inviting &&
        (target === null ? (
          <div className="cl-team-invite-none">
            <StepSay>{w.inviteNone}</StepSay>
            <StepActions>
              <button
                type="button"
                className="pv-btn line"
                onClick={() => {
                  refocus.current = true;
                  setInviting(false);
                }}
              >
                {t.cloud.invite.close}
              </button>
            </StepActions>
          </div>
        ) : (
          <InviteSheet
            computer={target.computer}
            probe={target.probe}
            route={routeOf(target.computer, target.probe)}
            viewer={view.addComputer ? "manager" : "member"}
            managerNames={managerNames}
            source={inviteSource}
            team={{ name: team.name, missed }}
            onRoute={props.onRoute}
            onInvites={() => undefined}
            onClose={() => {
              refocus.current = true;
              setInviting(false);
            }}
          />
        ))}
      {view.pending.map((line) => (
        <p key={line.personId} className="cl-team-say" role="status" data-pending={line.personId}>
          {w.pending(line.name, line.computers.join(w.listSeparator))}
        </p>
      ))}
      {view.halfChanged.map((line) => (
        <p key={line.computerId} className="cl-team-say" role="status" data-half-changed={line.computerId}>
          {w.halfChanged(line.computer, line.files.join(w.listSeparator))}
        </p>
      ))}
      {view.noComputer && !props.adding && <p className="cl-team-say">{w.noComputer}</p>}
      {props.wall}
    </section>
  );
}

/** 组头那一行换成输入框：回车存、Esc 取消；没存成就在旁边说一句，名字还是原来的 */
function TeamRename(props: { team: CloudTeam; onDone: () => void }) {
  const w = useT().team;
  const { team } = props;
  const [draft, setDraft] = useState(team.name);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.select();
  }, []);
  const ready = teamRenameReady(draft, team.name) && !busy;
  const save = (): void => {
    if (!ready) return;
    setBusy(true);
    setProblem(null);
    void saveTeamName(teamSource, team.id, draft, team.name)
      .then((outcome) => {
        if (outcome === null) return;
        if (outcome.ok) {
          showTeams(outcome.teams);
          props.onDone();
          return;
        }
        setProblem(w.renameFailed(team.name, outcome.offline));
      })
      .finally(() => setBusy(false));
  };
  return (
    <div className="cl-team-rename" data-row="rename">
      <div className="wall-heading-row">
        <input
          ref={inputRef}
          className="pv-input cl-team-rename-input"
          value={draft}
          maxLength={TEAM_NAME_MAX}
          aria-label={w.renameLabel}
          aria-invalid={problem !== null || undefined}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (isFieldSubmitKey(event, "enter")) save();
            else if (isUnclaimedEscape(event.nativeEvent)) {
              event.preventDefault();
              props.onDone();
            }
          }}
        />
        <span className="wall-heading-end">
          <WallButton icon="x" label={w.cancel} disabled={busy} onClick={props.onDone} />
          <WallButton icon={busy ? "loader-circle" : "check"} label={busy ? w.renameSaving : w.renameSave} disabled={!ready} data={{ "data-role": "save" }} onClick={save} />
        </span>
      </div>
      {problem !== null && (
        <span className="cloud-field-hint" data-bad role="alert">
          {problem}
        </span>
      )}
    </div>
  );
}

type Asking = { personId: string; kind: "role" | "remove" };

function MemberList(props: { team: CloudTeam; pictureFor: (personId: string) => string | undefined; now: number; showInvites: boolean }) {
  const t = useT();
  const w = t.team;
  const { team } = props;
  const [asking, setAsking] = useState<Asking | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [noKey, setNoKey] = useState<{ personId: string; text: string } | null>(null);
  const done = (personId: string, work: Promise<{ ok: true } | { ok: false; failure: TeamFailure }>): void => {
    setBusy(personId);
    setProblem(null);
    setNoKey(null);
    void work
      .then((result) => {
        if (result.ok) {
          setAsking(null);
          return;
        }
        setProblem(result.failure === "config-damaged" ? configUnreadableLine(t) : w.failed[result.failure]);
        if (failureNeedsSync(result.failure)) void teamSource.sync({ teamId: team.id });
      })
      .catch((cause: unknown) => setProblem(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(null));
  };
  const invites = props.showInvites ? team.invites : [];
  return (
    <div className="cl-team-list">
      <ul className="cl-rows cl-people">
        {memberLinesOf(team).map((row) => (
          <MemberLine
            key={row.member.id}
            row={row}
            picture={props.pictureFor(row.member.id)}
            asking={asking?.personId === row.member.id ? asking.kind : null}
            busy={busy === row.member.id}
            onAsk={(kind) => {
              setProblem(null);
              setAsking((was) => (was?.personId === row.member.id && was.kind === kind ? null : { personId: row.member.id, kind }));
            }}
            onRole={(role) => done(row.member.id, teamSource.setRole({ teamId: team.id, personId: row.member.id, role }))}
            onRemove={() =>
              done(
                row.member.id,
                teamSource.removeMember({ teamId: team.id, personId: row.member.id }).then((result) => {
                  if (result.ok && result.noKey.length > 0) {
                    const names = team.computers.filter((computer) => result.noKey.includes(computer.id)).map((computer) => computer.name);
                    setNoKey({ personId: row.member.id, text: w.removedNoKey(row.member.name, names.join(w.listSeparator)) });
                  }
                  return result;
                }),
              )
            }
            onCancel={() => setAsking(null)}
          />
        ))}
        {invites.map((invite) => (
          <li key={invite.id} className="cl-row cloud-person-invite" data-invite={invite.id}>
            <span className="cloud-invite-mark cl-team-invite-mark" aria-hidden="true">
              <Icon name="user" size={12} strokeWidth={1.8} />
            </span>
            <span className="cl-row-fact cloud-secondary">{t.cloud.members.inviting(hoursLeftOf(invite.expiresAt, props.now))}</span>
            <span className="cl-row-end">
              <button
                type="button"
                className="pv-btn line"
                disabled={busy !== null}
                onClick={() =>
                  done(
                    invite.id,
                    teamSource.inviteWithdraw({ teamId: team.id, inviteId: invite.id }).then((result) => {
                      if (result.ok) showInvites(team.id, result.invites);
                      return result;
                    }),
                  )
                }
              >
                {busy === invite.id && <Icon name="loader-circle" size={14} spin />}
                {t.cloud.members.withdraw}
              </button>
            </span>
          </li>
        ))}
      </ul>
      {noKey !== null && (
        <p className="cl-team-say" role="status" data-removed-nokey={noKey.personId}>
          {noKey.text}
        </p>
      )}
      {problem !== null && (
        <span className="cloud-field-hint" data-bad role="alert">
          {problem}
        </span>
      )}
    </div>
  );
}

function MemberLine(props: {
  row: TeamMemberRow;
  picture: string | undefined;
  asking: "role" | "remove" | null;
  busy: boolean;
  onAsk: (kind: "role" | "remove") => void;
  onRole: (role: TeamRole) => void;
  onRemove: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const w = t.team;
  const { row } = props;
  const actions = memberActionsOf(row);
  return (
    <li className="cl-row cloud-person cl-team-person" data-person={row.member.id} data-busy={props.busy || undefined}>
      <PersonAvatar name={row.member.name} size={24} picture={props.picture} />
      <span className="cl-row-name cloud-person-name">{row.member.name}</span>
      <span className="cl-row-fact cloud-secondary">{w.role[row.member.role]}</span>
      {actions.length > 0 && (
        <span className="cl-row-end">
          {actions.includes("role") && (
            <button type="button" className="pv-btn line" data-action="role" aria-expanded={props.asking === "role"} disabled={props.busy} onClick={() => props.onAsk("role")}>
              {w.changeRole}
            </button>
          )}
          {actions.includes("remove") && (
            <button type="button" className="pv-btn line" data-action="remove" aria-expanded={props.asking === "remove"} disabled={props.busy} onClick={() => props.onAsk("remove")}>
              {w.remove}
            </button>
          )}
        </span>
      )}
      {props.asking === "role" && <RolePicker row={row} busy={props.busy} onConfirm={props.onRole} />}
      {props.asking === "remove" && (
        <div className="cl-row-under" role="alert">
          <StepSay>{w.removeAsk(row.member.name)}</StepSay>
          <StepActions>
            <button type="button" className="pv-btn line" disabled={props.busy} onClick={props.onCancel}>
              {w.cancel}
            </button>
            <button type="button" className="pv-btn danger-solid" data-confirm disabled={props.busy} onClick={props.onRemove}>
              {props.busy && <Icon name="loader-circle" size={14} spin />}
              {w.removeConfirm}
            </button>
          </StepActions>
        </div>
      )}
    </li>
  );
}

function RolePicker(props: { row: TeamMemberRow; busy: boolean; onConfirm: (role: TeamRole) => void }) {
  const w = useT().team;
  const [picked, setPicked] = useState<TeamRole | null>(null);
  const view = rolePickerOf(props.row, picked);
  return (
    <div className="cl-row-under">
      <StepSay>{w.roleAsk(props.row.member.name)}</StepSay>
      <div className="cl-name-pick" role="radiogroup" aria-label={w.roleAsk(props.row.member.name)}>
        {view.choices.map((role) => (
          <button key={role} type="button" className="pv-btn line cl-name-pick-name" role="radio" aria-checked={picked === role} aria-pressed={picked === role} onClick={() => setPicked(role)}>
            {w.role[role]}
          </button>
        ))}
        <button
          type="button"
          className="pv-btn line cl-name-pick-confirm"
          data-confirm
          disabled={!view.confirm || props.busy}
          onClick={() => {
            if (picked !== null) props.onConfirm(picked);
          }}
        >
          {props.busy && <Icon name="loader-circle" size={14} spin />}
          {w.roleConfirm}
        </button>
      </div>
    </div>
  );
}
