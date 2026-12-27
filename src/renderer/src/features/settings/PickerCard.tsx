/**
 * 输入框底栏那张卡：谁来跑、哪个模型、想多深，一张卡里选完。本机会话与互联会话的输入框共用；
 * 设置面、子会话面板、星系设计面板那几处仍用 ModelPickerMenu。
 *
 * 从上到下：搜索框；几栏（跑的人一栏只在第一句之前的互联会话里、服务商栏只在 Orbita 跑时、模型清单）；
 * 跑的人那一行（一句事实 + 一个按钮）；思考档条。宽高打开期间不变，点什么都不挪别的东西。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BuiltinProvider } from "@shared/agent-ipc";
import type { ProviderDto } from "@shared/provider";
import type { ModelPair } from "@shared/settings";
import type { RemoteEffort } from "../../../../shared/remote-sessions.ts";
import { isThinkingLevel, type ThinkingLevel } from "../../../../shared/thinking.ts";
import { Chip } from "../../shell/Chip";
import { Menu, type MenuItem } from "../../shell/Menu";
import type { Messages } from "../../messages-en.ts";
import { AGENT_LOGOS } from "../remote/agent-choices.ts";
import { closedProvidersSummary, enabledProviders, MODEL_SCOPE_ALL, type ModelScope, openingModelScope } from "./providers-view-model.ts";
import { modelCardItems, modelChipParts, modelPickerRail, sameScope } from "./model-menu";
import { ModelAvatar } from "./ModelAvatar";
import { VendorLogo } from "./VendorLogo";
import { agentDefaultTarget, agentModelLook, orbitaKnownModelIds } from "./agent-model-names.ts";
import {
  agentEffortFor,
  agentLevelIds,
  agentLevelsOf,
  agentRows,
  agentRowText,
  agentTriggerParts,
  cardColumns,
  cardWidth,
  DEFAULT_LEVEL,
  levelForModel,
  mergeLateList,
  orbitaLevelIds,
  PICKER_SIZES,
  searchOwner,
  stripShape,
  stripShowsLabel,
  triggerFit,
  triggerParts,
  triggerText,
  TRIGGER_NAME_FLOOR,
  wishAfter,
  type AgentModel,
  type AgentRunnerId,
  type LevelId,
  type LevelWish,
  type RunnerEntry,
  type RunnerId,
  type TriggerFit,
} from "./picker-card-model.ts";
import "../remote/cloud.css";
import "./picker-card.css";

export interface PickerOrbita {
  /** 列得出来的服务商（含关着的：卡片里自己筛，底下那一行说关了几个） */
  providers: readonly ProviderDto[];
  catalog: readonly BuiltinProvider[];
  starred: readonly ModelPair[];
  onToggleStar: (pair: ModelPair) => void;
  /** null = 现在不是 Orbita 跑，或什么都没选 */
  selected: ModelPair | null;
  level: ThinkingLevel;
  /** 这个型号支持哪些档；null = 不知道（全列） */
  levelsOf: (providerId: string, modelId: string) => readonly ThinkingLevel[] | null;
  /** 想要的档这个型号不给时用哪一档（本机今天的规则） */
  fallbackLevel: (modelId: string, supported: readonly ThinkingLevel[] | null) => ThinkingLevel;
  onChoose: (providerId: string, modelId: string, level: ThinkingLevel) => void;
  onLevel: (level: ThinkingLevel) => void;
}

/** 跑的人那一行（命令行智能体）：一句事实、看原话（没更新成时）、更新键（按最宽的字排） */
export interface PickerAgentLine {
  fact: string;
  raw: { sentence: string; detail: string } | null;
  button: { label: string; widths: readonly string[]; enabled: boolean; onPress: () => void } | null;
}

export interface PickerAgent {
  id: AgentRunnerId;
  name: string;
  models: readonly AgentModel[];
  model: string | null;
  effort: RemoteEffort | null;
  line: PickerAgentLine;
  onChoose: (model: string | null, effort: RemoteEffort | null) => void;
}

export interface PickerRunners {
  entries: readonly RunnerEntry[];
  onRunner: (id: RunnerId) => void;
  /** 用不了的那一个：去它能修好的地方 */
  onFix: (id: RunnerId) => void;
}

/** 左栏格（30）+ 缝（4）；行的左内边距（8）+ 头像列（34）+ 缝（8）：模型名的左缘 */
const RAIL_SPAN = 34;
const NAME_EDGE = 50;
const PANE_INSET = 8;

export function PickerCard(props: {
  t: Messages;
  runner: RunnerId;
  orbita: PickerOrbita;
  /** 互联会话里那台电脑上的命令行智能体（第一句之后只剩跑它的那一个；本机会话没有） */
  agents: readonly PickerAgent[];
  /** null = 没有跑的人一栏（本机会话、第一句之后） */
  runners: PickerRunners | null;
  /** Orbita 跑时跑的人那一行左边的一句；null = 没有（命令行智能体的那一句在 PickerAgent.line 里） */
  note: string | null;
  onConfigure: () => void;
  /** 触发键的悬停说明 */
  tip: string;
  /** 每次打开时（给调用方复位一次性的说明） */
  onOpenChange?: (open: boolean) => void;
}): React.ReactNode {
  const { t, orbita } = props;
  const providers = useMemo(() => enabledProviders(orbita.providers), [orbita.providers]);
  const closed = useMemo(() => closedProvidersSummary(orbita.providers), [orbita.providers]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ModelScope>(() => openingModelScope(providers, orbita.selected));
  const selectedProviderId = orbita.selected?.providerId ?? null;
  useEffect(() => {
    if (open) return;
    const next = openingModelScope(providers, selectedProviderId === null ? null : { providerId: selectedProviderId });
    setScope((prev) => (sameScope(prev, next) ? prev : next));
  }, [open, selectedProviderId, providers]);
  useEffect(() => {
    if (scope.kind === "provider" && !providers.some((p) => p.id === scope.id)) setScope(MODEL_SCOPE_ALL);
  }, [scope, providers]);

  // 开着的时候跑的人一栏与命令行智能体的清单不换行、不挪位：打开那一刻的样子留到关上，晚到的只往后接
  const [frozen, setFrozen] = useState<{ entries: readonly RunnerEntry[] | null; models: ReadonlyMap<AgentRunnerId, readonly AgentModel[]> } | null>(null);
  const freshModels = useMemo(() => new Map(props.agents.map((agent) => [agent.id, agent.models] as const)), [props.agents]);
  useEffect(() => {
    if (!open) {
      setFrozen(null);
      return;
    }
    setFrozen((current) =>
      current === null
        ? { entries: props.runners?.entries ?? null, models: freshModels }
        : { entries: current.entries, models: new Map([...freshModels].map(([id, models]) => [id, mergeLateList(current.models.get(id) ?? [], models)] as const)) },
    );
    // 只在开合与清单变了时对齐：跑的人一栏打开期间不跟着变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, freshModels]);
  const entries = frozen?.entries ?? props.runners?.entries ?? null;
  const modelsOf = (agent: PickerAgent): readonly AgentModel[] => frozen?.models.get(agent.id) ?? agent.models;

  const agent = props.runner === "orbita" ? null : (props.agents.find((each) => each.id === props.runner) ?? null);
  const columns = cardColumns({ linkedUnsent: props.runners !== null, runner: props.runner, entries: entries?.length ?? 0 });

  // 档条
  const orbitaSelected = props.runner === "orbita" ? orbita.selected : null;
  const orbitaSupported = orbitaSelected === null ? null : orbita.levelsOf(orbitaSelected.providerId, orbitaSelected.modelId);
  const levels: LevelId[] =
    agent !== null ? agentLevelIds(agentLevelsOf(agent.model, modelsOf(agent))) : orbitaSelected === null ? [] : orbitaLevelIds(orbitaSupported);
  const actual: LevelId = agent !== null ? (agent.effort ?? DEFAULT_LEVEL) : orbita.level;
  const wishRef = useRef<LevelWish | null>(null);
  wishRef.current = wishAfter(wishRef.current, actual);
  const levelLabel = (level: LevelId): string =>
    level === DEFAULT_LEVEL ? t.picker.levelDefault : t.thinkingLevel(level, agent === null ? (orbitaSelected?.modelId ?? null) : null);

  const chooseOrbita = (providerId: string, modelId: string): void => {
    const wish = wishRef.current?.wish ?? actual;
    const supported = orbita.levelsOf(providerId, modelId);
    const level = levelForModel(wish, orbitaLevelIds(supported), () => orbita.fallbackLevel(modelId, supported));
    const applied = isThinkingLevel(level) ? level : orbita.fallbackLevel(modelId, supported);
    wishRef.current = { wish, shown: applied };
    orbita.onChoose(providerId, modelId, applied);
  };
  const chooseAgent = (target: PickerAgent, model: string | null): void => {
    const wish = wishRef.current?.wish ?? actual;
    const effort = agentEffortFor(wish, agentLevelsOf(model, modelsOf(target)));
    wishRef.current = { wish, shown: effort ?? DEFAULT_LEVEL };
    target.onChoose(model, effort);
  };
  const chooseLevel = (level: LevelId): void => {
    wishRef.current = { wish: level, shown: level };
    if (agent !== null) agent.onChoose(agent.model, level === DEFAULT_LEVEL ? null : (level as RemoteEffort));
    else orbita.onLevel(level as ThinkingLevel);
  };

  // 清单
  const searching = query.trim() !== "";
  const union = searching && columns.runners;
  const orbitaRows = (range: ModelScope): MenuItem[] =>
    modelCardItems({
      t,
      providers,
      catalog: orbita.catalog,
      selected: orbitaSelected,
      scope: range,
      starred: orbita.starred,
      onToggleStar: orbita.onToggleStar,
      onSelect: chooseOrbita,
      ...(union ? { ownerOf: (provider: ProviderDto) => searchOwner("orbita", { agentName: "", provider: provider.displayName }) } : {}),
    }).map((row) => ({ ...row, keepOpen: true }));
  const known = useMemo(() => orbitaKnownModelIds(orbita.catalog), [orbita.catalog]);
  const rowTextOf = (target: PickerAgent, model: AgentModel) =>
    agentRowText({
      agentName: target.name,
      model,
      look: (reported) => agentModelLook(target.id, reported, orbita.catalog, known),
      defaultTarget: (resolves) => agentDefaultTarget(target.id, resolves, orbita.catalog, known),
      words: { defaultLabel: t.picker.agentDefault, defaultSub: t.picker.agentDefaultSub, defaultNamed: t.picker.agentDefaultNamed },
    });
  const agentItems = (target: PickerAgent): MenuItem[] =>
    agentRows(modelsOf(target), props.runner === target.id ? target.model : null).map((model): MenuItem => {
      const id = `${target.id}:${model.id ?? DEFAULT_LEVEL}`;
      const logo = AGENT_LOGOS[target.id] ?? target.id;
      const text = rowTextOf(target, model);
      return {
        id,
        label: text.label,
        ...(text.subIsId ? { subLabel: text.subLabel, subLabelMono: true, ...(union ? { subLabelTrail: target.name } : {}) } : { subLabel: text.subLabel }),
        searchText: text.searchText,
        avatar:
          text.avatarModelId === null ? (
            <span className="model-avatar" aria-hidden="true" style={{ width: 32, height: 32 }}>
              <VendorLogo kindId={logo} label={target.name} size={18} />
            </span>
          ) : (
            <ModelAvatar modelId={text.avatarModelId} provider={{ kindId: logo, label: target.name }} size={32} />
          ),
        checked: props.runner === target.id && target.model === model.id,
        keepOpen: true,
        onSelect: () => chooseAgent(target, model.id),
      };
    });
  const items: MenuItem[] = union
    ? [...props.agents.flatMap(agentItems), ...orbitaRows(MODEL_SCOPE_ALL)]
    : agent !== null
      ? agentItems(agent)
      : orbitaRows(scope);

  const shape = stripShape(levels);
  const chosenLevel: LevelId = shape.kind === "segments" && !shape.levels.includes(actual) ? (shape.levels[0] ?? actual) : actual;

  // 触发键
  const chip =
    agent !== null
      ? null
      : orbitaSelected === null
        ? null
        : modelChipParts(orbita.providers, orbita.catalog, orbitaSelected);
  const parts =
    agent !== null
      ? agentTriggerParts({
          agentName: agent.name,
          model: agent.model,
          effort: agent.effort,
          models: modelsOf(agent),
          nameOf: (row) => rowTextOf(agent, row).label,
          levelName: levelLabel,
        })
      : triggerParts({ agentName: null, modelName: chip?.name ?? null, levelName: levels.length === 0 ? null : levelLabel(orbita.level) });
  const mark =
    agent !== null ? (
      <span className="model-avatar picker-trigger-mark" aria-hidden="true" style={{ width: 20, height: 20 }}>
        <VendorLogo kindId={AGENT_LOGOS[agent.id] ?? agent.id} label={agent.name} size={12} />
      </span>
    ) : (
      chip?.avatar
    );

  const [rawOpen, setRawOpen] = useState(false);
  const raw = agent?.line.raw ?? null;
  useEffect(() => {
    if (!open || raw === null) setRawOpen(false);
  }, [open, raw]);
  const pressRef = useRef<HTMLButtonElement>(null);
  const pressEnabled = agent?.line.button?.enabled ?? null;
  useLayoutEffect(() => {
    const button = pressRef.current;
    if (pressEnabled !== false || button === null) return;
    const lost = document.activeElement === null || document.activeElement === document.body || document.activeElement === button;
    if (lost) button.closest(".picker-card")?.querySelector<HTMLInputElement>("input")?.focus();
  }, [pressEnabled]);

  const triggerRef = useRef<HTMLSpanElement>(null);
  const messageBox = (): HTMLTextAreaElement | null =>
    triggerRef.current?.closest(".composer-card")?.querySelector<HTMLTextAreaElement>("textarea.composer-input") ?? null;

  const runnerLine = (close: () => void): React.ReactNode =>
    agent !== null ? (
      <div className="picker-runner-line">
        <span className="picker-fact">{agent.line.fact}</span>
        {raw !== null && (
          <button type="button" className="notice-exit picker-button" aria-expanded={rawOpen} onClick={() => setRawOpen((shown) => !shown)}>
            {t.picker.showRaw}
          </button>
        )}
        {agent.line.button !== null && (
          <button ref={pressRef} type="button" className="notice-exit picker-button" disabled={!agent.line.button.enabled} onClick={agent.line.button.onPress}>
            <span className="picker-button-stack">
              {[agent.line.button.label, ...agent.line.button.widths.filter((each) => each !== agent.line.button?.label)].map((label, index) => (
                <span key={label} aria-hidden={index === 0 ? undefined : true}>
                  {label}
                </span>
              ))}
            </span>
          </button>
        )}
      </div>
    ) : (
      <div className="picker-runner-line">
        <span className="picker-fact">{props.note ?? (closed === null ? "" : t.modelMenu.closedServices(closed.models))}</span>
        <button
          type="button"
          className="notice-exit picker-button"
          onClick={() => {
            close();
            props.onConfigure();
          }}
        >
          {t.modelMenu.configure}
        </button>
      </div>
    );

  return (
    <Menu
      items={items}
      searchable
      placement="above"
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
        props.onOpenChange?.(next);
      }}
      onSearch={(next) => {
        setQuery(next);
        if (next.trim() !== "") setScope(MODEL_SCOPE_ALL);
      }}
      emptyText={(text) => {
        if (agent === null && !union && scope.kind === "starred") return t.modelMenu.starredEmpty;
        if (agent === null && !union && scope.kind === "provider") return t.menu.noMatchInProvider(text);
        return t.menu.noModels;
      }}
      rail={columns.rail ? modelPickerRail({ t, providers, scope, onScope: setScope }) : undefined}
      listRows={PICKER_SIZES.rows}
      footer={runnerLine}
      card={{
        width: cardWidth(columns),
        returnFocus: () => messageBox()?.focus(),
        ...(rawOpen && raw !== null
          ? {
              cover: (
                <>
                  <span className="picker-cover-sentence">{raw.sentence}</span>
                  {raw.detail !== "" && <pre className="picker-cover-detail">{raw.detail}</pre>}
                </>
              ),
            }
          : {}),
        passThrough: (target) => messageBox()?.contains(target) === true,
        ...(columns.runners && entries !== null && props.runners !== null
          ? { side: (context) => <RunnerColumn t={t} entries={entries} chosen={props.runner} runners={props.runners as PickerRunners} context={context} /> }
          : {}),
        strip: (
          <ThinkingStrip
            t={t}
            shape={shape}
            chosen={chosenLevel}
            labelOf={levelLabel}
            onChoose={chooseLevel}
            labelSlot={(columns.rail ? RAIL_SPAN + NAME_EDGE : NAME_EDGE) - PANE_INSET}
          />
        ),
      }}
      trigger={({ open: shown, toggle }) => (
        <span ref={triggerRef} className="picker-trigger-host">
          <PickerTrigger active={shown} tip={props.tip} mark={mark} parts={parts} onClick={toggle} fallback={t.chat.noModel} />
        </span>
      )}
    />
  );
}

function RunnerColumn(props: {
  t: Messages;
  entries: readonly RunnerEntry[];
  chosen: RunnerId;
  runners: PickerRunners;
  context: { query: string; clearQuery: () => void; close: () => void };
}): React.ReactNode {
  const { t } = props;
  const nameOf = (id: RunnerId): string => (id === "orbita" ? "Orbita" : id === "claude-code" ? "Claude Code" : id === "codex" ? "Codex" : id === "kimi" ? "Kimi" : "Antigravity");
  const stop = props.entries.some((entry) => entry.id === props.chosen && entry.block === null) ? props.chosen : props.entries[0]?.id;
  return (
    <>
      {props.entries.map((entry) => {
        const logo = AGENT_LOGOS[entry.id];
        const markNode = <span className="picker-runner-mark">{logo === null ? null : <VendorLogo kindId={logo} label={nameOf(entry.id)} size={14} />}</span>;
        if (entry.block !== null) {
          return (
            <button
              key={entry.id}
              type="button"
              className="option-row picker-runner"
              data-blocked="true"
              tabIndex={entry.id === stop ? 0 : -1}
              onClick={() => {
                props.context.close();
                props.runners.onFix(entry.id);
              }}
            >
              {markNode}
              <span className="picker-runner-text">
                <span className="picker-runner-name">{nameOf(entry.id)}</span>
                <span className="picker-runner-why">{t.picker.blocked[entry.block]}</span>
              </span>
            </button>
          );
        }
        return (
          <button
            key={entry.id}
            type="button"
            className="option-row picker-runner"
            aria-selected={entry.id === props.chosen}
            tabIndex={entry.id === stop ? 0 : -1}
            onClick={() => {
              if (props.context.query.trim() !== "") props.context.clearQuery();
              props.runners.onRunner(entry.id);
            }}
          >
            {markNode}
            <span className="picker-runner-name">{nameOf(entry.id)}</span>
          </button>
        );
      })}
      <span className="picker-runner-foot">{t.picker.runnersFoot}</span>
    </>
  );
}

function ThinkingStrip(props: {
  t: Messages;
  shape: ReturnType<typeof stripShape>;
  chosen: LevelId;
  labelOf: (level: LevelId) => string;
  onChoose: (level: LevelId) => void;
  labelSlot: number;
}): React.ReactNode {
  const { shape } = props;
  const rowRef = useRef<HTMLDivElement>(null);
  const segmentsRef = useRef<HTMLSpanElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const key = shape.kind === "segments" ? shape.levels.join(",") : shape.kind;
  const [labelFor, setLabelFor] = useState<{ key: string; shown: boolean } | null>(null);
  const showLabel = labelFor?.key === key ? labelFor.shown : true;
  useLayoutEffect(() => {
    const row = rowRef.current;
    const segments = segmentsRef.current;
    if (row === null) return;
    const width = row.clientWidth - 2 * PANE_INSET;
    const shown = segments === null || stripShowsLabel({ width, label: labelRef.current?.offsetWidth ?? props.labelSlot, segments: segments.scrollWidth });
    setLabelFor((current) => (current?.key === key && current.shown === shown ? current : { key, shown }));
  }, [key, props.labelSlot]);
  const move = (event: React.KeyboardEvent<HTMLSpanElement>): void => {
    if (shape.kind !== "segments" || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    const at = shape.levels.indexOf(props.chosen);
    const next = shape.levels[Math.max(0, Math.min(shape.levels.length - 1, at + (event.key === "ArrowRight" ? 1 : -1)))];
    if (next === undefined || next === props.chosen) return;
    props.onChoose(next);
    requestAnimationFrame(() => segmentsRef.current?.querySelector<HTMLElement>(`[data-level="${next}"]`)?.focus());
  };
  return (
    <div ref={rowRef} className="picker-strip">
      {showLabel && (
        <span ref={labelRef} className="picker-strip-label" style={{ minWidth: props.labelSlot }}>
          {props.t.picker.thinking}
        </span>
      )}
      {shape.kind === "segments" ? (
        <span ref={segmentsRef} className="cl-tabs picker-levels" role="radiogroup" aria-label={props.t.picker.thinking} onKeyDown={move}>
          {shape.levels.map((level) => (
            <button
              key={level}
              type="button"
              role="radio"
              className="cl-tab"
              data-level={level}
              aria-checked={level === props.chosen}
              tabIndex={level === props.chosen ? 0 : -1}
              onClick={() => props.onChoose(level)}
            >
              <span className="picker-level-label" data-ghost={props.labelOf(level)}>
                {props.labelOf(level)}
              </span>
            </button>
          ))}
        </span>
      ) : (
        <span className="picker-strip-sentence">{shape.kind === "none" ? props.t.picker.noLevels : props.labelOf(shape.level)}</span>
      )}
    </div>
  );
}

/**
 * 触发键：[标] 跑的人 · 模型名 · 档，没有下拉箭头。只有模型名会被截；底栏窄到模型名要截到不足八个字时档先让位，
 * 跑的人的名字一直在
 */
function PickerTrigger(props: {
  active: boolean;
  tip: string;
  mark: React.ReactNode;
  parts: ReturnType<typeof triggerParts>;
  onClick: () => void;
  fallback: string;
}): React.ReactNode {
  const { parts } = props;
  const nameRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [fit, setFit] = useState<TriggerFit>({ hidden: false, at: 0 });
  const [least, setLeast] = useState<number | undefined>(undefined);
  const signature = triggerText(parts, true);
  useEffect(() => setFit({ hidden: false, at: 0 }), [signature]);
  useLayoutEffect(() => {
    const text = textRef.current;
    const bar = text?.closest(".composer-bottom-bar");
    if (text === null || text === undefined || bar === null || bar === undefined) return;
    const check = (): void => {
      const name = nameRef.current;
      const chip = text.closest("button");
      if (parts.runner !== null && chip !== null) {
        const style = getComputedStyle(chip);
        const lead = chip.firstElementChild !== null && !chip.firstElementChild.classList.contains("chip-label") ? chip.firstElementChild.getBoundingClientRect().width + parseFloat(style.columnGap || "0") : 0;
        const fixed = [...text.querySelectorAll<HTMLElement>(".picker-trigger-fixed")].reduce((sum, el) => sum + el.getBoundingClientRect().width, 0);
        const next = Math.ceil(parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + lead + fixed);
        setLeast((previous) => (previous === next ? previous : next));
      } else setLeast(undefined);
      const floorChars = (parts.model ?? "").slice(0, TRIGGER_NAME_FLOOR);
      const floor = name === null ? 0 : measureText(name, `${floorChars}…`);
      setFit((previous) => {
        const next = triggerFit(previous, {
          bar: bar.clientWidth,
          truncated: name !== null && name.scrollWidth > name.clientWidth + 0.5,
          name: name?.clientWidth ?? 0,
          floor: parts.model !== null && parts.model.length <= TRIGGER_NAME_FLOOR ? (name?.scrollWidth ?? 0) : floor,
          hasModel: parts.model !== null,
          overflow: text.scrollWidth > text.clientWidth + 0.5,
        });
        return next.hidden === previous.hidden && next.at === previous.at ? previous : next;
      });
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(bar);
    observer.observe(text);
    return () => observer.disconnect();
  }, [parts.model, signature]);
  const showLevel = parts.level !== null && !fit.hidden;
  const empty = parts.runner === null && parts.model === null;
  return (
    <Chip active={props.active} title={props.tip} onClick={props.onClick} leading={props.mark} className="chip-model picker-trigger" {...(least === undefined ? {} : { fixedWidth: least })}>
      <span ref={textRef} className="picker-trigger-text">
        {parts.runner !== null && <span className="picker-trigger-fixed">{parts.runner}</span>}
        {parts.runner !== null && parts.model !== null && <span className="picker-trigger-fixed">{" · "}</span>}
        {parts.model !== null && (
          <span ref={nameRef} className="picker-trigger-name">
            {parts.model}
          </span>
        )}
        {empty && <span className="picker-trigger-name">{props.fallback}</span>}
        {showLevel && <span className="picker-trigger-fixed picker-trigger-level">{` · ${parts.level ?? ""}`}</span>}
      </span>
    </Chip>
  );
}

let measureCanvas: HTMLCanvasElement | null = null;
function measureText(element: HTMLElement, text: string): number {
  measureCanvas ??= document.createElement("canvas");
  const context = measureCanvas.getContext("2d");
  if (context === null) return 0;
  const style = getComputedStyle(element);
  context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return context.measureText(text).width;
}
