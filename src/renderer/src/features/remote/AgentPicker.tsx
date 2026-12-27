/**
 * 「在这台电脑上装哪种智能体」：六个选择，一个「装」。Orbita 不开终端，走发第一句话时放执行器的同一条路；
 * 四家在 Orbita 的终端里以团队账号连上去跑各自的安装脚本，「其他」只连上去。
 */
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { CloudProbe } from "@shared/remote-setup";
import { installPercent, type RunnerInstallState, type RunnerSupply } from "@shared/remote-agent";
import { isLinkedAgentId } from "@shared/remote-cli-agents";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { useSettingTip } from "../settings/InfoTip";
import { RunInTerminalContext } from "../terminal/terminal-input.ts";
import { shellKindOf, sshSessionCommand, type ShellKind } from "./terminal-command.ts";
import { agentInstallEnded } from "./linked-agent.ts";
import { VendorLogo } from "../settings/VendorLogo";
import { AGENT_LOGOS, agentPickerOf, agentTerminalRemote, installRunning, pickAgentAfter, type AgentBlock, type AgentChoiceId, type AgentChoiceView } from "./agent-choices.ts";
import { applyRunnerInstall, devBuildFailure, RUNNER_BUILD_COMMAND, useRunnerInstall, useRunnerSupply } from "./runner-install-store.ts";
import { Disclosure } from "./SetupGuide.tsx";
import { CopyButton } from "./RouteGuide.tsx";
import { StepActions, StepSay } from "./StepList.tsx";

type Reachable = Extract<CloudProbe, { reachable: true }>;

/** 终端输出只留尾巴：认的是最后那一行标记 */
const INSTALL_TAIL = 16 * 1024;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 开在上方：下方是第二行选择，人正要在那里挑 */
function OrbitaTip() {
  const t = useT();
  const p = t.cloud.cards.agentPick;
  const { anchor, layer } = useSettingTip<HTMLSpanElement>(p.orbitaTip, "above");
  return (
    <>
      <span className="cl-agent-tip" role="img" aria-label={p.orbitaTipLabel} {...anchor}>
        <Icon name="info" size={12} />
      </span>
      {layer}
    </>
  );
}

function ChoiceButton(props: { choice: AgentChoiceView; onPick: (choice: AgentChoiceView) => void }) {
  const t = useT();
  const w = t.cloud.cards;
  const { choice } = props;
  const name = w.agentPick.name[choice.id];
  const logo = AGENT_LOGOS[choice.id];
  const label = choice.mark === null ? name : `${name}${w.separator}${w.agentPick.mark[choice.mark]}`;
  return (
    <button
      type="button"
      className="pv-btn line cl-name-pick-name"
      data-agent={choice.id}
      title={label}
      aria-pressed={choice.picked}
      aria-disabled={choice.blocked !== null || undefined}
      onClick={() => props.onPick(choice)}
    >
      {logo !== null && <VendorLogo kindId={logo} label={name} size={14} />}
      <span className="cl-name-pick-text">{label}</span>
      {choice.id === "orbita" && <OrbitaTip />}
    </button>
  );
}

export function installFailedText(state: Extract<RunnerInstallState, { phase: "failed" }>, computer: string, supply: RunnerSupply | null, t: ReturnType<typeof useT>): string {
  return devBuildFailure(state.failure, supply) ? t.remoteAgent.installFailedDev[state.failure](RUNNER_BUILD_COMMAND) : t.remoteAgent.installFailed[state.failure](computer);
}

/** 把这个应用的执行器放到那台上（同发第一句话时那一条路）；放好了 onReady，没放成记成 failed */
export function prepareRunnerOn(ssh: string, computer: string, onReady: () => void): void {
  void api.remote.prepareRunner({ ssh, name: computer }).then(
    (result) => {
      if (result.ok) onReady();
      else applyRunnerInstall({ host: computer, state: { phase: "failed", failure: result.failure, detail: result.detail } });
    },
    (cause: unknown) => applyRunnerInstall({ host: computer, state: { phase: "failed", failure: "upload", detail: errorText(cause) } }),
  );
}

function InstallFailed(props: { state: Extract<RunnerInstallState, { phase: "failed" }>; computer: string; onRetry: () => void }) {
  const t = useT();
  const supply = useRunnerSupply(api.remote.runnerSupply);
  const [open, setOpen] = useState(false);
  const { state } = props;
  const text = installFailedText(state, props.computer, supply, t);
  return (
    <>
      <StepSay bad>{text}</StepSay>
      <StepActions>
        {state.detail !== "" && (
          <Disclosure className="cloud-detail-toggle" open={open} onToggle={() => setOpen((v) => !v)}>
            {open ? t.cloud.hideDetail : t.cloud.showDetail}
          </Disclosure>
        )}
        <button type="button" className="pv-btn line" data-retry onClick={props.onRetry}>
          {t.remoteChat.retry}
        </button>
      </StepActions>
      {open && <pre className="cloud-detail cloud-mono">{state.detail}</pre>}
    </>
  );
}

function blockedText(block: AgentBlock, computer: string, t: ReturnType<typeof useT>): string {
  if (block === "no-python3") return t.cloud.rows.linkBroken["no-python3"];
  if (block === "unsupported-platform") return t.remoteAgent.installFailed["unsupported-platform"](computer);
  return t.remoteAgent.noRunner(computer);
}

export function progressText(state: RunnerInstallState, computer: string, t: ReturnType<typeof useT>): string {
  if (state.phase === "uploading") return t.remoteAgent.installing.uploading(computer, installPercent(state) ?? 0);
  if (state.phase === "verifying") return t.remoteAgent.installing.verifying(computer);
  if (state.phase === "local") return t.remoteAgent.installing.local;
  return t.remoteAgent.installing.preparing(computer);
}

/** 开了跑安装那一行的终端之后 arm 一下：终端里打出结束标记时调 onEnded（再查一次那台电脑） */
export function useInstallEnded(onEnded: () => void): () => void {
  const [armed, setArmed] = useState(0);
  const ended = useRef(onEnded);
  ended.current = onEnded;
  useEffect(() => {
    if (armed === 0) return;
    let output = "";
    let done = false;
    return api.terminal.onEvent((event) => {
      if (done || event.type !== "output") return;
      output = (output + event.event.data).slice(-INSTALL_TAIL);
      if (!agentInstallEnded(output)) return;
      done = true;
      ended.current();
    });
  }, [armed]);
  return useCallback(() => setArmed((n) => n + 1), []);
}

const PICK_ROW = 3;

/**
 * computer = 互联电脑的名字：执行器的进度按它推，句子里也说它；asked = 问题已经由外面当标题画了；
 * computerId = 已经加好的那台：开终端装、登录时告诉那边是谁在登录（还没加完的那台不说）；
 * only = 只列这几种（其余照 AGENT_CHOICES 的顺序），question = 换一句问法
 */
export function AgentPicker(props: {
  ssh: string;
  computer: string;
  computerId?: string;
  probe: Reachable;
  configDir: string | null;
  asked?: boolean;
  only?: readonly AgentChoiceId[];
  question?: string;
  onRecheck: () => void;
}) {
  const t = useT();
  const w = t.cloud.cards;
  const p = w.agentPick;
  const install = useRunnerInstall(props.computer, api.remote.onRunnerInstall);
  const supply = useRunnerSupply(api.remote.runnerSupply);
  const [picked, setPicked] = useState<AgentChoiceId | null>(() => (installRunning(install) || install?.phase === "failed" ? "orbita" : null));
  const view = agentPickerOf({ probe: props.probe, supply, picked, install });
  const runIn = useContext(RunInTerminalContext);
  const recheck = useRef(props.onRecheck);
  recheck.current = props.onRecheck;
  const arm = useInstallEnded(() => recheck.current());
  const question = props.question ?? p.question;
  const { only } = props;
  const shown = only === undefined ? view.choices : view.choices.filter((choice) => only.includes(choice.id));
  const rows: AgentChoiceView[][] = [];
  for (let at = 0; at < shown.length; at += PICK_ROW) rows.push(shown.slice(at, at + PICK_ROW));
  const { ssh, computer } = props;
  const prepare = (): void => prepareRunnerOn(ssh, computer, () => recheck.current());
  const orbitaShown = shown.some((choice) => choice.id === "orbita");
  const chosen = shown.find((choice) => choice.picked)?.id ?? null;
  const remote = chosen === null ? undefined : agentTerminalRemote(chosen, props.configDir, props.probe.home);
  const build = (shell: ShellKind): string | null => (remote === undefined ? null : sshSessionCommand(ssh, shell, remote));
  const copy = runIn === null && remote !== undefined ? build(shellKindOf("", api.platform)) : null;
  const run = (): void => {
    if (chosen === "orbita") {
      prepare();
      return;
    }
    if (remote === undefined || runIn === null) return;
    if (remote !== null && chosen !== null && isLinkedAgentId(chosen) && props.computerId !== undefined) {
      void api.remoteAgents.signInStart({ computerId: props.computerId, agent: chosen }).catch(() => undefined);
    }
    runIn((shell) => build(shellKindOf(shell, api.platform)) ?? "");
    if (remote !== null) arm();
  };
  return (
    <div className="cl-agent-pick" data-agent-pick>
      {props.asked !== true && <StepSay>{question}</StepSay>}
      <div className="cl-name-pick" role="group" aria-label={question}>
        {rows.map((row, index) => (
          <div key={index} className="cl-agent-pick-row">
            {row.map((choice) => (
              <ChoiceButton key={choice.id} choice={choice} onPick={(clicked) => setPicked((prev) => pickAgentAfter(prev, clicked))} />
            ))}
            {index === rows.length - 1 &&
              (copy !== null ? (
                <span className="cl-name-pick-confirm">
                  <CopyButton text={copy} label={w.action.copyCommand} />
                </span>
              ) : (
                <button type="button" className="pv-btn line cl-name-pick-confirm" data-role="install" disabled={!view.install.enabled} onClick={run}>
                  {view.install.spinning && <Icon name="loader-circle" size={14} spin />}
                  {w.action.install}
                </button>
              ))}
          </div>
        ))}
      </div>
      {view.blocked !== null && <StepSay>{blockedText(view.blocked, computer, t)}</StepSay>}
      {orbitaShown && install !== null && installRunning(install) && (
        <p className="cl-step-say" role="status">
          {progressText(install, computer, t)}
        </p>
      )}
      {orbitaShown && install !== null && install.phase === "failed" && <InstallFailed state={install} computer={computer} onRetry={prepare} />}
    </div>
  );
}
