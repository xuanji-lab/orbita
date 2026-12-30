import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CloudComputer } from "@shared/remote-setup";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import "./route.css";
import { LocalKeyPanel } from "./ConnectHelp.tsx";
import { CommandText } from "./RelaySteps.tsx";
import { TerminalButton } from "./JoinCloudComputer.tsx";
import { useLocalKey } from "./SetupGuide.tsx";
import { StepActions, StepSay } from "./StepList.tsx";
import {
  teamAccountChoicesOf,
  teamAccountCommand,
  teamAccountResultOf,
  teamAccountScript,
  teamLoginCheckOf,
  type TeamAccountChoice,
  type TeamAccountResult,
  type TeamLoginCheck,
} from "./team-account.ts";

/** 终端输出只留尾巴：认的是最后一行 */
const OUTPUT_TAIL = 64 * 1024;

/** 一个问题、选项靠左、确认在右端；没选之前确认是灰的。选定之后下面接那一种的做法 */
export function TeamAccountQuestion(props: { notLinux: boolean; confirmed: TeamAccountChoice | null; onConfirm: (choice: TeamAccountChoice) => void; children: ReactNode }) {
  const t = useT();
  const w = t.cloud.teamAccount;
  const choices = teamAccountChoicesOf(props.notLinux ? "macos" : null);
  const [picked, setPicked] = useState<TeamAccountChoice | null>(props.confirmed);
  const shown = picked !== null && choices.includes(picked) ? picked : null;
  return (
    <div className="team-account" data-team-account={props.confirmed ?? "none"}>
      <StepSay>{w.question}</StepSay>
      <StepSay>{w.explain}</StepSay>
      <div className="cl-name-pick">
        {choices.map((choice) => (
          <button key={choice} type="button" className="pv-btn line cl-name-pick-name" aria-pressed={shown === choice} data-team-choice={choice} onClick={() => setPicked(choice)}>
            <span className="cl-name-pick-text">{w.choice[choice]}</span>
          </button>
        ))}
        <button
          type="button"
          className="pv-btn line cl-name-pick-confirm"
          data-team-action="confirm"
          disabled={shown === null || shown === props.confirmed}
          onClick={() => shown !== null && props.onConfirm(shown)}
        >
          {t.cloud.cards.action.confirm}
        </button>
      </div>
      {props.notLinux && <StepSay>{w.notLinux}</StepSay>}
      {shown !== null && shown !== props.confirmed && <StepSay>{w.hint[shown]}</StepSay>}
      {props.confirmed !== null && choices.includes(props.confirmed) && props.children}
    </div>
  );
}

function refusalOf(check: TeamLoginCheck, w: ReturnType<typeof useT>["cloud"]["teamAccount"]): string | null {
  if (check.kind !== "refused") return null;
  if (check.problem === "same") return w.refused.same(check.account ?? "");
  if (check.problem === "added") return w.refused.added(check.computer ?? "");
  return w.refused[check.problem];
}

/** 跑完之后终端里的最后一行：只认这个账号的那一行，旧的输出里没有它 */
function useTeamAccountResult(account: string | null): TeamAccountResult | null {
  const [result, setResult] = useState<TeamAccountResult | null>(null);
  const output = useRef("");
  useEffect(() => {
    output.current = "";
    setResult(null);
    if (account === null) return;
    return api.terminal.onEvent((event) => {
      if (event.type !== "output") return;
      output.current = (output.current + event.event.data).slice(-OUTPUT_TAIL);
      const next = teamAccountResultOf(output.current, account);
      if (next !== null) setResult(next);
    });
  }, [account]);
  return result;
}

/** 「你自己在那台电脑上的登录」那一格：建团队账号、关密码两处问的是同一样，用同一格 */
export function OwnLoginField(props: { login: string; onLogin: (text: string) => void; refusal: string | null }) {
  const w = useT().cloud.teamAccount;
  return (
    <label className="cloud-field relay-field" data-field="login">
      <span className="cloud-secondary">{w.field.login}</span>
      <input
        className="pv-input"
        value={props.login}
        spellCheck={false}
        autoComplete="off"
        data-focus
        placeholder={w.loginPlaceholder}
        aria-invalid={props.refusal !== null || undefined}
        onChange={(event) => props.onLogin(event.target.value)}
      />
      {props.refusal !== null && (
        <span className="cloud-field-hint" data-bad role="status">
          {props.refusal}
        </span>
      )}
    </label>
  );
}

export function NewTeamAccount(props: {
  teamId: string;
  login: string;
  onLogin: (text: string) => void;
  computers: readonly CloudComputer[];
  notLinux: readonly string[];
  onNotLinux: (login: string) => void;
  onDone: (done: { address: string; teamId: string; account: string }) => void;
}) {
  const t = useT();
  const w = t.cloud.teamAccount;
  const [local, , setKey] = useLocalKey();
  const [scriptShown, setScriptShown] = useState(false);
  const check = useMemo(() => teamLoginCheckOf(props.login, props.computers, { teamId: props.teamId, notLinux: props.notLinux }), [props.login, props.computers, props.teamId, props.notLinux]);
  const ok = check.kind === "ok" ? check : null;
  const account = ok?.account ?? (check.kind === "refused" ? check.account : null);
  const key = local.state === "ready" && local.key !== null ? local.key.line : null;
  const script = ok === null || key === null ? null : teamAccountScript({ teamId: ok.teamId, publicKey: key }, w.script);
  const result = useTeamAccountResult(ok?.account ?? null);
  const { onNotLinux } = props;
  const notLinux = check.kind === "not-linux" || (result?.kind === "failed" && result.failure === "not-linux");
  useEffect(() => {
    if (notLinux) onNotLinux(props.login.trim());
  }, [notLinux, onNotLinux, props.login]);
  const refusal = refusalOf(check, w);
  const build = (shell: Parameters<typeof teamAccountCommand>[2]): string | null => (ok === null || script === null ? null : teamAccountCommand(ok.login, script, shell));
  const ran =
    result === null || ok === null ? null : result.kind === "ok" ? { bad: false, text: w.script[result.state](ok.account) } : { bad: true, text: result.failure === "taken" ? w.script.failed.taken(ok.account) : w.script.failed[result.failure] };
  return (
    <div className="team-account-new">
      <StepSay>{w.say}</StepSay>
      <div className="relay-fields" data-fields="team-account">
        <OwnLoginField login={props.login} onLogin={props.onLogin} refusal={refusal} />
        {account !== null && (
          <div className="cloud-field relay-field" data-field="account">
            <span className="cloud-secondary">{w.field.account}</span>
            <span className="cloud-mono team-account-name">{account}</span>
          </div>
        )}
      </div>
      {ok !== null && key === null && <LocalKeyPanel local={local} onGenerated={setKey} note="" primary={false} />}
      {script !== null && scriptShown && <CommandText text={script} />}
      {ran !== null && <StepSay bad={ran.bad}>{ran.text}</StepSay>}
      {script !== null && ok !== null && (
        <StepActions>
          <button type="button" className="pv-btn line" data-team-action="script" aria-expanded={scriptShown} onClick={() => setScriptShown((open) => !open)}>
            {scriptShown ? w.action.hideScript : w.action.showScript}
          </button>
          <TerminalButton label={w.action.run} build={build} primary />
          <button
            type="button"
            className="pv-btn line"
            data-team-action="done"
            disabled={result?.kind === "failed"}
            onClick={() => props.onDone({ address: ok.address, teamId: ok.teamId, account: ok.account })}
          >
            {w.action.done}
          </button>
        </StepActions>
      )}
    </div>
  );
}
