/**
 * 互联会话输入框里那张卡：谁来跑（第一句之前能换）、哪个模型、想多深。卡片本身是 PickerCard（与本机同一张），
 * 这里只把互联会话的几份状态接上：引擎（remote-engine-pick）、Claude Code 的模型与档（remote-choice）、
 * 每个跑的人在这台电脑上最后用的（runner-memory）。
 */
import { useMemo, useState } from "react";
import type { BuiltinProvider } from "@shared/agent-ipc";
import type { ProviderDto } from "@shared/provider";
import type { ModelPair } from "@shared/settings";
import { defaultThinkingLevel, modelThinkingLevels } from "../../../../shared/model-defaults.ts";
import type { RemotePickerPlan } from "../../../../shared/remote-agent.ts";
import type { RemoteEffort } from "../../../../shared/remote-sessions.ts";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { PickerCard, type PickerAgent } from "../settings/PickerCard";
import { modelChipParts } from "../settings/model-menu";
import {
  AGENT_FALLBACK_MODELS,
  agentChoiceAtOpening,
  choiceOnRunner,
  runnerEntries,
  runnerNote,
  type RunnerBlock,
  type RunnerId,
  type RunnerNote,
} from "../settings/picker-card-model.ts";
import { closedProvidersSummary, declaredThinkingLevels, enabledProviders, modelPreferenceById } from "../settings/providers-view-model.ts";
import { handOffComputerCard } from "./computer-card-handoff.ts";
import type { ClaudeCodeState } from "./linked-agent.ts";
import type { RemoteChoice } from "./remote-choice.ts";
import type { RemoteEnginePick } from "./remote-engine-pick.ts";
import { runnerMemoryOf, setRunnerMemory } from "./runner-memory.ts";

/** 用不了的跑的人去哪儿修：Orbita 去 设置 › 模型服务，命令行智能体去 设置 › 互联 里那台电脑的卡 */
export function openRunnerFix(runner: RunnerId, host: string, go: { cloud: () => void; providers: () => void }): void {
  if (runner === "orbita") {
    go.providers();
    return;
  }
  handOffComputerCard(host);
  go.cloud();
}

function claudeBlock(state: ClaudeCodeState | null): RunnerBlock | null {
  return state === "signed-out" ? "signed-out" : state === "unavailable" ? "unavailable" : null;
}

function noteText(t: Messages, note: RunnerNote | null, plan: RemotePickerPlan, host: string): string | null {
  if (note === null) return null;
  if (note.kind === "gone") return t.picker.gone;
  if (note.kind === "closed") return t.modelMenu.closedServices(note.models);
  if (note.kind === "locked") return t.picker.locked;
  const withheld = plan.withheld;
  if (withheld === null) return null;
  return withheld === "local" || withheld === "no-runner" ? t.picker.withheld[withheld](host) : t.picker.withheld[withheld];
}

export function LinkedPicker(props: {
  host: string;
  /** 第一句之前：跑的人还能换 */
  unsent: boolean;
  pick: RemoteEnginePick | null;
  plan: RemotePickerPlan;
  claudeState: ClaudeCodeState | null;
  providers: readonly ProviderDto[];
  catalog: readonly BuiltinProvider[];
  starred: readonly ModelPair[];
  onToggleStar: (pair: ModelPair) => void;
  onPick: (next: RemoteEnginePick) => void;
  choice: RemoteChoice;
  onChoice: (next: RemoteChoice) => void;
  /** 新开一条本机会话会用的那个 */
  newSessionModel: ModelPair | null;
  onOpenCloudSettings: () => void;
  onOpenProviders: () => void;
}): React.ReactNode {
  const t = useT();
  const { plan, pick, host } = props;
  const listed = useMemo(() => props.providers.filter((provider) => plan.providerIds.includes(provider.id)), [props.providers, plan.providerIds]);
  const [gone, setGone] = useState(false);
  const runner: RunnerId = pick?.kind === "claude-code" ? "claude-code" : "orbita";
  const levelsOf = (providerId: string, modelId: string) =>
    modelThinkingLevels(modelId, props.catalog, null, modelPreferenceById(listed, providerId), declaredThinkingLevels(listed, providerId, modelId));
  const offered = (providerId: string, modelId: string): boolean =>
    listed.find((provider) => provider.id === providerId)?.models.declared.some((model) => model.id === modelId) === true;
  const firstOffered = (): ModelPair | null => {
    for (const provider of enabledProviders(listed)) {
      const model = provider.models.declared[0];
      if (model !== undefined) return { providerId: provider.id, modelId: model.id };
    }
    return null;
  };

  const chooseOrbita = (providerId: string, modelId: string, thinkingLevel: ReturnType<typeof defaultThinkingLevel>): void => {
    const choice = { providerId, modelId, thinkingLevel };
    setRunnerMemory(host, "orbita", { kind: "orbita", choice });
    props.onPick({ kind: "orbita", choice });
  };
  const chooseClaude = (model: string | null, effort: RemoteEffort | null): void => {
    setRunnerMemory(host, "claude-code", { kind: "agent", model, effort });
    props.onChoice({ model, effort });
    if (pick?.kind !== "claude-code") props.onPick({ kind: "claude-code" });
  };

  const agents: PickerAgent[] =
    plan.claudeCode
      ? [
          {
            id: "claude-code",
            name: t.remoteAgent.claudeCode,
            models: AGENT_FALLBACK_MODELS,
            model: props.choice.model,
            effort: props.choice.effort,
            version: null,
            onChoose: chooseClaude,
          },
        ]
      : [];

  const entries = runnerEntries({
    orbita: listed.length === 0 ? "no-service" : null,
    agents: [{ id: "claude-code", installed: props.claudeState === null ? true : props.claudeState !== "absent", block: claudeBlock(props.claudeState) }],
  });

  const onRunner = (id: RunnerId): void => {
    if (id === runner) return;
    const result = choiceOnRunner(id, runnerMemoryOf(host, id), {
      agentModels: AGENT_FALLBACK_MODELS,
      orbita: {
        offered,
        newSession: props.newSessionModel,
        first: firstOffered(),
        levelFor: (providerId, modelId, wish) => {
          const supported = levelsOf(providerId, modelId);
          return wish !== null && (supported === null || supported.includes(wish)) ? wish : defaultThinkingLevel(modelId, supported);
        },
      },
    });
    setGone(result.gone);
    if (result.kind === "agent") {
      props.onChoice({ model: result.model, effort: result.effort });
      props.onPick({ kind: "claude-code" });
      return;
    }
    if (result.choice !== null) props.onPick({ kind: "orbita", choice: result.choice });
  };

  const closed = runner === "orbita" ? closedProvidersSummary(listed) : null;
  const note = noteText(
    t,
    runnerNote({ runner, gone, withheld: plan.withheld !== null, closed: closed?.models ?? null, locked: plan.lockedTo === "orbita" }),
    plan,
    host,
  );
  const selected = pick?.kind === "orbita" ? { providerId: pick.choice.providerId, modelId: pick.choice.modelId } : null;
  const parts = selected === null ? null : modelChipParts(listed, props.catalog, selected);

  return (
    <PickerCard
      t={t}
      runner={runner}
      agents={agents}
      runners={props.unsent ? { entries, onRunner, onFix: (id) => openRunnerFix(id, host, { cloud: props.onOpenCloudSettings, providers: props.onOpenProviders }) } : null}
      note={note}
      onConfigure={props.onOpenProviders}
      tip={parts === null ? t.remoteAgent.modelTip(host) : `${parts.name} · ${parts.detail}\n${t.remoteAgent.modelTip(host)}`}
      onOpenChange={(open) => {
        if (!open) {
          setGone(false);
          return;
        }
        if (runner !== "claude-code") return;
        const opening = agentChoiceAtOpening(props.choice.model, AGENT_FALLBACK_MODELS);
        if (!opening.gone) return;
        setGone(true);
        props.onChoice({ model: null, effort: props.choice.effort });
      }}
      orbita={{
        providers: listed,
        catalog: props.catalog,
        starred: props.starred,
        onToggleStar: props.onToggleStar,
        selected,
        level: pick?.kind === "orbita" ? pick.choice.thinkingLevel : "medium",
        levelsOf,
        fallbackLevel: (modelId, supported) => defaultThinkingLevel(modelId, supported),
        onChoose: chooseOrbita,
        onLevel: (level) => {
          if (pick?.kind === "orbita") chooseOrbita(pick.choice.providerId, pick.choice.modelId, level);
        },
      }}
    />
  );
}
