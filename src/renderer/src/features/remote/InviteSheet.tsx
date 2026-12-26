/** 指纹由主进程经已有的连接从互联电脑上读（不做未认证的扫描），每一个都写上：队友的 ssh 先拿到哪一种都对得上。 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CloudComputer, CloudInvite, CloudInviteCreateResult, CloudInviteWithdrawResult, CloudProbe, CloudRoute } from "@shared/remote-setup";
import { parsePublicKey } from "@shared/remote-setup";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { keySummary } from "./setup-guide.ts";
import { type CloudViewer } from "./cloud-view.ts";
import { inviteAddressOf, inviteOtherLinesOf, inviteRouteNoteOf, tailscaleStepsText, type InviteRouteNote } from "./route-guide.ts";
import { CopyButton } from "./RouteGuide.tsx";
import { CopyAction, StepActions, StepSay } from "./StepList.tsx";
import { scrollerOf, spanOf } from "./CardWall.tsx";
import { revealScrollOf } from "./card-wall.ts";
import { inviteBlockOf, inviteOpening, inviteOutcomeOf, type InviteBlockView, type InviteCode, type InviteKeyState, type InviteOpening, type InviteOutcome } from "./invite-block.ts";

export function InviteSheet(props: {
  computer: CloudComputer;
  probe: Extract<CloudProbe, { reachable: true }>;
  route: CloudRoute | null;
  viewer: CloudViewer;
  managerNames: string;
  /** 团队的邀请：一份码给团队，不是给这一台 */
  source?: { create: () => Promise<CloudInviteCreateResult>; withdraw: (inviteId: string) => Promise<CloudInviteWithdrawResult> };
  /** 团队的邀请：消息说加入哪个团队；missed 是这份码没送到的那几台 */
  team?: { name: string; missed: readonly string[] };
  onRoute: () => void;
  onInvites: (invites: CloudInvite[]) => void;
  onClose: () => void;
}) {
  const t = useT();
  const v = t.cloud.invite;
  const g = t.cloud.guide;
  const { computer } = props;
  /** undefined = 正在读；空 = 读不到 */
  const [fingerprints, setFingerprints] = useState<string[] | undefined>(undefined);
  const [keyText, setKeyText] = useState("");
  const [pastedPrivate, setPastedPrivate] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<InviteOutcome | null>(null);
  const supported = props.probe.invites !== undefined;
  const [code, setCode] = useState<InviteCode>(supported ? { s: "making" } : { s: "none", why: "unsupported" });
  const [pasteOpen, setPasteOpen] = useState(false);
  const [stepsOpen, setStepsOpen] = useState(false);
  const blockRef = useRef<HTMLDivElement>(null);
  const sayRef = useRef<HTMLParagraphElement>(null);
  const computerId = computer.id;
  const deps = useRef({
    create: props.source?.create ?? (() => api.remoteSetup.inviteCreate({ computerId })),
    withdraw: props.source?.withdraw ?? ((inviteId: string) => api.remoteSetup.inviteWithdraw({ computerId, inviteId })),
    onInvites: props.onInvites,
    onCode: setCode,
  });
  deps.current.onInvites = props.onInvites;
  const opening = useRef<InviteOpening | null>(null);
  opening.current ??= inviteOpening(supported, () => deps.current);
  useEffect(() => {
    const current = opening.current;
    current?.mount();
    return () => current?.unmount();
  }, []);

  useEffect(() => {
    let live = true;
    setFingerprints(undefined);
    api.remoteSetup
      .hostFingerprints(computer.id)
      .then((keys) => live && setFingerprints(keys.map((key) => key.fingerprint)))
      .catch(() => live && setFingerprints([]));
    return () => {
      live = false;
    };
  }, [computer.id]);

  const parsed = keyText.trim() === "" ? null : parsePublicKey(keyText);
  const valid = parsed !== null && parsed.ok ? parsed : null;
  const keyState: InviteKeyState = pastedPrivate ? "private" : valid !== null ? "valid" : parsed === null || (!parsed.ok && parsed.problem === "empty") ? "empty" : "bad";
  const address = inviteAddressOf(computer.ssh, props.route);
  const note = inviteRouteNoteOf(props.route, address, props.viewer);
  const view = inviteBlockOf({ code, fingerprintsRead: fingerprints !== undefined, pasteOpen, key: keyState, confirming, busy, outcome, tailscaleNote: note?.kind === "tailscale", stepsOpen });

  useLayoutEffect(() => {
    const block = blockRef.current;
    if (block === null) return;
    // 卡按内容重新占行要等一帧，量好了再滚
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const scroller = scrollerOf(block);
        const say = sayRef.current;
        if (scroller === null || say === null || !block.isConnected) return;
        const last = block.lastElementChild;
        const delta = revealScrollOf(spanOf(scroller), { top: block.getBoundingClientRect().top, bottom: spanOf(say).bottom }, last === null ? null : spanOf(last));
        if (delta !== 0) scroller.scrollTop += delta;
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [view.message, view.paste, view.confirm !== null, view.outcome, view.steps?.shown]);

  const onKeyInput = (next: string): void => {
    setOutcome(null);
    setConfirming(false);
    const check = parsePublicKey(next);
    if (!check.ok && check.problem === "private-key") {
      // 私钥不回显：不留在框里
      setKeyText("");
      setPastedPrivate(true);
      return;
    }
    setKeyText(next);
    setPastedPrivate(false);
  };
  const add = (): void => {
    if (valid === null || busy) return;
    setBusy(true);
    api.remoteSetup
      .authorizeKey({ computerId: computer.id, key: valid.line })
      .then((result) => {
        setOutcome(inviteOutcomeOf(result));
        setConfirming(false);
        if (result.ok) setKeyText("");
      })
      .catch(() => setOutcome("invalid"))
      .finally(() => setBusy(false));
  };
  const summary = valid === null ? null : keySummary(valid);
  const otherLines = inviteOtherLinesOf(props.probe.lines, address);
  const say =
    view.say === "reading" ? v.fingerprintReading(computer.name) : view.say === "making" ? v.making : view.say === "key" ? (props.team === undefined ? v.codeKey(computer.name) : t.team.inviteKey(props.team.name)) : v.noCode[view.say];
  const markCopied = (): void => opening.current?.copied();
  const shownCode = code.s === "ok" ? code.code : null;
  const message =
    fingerprints === undefined
      ? ""
      : props.team === undefined
        ? v.message(computer.name, address, fingerprints, props.route?.kind ?? null, shownCode, otherLines)
        : t.team.inviteMessage(props.team.name, computer.name, address, fingerprints, props.route?.kind ?? null, shownCode, otherLines);
  const missed = props.team !== undefined && code.s === "ok" && props.team.missed.length > 0 ? t.team.inviteMissed(props.team.missed.join(t.team.listSeparator)) : null;

  return (
    <div className="cl-invite" data-computer={computer.id} ref={blockRef}>
      <p
        className="cl-step-say"
        ref={sayRef}
        role={view.message ? undefined : "status"}
        data-invite-code={code.s === "ok" ? "ok" : code.s === "none" ? code.why : undefined}
      >
        {say}
      </p>
      {view.message && fingerprints !== undefined && (
        <>
          <p className="cl-step-say relay-text" data-invite-message onCopy={markCopied}>
            {message}
          </p>
          {fingerprints.length === 0 && <StepSay>{v.fingerprintMissing}</StepSay>}
          {missed !== null && <StepSay>{missed}</StepSay>}
          {note !== null && (
            <InviteRouteLine
              note={note}
              computer={computer.name}
              address={address}
              managerNames={props.managerNames}
              steps={view.steps}
              onSteps={() => setStepsOpen((open) => !open)}
              onRoute={props.onRoute}
            />
          )}
        </>
      )}
      <StepActions>
        {view.pasteToggle !== null && (
          <button type="button" className="pv-btn line" data-paste-toggle aria-expanded={view.pasteToggle === "hide"} onClick={() => setPasteOpen((open) => !open)}>
            {view.pasteToggle === "show" ? v.pasteShow : v.pasteHide}
          </button>
        )}
        <span className="cl-invite-main">
          {view.message && <CopyAction text={message} label={t.cloud.relaySteps.action.copyMessage} onCopied={markCopied} />}
          <button type="button" className="pv-btn line" data-invite-close onClick={props.onClose}>
            {v.close}
          </button>
        </span>
      </StepActions>
      {view.paste && (
        <>
          <textarea
            className="pv-input cloud-key-paste"
            value={keyText}
            rows={3}
            spellCheck={false}
            aria-label={v.pasteLabel}
            placeholder={g.keyPlaceholder}
            aria-invalid={keyState === "private" || keyState === "bad" ? true : undefined}
            onChange={(event) => onKeyInput(event.target.value)}
          />
          {pastedPrivate ? (
            <span className="cloud-field-hint" data-bad role="alert" data-problem="private-key">
              {g.keyProblem["private-key"]}
            </span>
          ) : parsed === null || parsed.ok || parsed.problem === "empty" ? null : (
            <span className="cloud-field-hint" data-bad role="alert" data-problem={parsed.problem}>
              {g.keyProblem[parsed.problem]}
            </span>
          )}
          {valid !== null && valid.commentDropped && <span className="cloud-field-hint">{g.commentDropped}</span>}
          {view.add !== null && (
            <StepActions>
              <button type="button" className="pv-btn line" data-invite-add disabled={!view.add.enabled} onClick={() => setConfirming(true)}>
                {v.add}
              </button>
            </StepActions>
          )}
          {view.confirm !== null && summary !== null && (
            <div className="cl-invite-confirm" role="alert" data-step="confirm">
              <StepSay>{v.confirmWho(computer.name, props.probe.home)}</StepSay>
              <StepSay>{v.confirmKey(summary.type, summary.comment)}</StepSay>
              <StepActions>
                <button type="button" className="pv-btn line" data-invite-confirm disabled={view.confirm.busy} onClick={add}>
                  {view.confirm.busy && <Icon name="loader-circle" size={14} spin />}
                  {v.confirm}
                </button>
                <button type="button" className="pv-btn line" disabled={view.confirm.busy} onClick={() => setConfirming(false)}>
                  {t.cloud.cancel}
                </button>
              </StepActions>
            </div>
          )}
          {view.outcome !== null && (
            <p className="cl-step-say" role="status" data-outcome={view.outcome}>
              {view.outcome === "added" ? v.added : view.outcome === "already" ? v.already(computer.name) : v.failed[view.outcome](computer.name)}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function InviteRouteLine(props: {
  note: Exclude<InviteRouteNote, null>;
  computer: string;
  address: string;
  managerNames: string;
  steps: InviteBlockView["steps"];
  onSteps: () => void;
  onRoute: () => void;
}) {
  const r = useT().cloud.route;
  const { note } = props;
  const link = (label: string) => (
    <button type="button" className="pv-btn line" data-route-link onClick={props.onRoute}>
      {label}
    </button>
  );
  if (note.kind === "relay") {
    return (
      <p className="cl-step-say" data-note="relay">
        {r.inviteRelay(props.computer)}
      </p>
    );
  }
  if (note.kind === "tailscale") {
    const text = tailscaleStepsText(r, props.computer, props.address);
    return (
      <>
        <p className="cl-step-say" data-note="tailscale">
          {r.inviteTailscale(props.computer)}
        </p>
        {props.steps?.shown === true && (
          <p className="cl-step-say relay-text" data-tailscale-steps>
            {text}
          </p>
        )}
        <StepActions>
          <CopyButton text={text} label={r.copySteps} />
          {props.steps !== null && (
            <button type="button" className="pv-btn line" data-steps-toggle aria-expanded={props.steps.shown} onClick={props.onSteps}>
              {props.steps.toggle === "show" ? r.seeSteps : r.hideSteps}
            </button>
          )}
        </StepActions>
      </>
    );
  }
  return (
    <>
      <p className="cl-step-say" data-note="private" role="alert">
        {r.invitePrivate(note.address)}
      </p>
      {!note.pick && props.managerNames !== "" && <StepSay>{r.askManager(props.managerNames)}</StepSay>}
      {note.pick && <StepActions>{link(r.pickRoute)}</StepActions>}
    </>
  );
}
