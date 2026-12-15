import { useEffect, useRef, useState } from "react";
import { thinkingLevelLabel } from "@shared/thinking";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import { Icon } from "../../shell/Icon";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { ExitCard } from "../chat/ExitCard";
import { useAutomationUi } from "./automation-context.ts";
import { clock, formatWhen } from "./automation-view.ts";
import { webdevDispatchOptions, type DispatchModelOption, type DispatchProposal } from "./dispatch-model.ts";
import "./dispatch.css";

const STORE_MOTION_MS = 240;

type Choice = DispatchModelOption & { name: string };
type Phase = "editing" | "storing" | "stored";

/**
 * delegate 真正发出前的两问：谁来做、什么时候做。提议由 delegate 入参显式带来，
 * 模型依据仍读设置页与 model_costs 共用的 usage.priceChart，不维护第二份价格表。
 * 今晚 = 现有 automation.create 的一次性排期；结果回执留在原会话，不另开任务队列。
 */
export function DispatchConfirmCard(props: {
  proposal: DispatchProposal;
  workspaceId: string | null;
  modelNameOf: (modelId: string) => string;
}) {
  const t = useT();
  const a = t.automation;
  const d = a.dispatch;
  const ui = useAutomationUi();
  const [options, setOptions] = useState<readonly Choice[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<DispatchModelOption["modelId"]>("deepseek-flash");
  const [when, setWhen] = useState<"now" | "tonight">("tonight");
  const [phase, setPhase] = useState<Phase>("editing");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [automationId, setAutomationId] = useState<string | null>(null);
  const [travel, setTravel] = useState<{ left: number; top: number; dx: number; dy: number } | null>(null);
  const mounted = useRef(true);
  const cardRoot = useRef<HTMLDivElement | null>(null);
  const timer = useRef<number | null>(null);
  const storedAction = useRef<HTMLButtonElement | null>(null);
  const isPreview = document.documentElement.dataset["previewScene"] !== undefined;

  useEffect(() => {
    let current = true;
    api.usage.priceChart()
      .then((data) => {
        if (!current) return;
        const next = webdevDispatchOptions(data);
        if (next === null) {
          setLoadError(d.unavailable);
          return;
        }
        setOptions(next.map((option) => ({ ...option, name: props.modelNameOf(option.modelId) })));
      })
      .catch((cause: unknown) => {
        if (current) setLoadError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => { current = false; };
  }, [d.unavailable, props.modelNameOf]);

  useEffect(() => {
    // 开发模式的 effect 演练会先清理再装上；每次装上都要恢复标记，否则回执永远被当成已卸载。
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  useEffect(() => {
    if (phase === "stored") storedAction.current?.focus({ preventScroll: true });
  }, [phase]);

  const selected = options.find((option) => option.modelId === selectedId) ?? options[0];
  const selectedName = selected?.name ?? props.modelNameOf(selectedId);
  const note = [when === "now" ? d.nowHint : null, isPreview ? d.previewNotice : null]
    .filter((part): part is string => part !== null)
    .join(" ");
  const confirm = async (): Promise<void> => {
    if (selected === undefined || phase !== "editing" || busy) return;
    setError(null);
    if (when === "now") {
      // 原型没有「确认后再真正 delegate」的入口：明确拒绝，不把 running 工具帧当成用户已批准。
      setError(d.nowUnconnected);
      return;
    }
    setBusy(true);
    const outcome = await ui.create({
      workspaceId: props.workspaceId,
      title: props.proposal.title,
      prompt: props.proposal.task,
      schedule: { kind: "once", at: props.proposal.tonightAt },
      providerId: selected.providerId,
      modelId: selected.modelId,
      thinkingLevel: "max",
      maxRuns: 1,
    });
    if (!mounted.current) return;
    setBusy(false);
    if (!outcome.ok || outcome.automation === null) {
      setError(outcome.ok ? d.unavailable : outcome.error);
      return;
    }
    setAutomationId(outcome.automation.id);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = cardRoot.current?.querySelector(".exit-card-icon")?.getBoundingClientRect();
    const destination = document.querySelector("[data-rail-entry='automation']")?.getBoundingClientRect();
    if (!reduced && start !== undefined && destination !== undefined) {
      const x = start.left + start.width / 2;
      const y = start.top + start.height / 2;
      setTravel({
        left: x,
        top: y,
        dx: destination.left + destination.width / 2 - x,
        dy: destination.top + destination.height / 2 - y,
      });
    } else {
      setTravel(null);
    }
    setPhase("storing");
    timer.current = window.setTimeout(() => {
      if (!mounted.current) return;
      ui.notifyStored();
      setPhase("stored");
    }, reduced ? 0 : STORE_MOTION_MS);
  };

  if (phase === "stored") {
    return (
      <div className="dispatch-stored">
        <ExitCard
          kicker={d.storedKicker}
          icon={FEATURE_ICON.automation}
          title={props.proposal.title}
          preview={`${formatWhen(props.proposal.tonightAt, Date.now(), a)} · ${selectedName}`}
          meta={isPreview ? d.previewSchedule : d.returnHint}
          actions={
            <button
              ref={storedAction}
              type="button"
              className="card-btn"
              onClick={() => ui.openPanel(automationId ?? undefined)}
            >
              {d.openNight}
            </button>
          }
        />
      </div>
    );
  }

  const body = (
    <div className="dispatch-body">
      <div className="dispatch-question">
        <span className="dispatch-label">{d.who}</span>
        {loadError !== null ? (
          <p className="dispatch-error" role="alert">{d.loadFailed(loadError)}</p>
        ) : options.length === 0 ? (
          <p className="dispatch-loading">{d.loading}</p>
        ) : (
          <div className="dispatch-choices" role="group" aria-label={d.who}>
            {options.map((option, index) => (
              <button
                key={option.modelId}
                type="button"
                className="dispatch-choice quiet-control"
                aria-pressed={selectedId === option.modelId}
                onClick={() => { setSelectedId(option.modelId); setError(null); }}
              >
                <span className="dispatch-model">
                  <strong>{option.name}</strong>
                  <span>{index === 0 ? d.preferred : d.fallback} · {thinkingLevelLabel("max", option.modelId)}</span>
                </span>
                <span className="dispatch-evidence">
                  <span>
                    <span title={d.scoreTip}>{d.score(Math.round(option.score))}</span>
                    {" · "}
                    <span title={d.costTip}>{d.cost(option.cost)}</span>
                  </span>
                  <span>{d.samples(option.samples)}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="dispatch-question dispatch-when">
        <span className="dispatch-label">{d.when}</span>
        <div className="auto-seg" role="group" aria-label={d.when}>
          <button type="button" className="quiet-control" aria-pressed={when === "now"} onClick={() => { setWhen("now"); setError(null); }}>
            {d.now}
          </button>
          <button type="button" className="quiet-control" aria-pressed={when === "tonight"} onClick={() => { setWhen("tonight"); setError(null); }}>
            {d.tonight(clock(props.proposal.tonightAt))}
          </button>
        </div>
      </div>

      {note !== "" && <p className="dispatch-note">{note}</p>}
      {error !== null && <p className="dispatch-error" role="alert">{error}</p>}
      <div className="dispatch-foot">
        <span className="dispatch-return">
          <Icon name="corner-down-left" size={12} /> {d.returnHint}
        </span>
        <button
          type="button"
          className="dispatch-confirm btn-accent row-trailing"
          disabled={selected === undefined || busy || phase === "storing"}
          onClick={() => void confirm()}
        >
          {busy || phase === "storing" ? d.storing : when === "now" ? d.confirmNow : d.confirmTonight}
          {phase !== "storing" && <Icon name="arrow-right" size={12} />}
        </button>
      </div>
    </div>
  );

  return (
    <div ref={cardRoot} className="dispatch-card" data-storing={phase === "storing" || undefined}>
      <ExitCard
        className="dispatch-proposal"
        kicker={d.kicker}
        icon={FEATURE_ICON.subsessions}
        title={props.proposal.title}
        status={{ text: d.pending, color: "var(--color-text-secondary)", active: false }}
        preview={d.taskType}
        below={body}
      />
      {phase === "storing" && travel !== null && (
        <span
          className="dispatch-travel-mark"
          aria-hidden="true"
          style={{
            left: travel.left,
            top: travel.top,
            "--dispatch-dx": `${travel.dx}px`,
            "--dispatch-dy": `${travel.dy}px`,
          } as React.CSSProperties}
        >
          <Icon name={FEATURE_ICON.automation} size={14} />
        </span>
      )}
    </div>
  );
}
