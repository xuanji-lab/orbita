/**
 * 电脑卡的「智能体」页：每个装着的命令行智能体一行（谁登录的 · 什么时候 · 版本，「登录」「更新」），
 * 没更新成、装了两份时各在下面多一行，最下面是还能装的。行都是「从团队里去掉」那一种。
 */
import { Fragment, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { CloudComputer, CloudProbe } from "@shared/remote-setup";
import type { LinkedAgentId } from "@shared/remote-agent";
import type { AgentUpdateRefusal, AgentUpdateState, AgentVersion } from "@shared/remote-cli-agents";
import { cliAgentsOf } from "../../../../shared/remote-cli-agents.ts";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import { VendorLogo } from "../settings/VendorLogo";
import { RunInTerminalContext } from "../terminal/terminal-input.ts";
import { AgentPicker, installFailedText, prepareRunnerOn, progressText, useInstallEnded } from "./AgentPicker.tsx";
import { AGENT_LOGOS, installRunning } from "./agent-choices.ts";
import { agentUpdateLabels } from "./agent-update-words.ts";
import { agentsIpc } from "./agents-ipc.ts";
import { agentCommandOf, agentLineOf, agentsTabOf, copiesLineOf, loginConfirmBody, orbitaLineOf, orbitaStateOf, type AgentRow, type AgentsTabRow, type LoginConfirm, type OrbitaRow } from "./agents-tab.ts";
import type { AskPageState } from "./ask-orbita.ts";
import { ErrorActions } from "./ErrorActions.tsx";
import { TerminalButton } from "./JoinCloudComputer.tsx";
import { agentInstallRemote, agentSignInRemote } from "./linked-agent.ts";
import { useRunnerInstall, useRunnerSupply } from "./runner-install-store.ts";
import { runningTurnsStore } from "./running-turns.ts";
import { shellKindOf, sshSessionCommand } from "./terminal-command.ts";

type Reachable = Extract<CloudProbe, { reachable: true }>;

/** 只认得几种的换登录命令；不认得的不打那一行，不猜 */
function switchHintOf(hints: Partial<Record<LinkedAgentId, string>>, agent: LinkedAgentId): string | undefined {
  return hints[agent];
}

const FINISHED: ReadonlySet<AgentUpdateState["state"]> = new Set(["updated", "current", "failed"]);

function UpdateButton(props: { label: string; enabled: boolean; onClick: () => void }) {
  const t = useT();
  return (
    <button type="button" className="pv-btn line cl-agent-update" data-role="update" disabled={!props.enabled} onClick={props.onClick}>
      {agentUpdateLabels(t).map((label) => (
        <span key={label} data-shown={label === props.label || undefined} aria-hidden={label === props.label ? undefined : true}>
          {label}
        </span>
      ))}
    </button>
  );
}

function AgentLine(props: { row: AgentRow; now: number; onLogin: () => void; onUpdate: () => void }) {
  const t = useT();
  const { row } = props;
  const name = t.cloud.cards.agentPick.name[row.id];
  const logo = AGENT_LOGOS[row.id];
  return (
    <div className="cl-row" data-row="agent" data-agent={row.id}>
      <span className="cl-row-text">
        <span className="cl-row-name cl-agent-name">
          {logo !== null ? <VendorLogo kindId={logo} label={name} size={14} /> : <span className="cl-agent-mark" aria-hidden="true" />}
          {name}
        </span>
        <span className="cl-row-desc cloud-secondary">{agentLineOf(row, t, props.now)}</span>
      </span>
      <span className="cl-row-end">
        <button type="button" className="pv-btn line" data-role="login" onClick={props.onLogin}>
          {t.cloud.agentsTab.login}
        </button>
        <UpdateButton label={row.update.button.label} enabled={row.update.button.enabled} onClick={props.onUpdate} />
      </span>
    </div>
  );
}

/** Orbita 的执行器那一行：和命令行智能体一样的名字与第二行；不用登录（用各人自己的服务），所以没有键。正在放时第二行就是进度，没放成时是那句错和「重试」「问璇玑」 */
function OrbitaLine(props: { row: OrbitaRow; computer: string; ssh: string; now: number; snapshot: () => AskPageState; onReady: () => void }) {
  const t = useT();
  const name = t.cloud.cards.agentPick.name.orbita;
  const install = useRunnerInstall(props.computer, api.remote.onRunnerInstall);
  const supply = useRunnerSupply(api.remote.runnerSupply);
  const { row } = props;
  const failed = row.state === "failed" && install !== null && install.phase === "failed" ? install : null;
  const line =
    row.state === "installing" && install !== null
      ? progressText(install, props.computer, t)
      : failed !== null
        ? installFailedText(failed, props.computer, supply, t)
        : orbitaLineOf(row, t, props.now);
  return (
    <div className="cl-row" data-row="agent" data-agent="orbita" data-state={row.state}>
      <span className="cl-row-text">
        <span className="cl-row-name cl-agent-name">
          <span className="cl-agent-mark" aria-hidden="true" />
          {name}
        </span>
        <span className="cl-row-desc cloud-secondary" role={row.state === "installing" ? "status" : undefined}>
          {line}
        </span>
      </span>
      {failed !== null && (
        <span className="cl-row-end">
          <ErrorActions
            retry={{ label: t.remoteChat.retry, busy: false, onRetry: () => prepareRunnerOn(props.ssh, props.computer, props.onReady) }}
            snapshot={props.snapshot}
          />
        </span>
      )}
    </div>
  );
}

function FailedLine(props: { id: LinkedAgentId; sentence: string; detail: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="cl-row" data-row="agent-failed" data-agent={props.id}>
      <span className="cl-row-text">
        <span className="cl-row-name">{props.sentence}</span>
      </span>
      {props.detail !== "" && (
        <span className="cl-row-end">
          <button type="button" className="pv-btn line" data-role="raw" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {t.cloud.showDetail}
          </button>
        </span>
      )}
      {open && (
        <div className="cl-row-under">
          <pre className="cloud-detail cloud-mono">{props.detail}</pre>
        </div>
      )}
    </div>
  );
}

function SignInConfirm(props: { agent: LinkedAgentId; confirm: LoginConfirm; onCancel: () => void; onGo: () => void }) {
  const t = useT();
  const c = t.cloud.agentsTab.confirm;
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus({ preventScroll: true });
  }, []);
  return createPortal(
    <div className="pv-modal-root" data-agent-confirm>
      <div
        className="pv-modal-backdrop"
        onClick={(event) => {
          if (event.target === event.currentTarget) props.onCancel();
        }}
      >
        <div
          className="pv-modal"
          role="alertdialog"
          aria-modal="true"
          aria-label={c.title}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            props.onCancel();
          }}
        >
          <div className="pv-modal-head">
            <strong>{c.title}</strong>
          </div>
          <div className="pv-modal-body">
            <p>{loginConfirmBody(props.agent, props.confirm, t)}</p>
          </div>
          <div className="pv-modal-foot">
            <span className="pv-spacer" />
            <button type="button" ref={cancelRef} className="pv-btn line" data-role="cancel" onClick={props.onCancel}>
              {c.cancel}
            </button>
            <button type="button" className="pv-btn line" data-role="go" onClick={props.onGo}>
              {c.go}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function AgentsPanel(props: {
  computer: CloudComputer;
  probe: Reachable | null;
  checking: boolean;
  now: number;
  /** 卡上方的状态块已经摆着整个「装哪种智能体」 */
  pickerAbove: boolean;
  /** 今天详情里的「Claude Code 登录目录」那一行，原样；没有就是 null */
  loginDirRow: ReactNode;
  snapshot: () => AskPageState;
  /** 页面上露过一次的、跑完了的更新：卡收起时告诉主进程看过了 */
  onFinishedShown: (agent: LinkedAgentId) => void;
  onRecheck: () => void;
}) {
  const t = useT();
  const w = t.cloud.agentsTab;
  const { computer, probe } = props;
  const runIn = useContext(RunInTerminalContext);
  const install = useRunnerInstall(computer.name, api.remote.onRunnerInstall);
  const running = useSyncExternalStore(runningTurnsStore.subscribe, runningTurnsStore.get);
  const [versions, setVersions] = useState<readonly AgentVersion[]>([]);
  const [updates, setUpdates] = useState<ReadonlyMap<LinkedAgentId, AgentUpdateState>>(new Map());
  const [refusals, setRefusals] = useState<ReadonlyMap<LinkedAgentId, AgentUpdateRefusal>>(new Map());
  const [asking, setAsking] = useState<{ row: AgentRow; confirm: LoginConfirm } | null>(null);
  const recheck = useRef(props.onRecheck);
  recheck.current = props.onRecheck;
  const arm = useInstallEnded(() => recheck.current());
  const computerId = computer.id;

  useEffect(() => {
    let live = true;
    const ask = (): void => {
      void agentsIpc
        .versions({ computerId })
        .then((found) => {
          if (live) setVersions(found.versions);
        })
        .catch(() => undefined);
    };
    ask();
    const offVersions = agentsIpc.onVersions((found) => {
      if (found.computerId === computerId) setVersions(found.versions);
    });
    void agentsIpc
      .updateStates()
      .then((entries) => {
        if (!live) return;
        setUpdates(new Map(entries.filter((entry) => entry.computerId === computerId).map((entry) => [entry.agent, entry.state])));
      })
      .catch(() => undefined);
    const offUpdate = agentsIpc.onUpdate((entry) => {
      if (entry.computerId !== computerId) return;
      setUpdates((current) => new Map(current).set(entry.agent, entry.state));
      setRefusals((current) => {
        if (!current.has(entry.agent)) return current;
        const next = new Map(current);
        next.delete(entry.agent);
        return next;
      });
      if (entry.state.state === "updated") ask();
    });
    return () => {
      live = false;
      offVersions();
      offUpdate();
    };
  }, [computerId]);

  const { onFinishedShown } = props;
  useEffect(() => {
    for (const [agent, state] of updates) if (FINISHED.has(state.state)) onFinishedShown(agent);
  }, [updates, onFinishedShown]);

  if (probe === null) {
    return (
      <div className="cl-details" data-agents>
        <div className="cl-row" data-row="agents-offline">
          <span className="cl-row-text">
            <span className="cl-row-name">{props.checking ? t.cloud.cards.checking : w.offline}</span>
          </span>
        </div>
      </div>
    );
  }

  const rows = agentsTabOf(
    {
      probe,
      versions,
      updates,
      refusals,
      busy: (running.get(computer.name) ?? 0) > 0,
      orbita: orbitaStateOf(probe, installRunning(install) ? "installing" : install?.phase === "ready" ? "ready" : install?.phase === "failed" ? "failed" : null),
      pickerAbove: props.pickerAbove,
      loginDirs: props.loginDirRow !== null,
    },
    t,
  );
  const terminal = (remote: string): void => {
    if (runIn === null) return;
    runIn((shell) => sshSessionCommand(computer.ssh, shellKindOf(shell, api.platform), remote) ?? "");
    arm();
  };
  const signIn = (row: AgentRow): void => {
    if (runIn === null) return;
    void agentsIpc.signInStart({ computerId, agent: row.id }).catch(() => undefined);
    const dir = row.id === "claude-code" ? (probe.loginDir?.dir ?? probe.loginDirs[0]?.dir ?? null) : null;
    const hint = row.signIn.kind === "signed-out" || row.signIn.kind === "hidden" ? null : (switchHintOf(w.switchHint, row.id) ?? null);
    terminal(agentSignInRemote(row.id, row.path ?? agentCommandOf(row.id), dir, probe.home, hint));
  };
  const manualUpdate = (agent: LinkedAgentId): void => terminal(agentInstallRemote(agent, computer.claudeConfigDir, probe.home));
  const refuse = (agent: LinkedAgentId, reason: AgentUpdateRefusal | null): void =>
    setRefusals((current) => {
      const next = new Map(current);
      if (reason === null) next.delete(agent);
      else next.set(agent, reason);
      return next;
    });
  const update = (row: AgentRow): void => {
    if (row.update.button.action === "terminal") {
      manualUpdate(row.id);
      return;
    }
    refuse(row.id, null);
    void agentsIpc
      .update({ computerId, agent: row.id })
      .then((result) => {
        if (result.ok) {
          setUpdates((current) => new Map(current).set(row.id, result.state));
          return;
        }
        refuse(row.id, result.reason);
        if (result.reason === "manual") manualUpdate(row.id);
      })
      .catch(() => refuse(row.id, "unreachable"));
  };
  const askSnapshot = (agent: LinkedAgentId) => (): AskPageState => {
    const state = props.snapshot();
    if (state.page !== "list") return state;
    const view = cliAgentsOf(probe).find((each) => each.id === agent);
    const copies = view === undefined ? [] : view.copies;
    return {
      ...state,
      computers: state.computers.map((entry) =>
        entry.computer.id !== computerId || entry.facts === undefined ? entry : { ...entry, facts: { ...entry.facts, copies: { agent: t.cloud.cards.agentPick.name[agent], copies } } },
      ),
    };
  };

  const render = (row: AgentsTabRow): ReactNode => {
    if (row.kind === "agent")
      return (
        <AgentLine
          key={`agent:${row.id}`}
          row={row}
          now={props.now}
          onLogin={() => (row.confirm === null ? signIn(row) : setAsking({ row, confirm: row.confirm }))}
          onUpdate={() => update(row)}
        />
      );
    if (row.kind === "orbita")
      return <OrbitaLine key="orbita" row={row} computer={computer.name} ssh={computer.ssh} now={props.now} snapshot={props.snapshot} onReady={props.onRecheck} />;
    if (row.kind === "failed") return <FailedLine key={`failed:${row.id}`} id={row.id} sentence={row.sentence} detail={row.detail} />;
    if (row.kind === "copies") {
      const copies = copiesLineOf(row, t);
      return (
        <div key={`copies:${row.id}`} className="cl-row" data-row="agent-copies" data-agent={row.id}>
          <span className="cl-row-text">
            <span className="cl-row-name">{copies.title}</span>
            {copies.lines.map((line, index) => (
              <span key={index} className="cl-row-desc cloud-secondary">
                {line.dirs.map((dir, at) => (
                  <Fragment key={at}>
                    {dir}
                    <wbr />
                  </Fragment>
                ))}
                <span className="cl-agent-path-end">{line.last}</span>
              </span>
            ))}
          </span>
          <span className="cl-row-end">
            <ErrorActions retry={null} snapshot={askSnapshot(row.id)} />
          </span>
        </div>
      );
    }
    if (row.kind === "login-dir") return <Fragment key="login-dir">{props.loginDirRow}</Fragment>;
    if (row.kind === "install")
      return (
        <div key="install" className="cl-row" data-row="agents-install">
          <div className="cl-row-under">
            <AgentPicker
              ssh={computer.ssh}
              computer={computer.name}
              computerId={computer.id}
              probe={probe}
              configDir={computer.claudeConfigDir}
              only={row.choices}
              orbitaRow
              {...(row.again ? { question: w.again } : {})}
              onRecheck={props.onRecheck}
            />
          </div>
        </div>
      );
    if (row.kind === "install-other")
      return (
        <div key="install-other" className="cl-row" data-row="agents-install-other">
          <span className="cl-row-text">
            <span className="cl-row-name">{w.otherRow}</span>
          </span>
          <span className="cl-row-end">
            <TerminalButton label={w.openTerminal} build={(shell) => sshSessionCommand(computer.ssh, shell, null)} />
          </span>
        </div>
      );
    return (
      <div key="none" className="cl-row" data-row="agents-none">
        <span className="cl-row-text">
          <span className="cl-row-name">{w.none}</span>
        </span>
      </div>
    );
  };

  return (
    <div className="cl-details" data-agents>
      {rows.map(render)}
      {asking !== null && (
        <SignInConfirm
          agent={asking.row.id}
          confirm={asking.confirm}
          onCancel={() => setAsking(null)}
          onGo={() => {
            const { row } = asking;
            setAsking(null);
            signIn(row);
          }}
        />
      )}
    </div>
  );
}
