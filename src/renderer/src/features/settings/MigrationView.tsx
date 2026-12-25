import "./migration-view.css";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import type {
  ImportCustomRoot,
  ImportCustomRootInvalidReason,
  ImportDestination,
  ImportDetectResult,
  ImportGreetingCheckPlan,
  ImportGreetingUnavailable,
  ImportPlanItem,
  ImportRunReport,
  ImportScanReport,
  ImportSkillItem,
  ImportSkillMode,
  ImportSkillScope,
  ImportSourceId,
  ImportSourceProbe,
} from "@shared/import";
import { IMPORT_CUSTOM_ROOT_INVALID_CODE, IMPORT_GREETING_UNAVAILABLE_CODE } from "@shared/import";
import type { Workspace } from "@shared/workspace";
import type { ProviderDto } from "@shared/provider";
import type { ModelPair } from "@shared/settings";
import { api } from "../../api";
import { Icon, type IconName } from "../../shell/Icon";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { Menu, type MenuItem } from "../../shell/Menu";
import { PanelButton } from "../../shell/RightPanel";
import { AlertText, SettingGroup, SettingRow } from "./SettingRow";
import { SelectButton, Switch } from "./SettingControls";
import {
  DEFAULT_FILTERS,
  abbreviateHome,
  allRows,
  defaultSelection,
  destinationChoices,
  destinationLabel,
  destinationOptions,
  effectiveDestination,
  formatDay,
  groupName,
  groupSessions,
  dataRootCounts,
  sameDestination,
  selectedSourceFiles,
  summarize,
  type GroupedSessions,
  type RangeFilter,
  type SessionFilters,
  type SessionGroup,
  type SessionRow,
} from "./migration-groups.ts";
import {
  changeBadge,
  countLine,
  doneFacts,
  doneHeadline,
  footFacts,
  greetingSteps,
  headline,
  mixedSources,
  modelTip,
  pathGlyph,
  runningHeadline,
  sessionFacts,
  sourceStatus,
  stepLines,
  stepStates,
  duplicateSkips,
  unconvertibleSkips,
  type ChangeBadge,
  type FootFactKind,
  type GreetingStepsState,
  type PathGlyph,
  type SessionFact,
  type SessionFactKind,
  type SourceCounts,
  type StepId,
  type StepLine,
} from "./migration-page.ts";
import { Disclosure, Fact, MoreRow, StepMark, Tipped } from "./MigrationStep.tsx";
import { SkillsGroup } from "./MigrationSkills.tsx";
import { McpGroup } from "./MigrationMcp.tsx";
import { defaultMcpSelection, isSelectableMcp, mcpCountBySource, selectedMcpNames } from "./migration-mcp.ts";
import {
  countSelectedSkills,
  defaultSkillSelection,
  sameSkillScope,
  DEFAULT_SKILL_SCOPE,
  selectableSkills,
  selectedSkillDirs,
  skillCountBySource,
  skillScopeChoices,
} from "./migration-skills.ts";
import type { Messages } from "../../messages-en.ts";
import { useT } from "../../locale.ts";

/**
 * 设置 › Migration：把本机其他 agent 的会话、skills 与 MCP servers 迁进来。版式与通用 / 浏览器 /
 * 语音同一套两栏行（.set-page）：
 *
 *   步骤      五步各一行，一打开就全在：行名前一个状态记号（虚线圈 = 没轮到、带点的圈 = 当前、绿勾 = 做完），
 *            下面一句话——没轮到的写它要什么，当前步写眼前的选择、行尾挂这一步的控件，做完的写结果。
 *            导入键在第 5 行，不随下面的长列表滚走。
 *   来源      固定清单，每个来源一行：开关 = 读不读它；下面竖排列出会读的路径（这张清单就是隐私声明）。
 *            默认一个都不勾，勾了并点扫描才读；打开页面只跑 import:detect（只 stat）。扫描之后这一组收起，
 *            第 1 行的「显示来源」再展开。
 *   会话      筛选（时间、归档、数据目录）、「不导只打了招呼的」检查，然后按源侧文件夹分组：每组一行，
 *            去向菜单 + 开关；行名可展开到单条会话逐条取舍。再次导入时，已导入、源里又有新消息的会话
 *            单独成一组排在最前。列表之外的（被筛掉的、重复的、导不了的……）各一行，可展开看是哪些。
 *   技能      导入方式（复制 / 链接）一行；按源 skills 目录分组，每组一个可用范围 + 开关。
 *   MCP 服务  一个名字一行，导进来一律停用。
 *
 * 执行在主进程：按同样的来源重扫，再按勾选与去向落盘。
 */

type DetectState =
  | { kind: "loading" }
  | { kind: "ready"; result: ImportDetectResult }
  | { kind: "error"; message: string };

type ScanState =
  | { kind: "idle" }
  | { kind: "scanning" }
  /** scannedAt 固定住「现在」：时间筛选按扫描那一刻算，不随每次渲染漂 */
  | { kind: "ready"; report: ImportScanReport; sources: ImportSourceId[]; scannedAt: number }
  | { kind: "error"; message: string };

type RunState =
  | { kind: "idle" }
  | { kind: "running"; sessions: number; skills: number; mcp: number }
  | { kind: "done"; result: ImportRunReport }
  | { kind: "error"; message: string };

/** 展开的组里先列这么多条，其余收进「再显示 N 条」 */
const ROWS_BEFORE_MORE = 8;

/** 自定义路径支持的来源（= 有定位规格的那批；agent-skills 是单一共用目录，不支持） */
const CUSTOM_ROOT_SOURCES = [
  "proma",
  "claude-code",
  "kimi-code",
  "opencode",
  "reasonix",
  "zcode",
  "codex",
] as const satisfies readonly ImportCustomRoot["source"][];

/**
 * 主进程错误文本里的稳定码 → 添加失败原因；不认识的码返回 null（照原文显示）。
 * 用 indexOf 而不是 startsWith：Electron 会把 IPC 拒绝包成
 * "Error invoking remote method '…': Error: IMPORT_CUSTOM_ROOT_INVALID:not-found"，
 * 码不在开头而在中段
 */
function customRootInvalidOf(text: string): ImportCustomRootInvalidReason | null {
  const at = text.indexOf(IMPORT_CUSTOM_ROOT_INVALID_CODE);
  if (at < 0) return null;
  const reason = text.slice(at + IMPORT_CUSTOM_ROOT_INVALID_CODE.length).match(/^[a-z-]+/)?.[0] ?? "";
  return reason === "not-found" || reason === "no-data" || reason === "duplicate" ? reason : null;
}

function toggled<T>(set: ReadonlySet<T>, key: T): Set<T> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function MigrationView(props: {
  workspaces: readonly Workspace[];
  /** 全部厂商（含没填 key 的）——检查前置的状态每次按它现算 */
  providers: readonly ProviderDto[];
  /** 设置里的家务活模型（检查的前置与检查用的模型都取这份实时值） */
  choreModel: ModelPair | undefined;
  onImported: () => void;
  onOpenProviders: () => void;
  /** 招呼检查没选家务活模型时跳到通用设置（那里选，并高亮那一行） */
  onOpenGeneral: () => void;
}) {
  const t = useT();
  const [detect, setDetect] = useState<DetectState>({ kind: "loading" });
  const [ticked, setTicked] = useState<ReadonlySet<ImportSourceId>>(new Set());
  const [scan, setScan] = useState<ScanState>({ kind: "idle" });
  /** 扫描之后来源一组收起；第 1 行的「显示来源」再展开来改勾选 */
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [filters, setFilters] = useState<SessionFilters>(DEFAULT_FILTERS);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [overrides, setOverrides] = useState<ReadonlyMap<string | null, ImportDestination>>(new Map());
  const [expanded, setExpanded] = useState<ReadonlySet<string | null>>(new Set());
  const [showAll, setShowAll] = useState<ReadonlySet<string | null>>(new Set());
  /** 「有新消息」那一组默认展开：再次导入时用户要对照的就是它 */
  const [changedOpen, setChangedOpen] = useState(true);
  const [run, setRun] = useState<RunState>({ kind: "idle" });
  const [skillSelected, setSkillSelected] = useState<ReadonlySet<string>>(new Set());
  const [skillMode, setSkillMode] = useState<ImportSkillMode>("copy");
  const [skillScopes, setSkillScopes] = useState<ReadonlyMap<string, ImportSkillScope>>(new Map());
  const [skillExpanded, setSkillExpanded] = useState<ReadonlySet<string>>(new Set());
  const [skillShowAll, setSkillShowAll] = useState<ReadonlySet<string>>(new Set());
  const [mcpSelected, setMcpSelected] = useState<ReadonlySet<string>>(new Set());
  const [greetings, setGreetings] = useState<GreetingState>({ kind: "off" });

  /** first = 首次打开（出 loading 态）；之后的刷新（加 / 删自定义路径）保留旧结果，避免整页闪 */
  const loadDetect = useCallback((first: boolean) => {
    if (first) setDetect({ kind: "loading" });
    let cancelled = false;
    void api.import
      .detect()
      .then((result) => {
        if (!cancelled) setDetect({ kind: "ready", result });
      })
      .catch((cause: unknown) => {
        if (!cancelled) setDetect({ kind: "error", message: errorText(cause) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => loadDetect(true), [loadDetect]);

  /**
   * 自定义路径变了：路径清单与 found 状态要重探；上一次扫描是按旧清单扫的，
   * 「已导入 …」那句结果退场（与 touch() 同款纪律），重扫交给用户点重新扫描
   */
  const customRootsChanged = useCallback(() => {
    setRun((current) => (current.kind === "done" ? { kind: "idle" } : current));
    loadDetect(false);
  }, [loadDetect]);

  // 检查进行中也不能导：判中的还没从勾选里拿掉
  const busy = scan.kind === "scanning" || run.kind === "running" || greetings.kind === "checking";
  const home = detect.kind === "ready" ? detect.result.home : "";

  /** keepRun：执行完自动重扫时保住「已导入 …」那一句，列表刷新成还剩下的 */
  const startScan = useCallback((sources: ImportSourceId[], keepRun: boolean) => {
    setScan({ kind: "scanning" });
    if (!keepRun) setRun({ kind: "idle" });
    void api.import
      .scan({ sources })
      .then((report) => {
        setScan({ kind: "ready", report, sources, scannedAt: Date.now() });
        setSourcesOpen(false);
        setSelected(defaultSelection(report));
        setChangedOpen(true);
        setOverrides(new Map());
        setExpanded(new Set());
        setShowAll(new Set());
        setSkillSelected(defaultSkillSelection(report.skills));
        setSkillScopes(new Map());
        setSkillExpanded(new Set());
        setSkillShowAll(new Set());
        setMcpSelected(defaultMcpSelection(report.mcp));
      })
      .catch((cause: unknown) => setScan({ kind: "error", message: errorText(cause) }));
  }, []);

  const grouped = useMemo<GroupedSessions | null>(
    () =>
      scan.kind === "ready"
        ? groupSessions(scan.report, filters, scan.scannedAt, greetings.kind === "on" ? greetings.leaveOut : undefined)
        : null,
    [scan, filters, greetings],
  );
  const summary = useMemo(
    () => (grouped === null ? null : summarize(grouped, selected, overrides)),
    [grouped, selected, overrides],
  );
  /** 计划里的数据根，按来源分组：有任何一组（组内目录必 >1）就出「数据目录」那一行 */
  const rootGroups = useMemo(() => (scan.kind === "ready" ? dataRootCounts(scan.report) : []), [scan]);
  const rootTotal = rootGroups.reduce((sum, group) => sum + group.roots.length, 0);
  const shownRoots = rootGroups.reduce(
    (sum, group) => sum + group.roots.filter((entry) => !filters.excludedRoots.has(entry.root)).length,
    0,
  );
  const skillCount = scan.kind === "ready" ? countSelectedSkills(scan.report.skills, skillSelected) : 0;
  const mcpCount = scan.kind === "ready" ? selectedMcpNames(scan.report.mcp, mcpSelected).length : 0;
  const nothingTicked = summary === null || summary.sessions + summary.updates + skillCount + mcpCount === 0;

  const steps = stepStates({
    scanned: scan.kind === "ready",
    imported: run.kind === "done",
    hasSessions: grouped !== null && grouped.total > 0,
    hasSkills: scan.kind === "ready" && scan.report.skills.some((group) => selectableSkills(group).length > 0),
    hasMcp: scan.kind === "ready" && scan.report.mcp.some((item) => item.status === "new"),
  });

  // 任何改选择的动作都让「已导入 …」退场：那是上一次的结果，不是眼前这份勾选的
  const touch = useCallback(() => setRun((current) => (current.kind === "done" ? { kind: "idle" } : current)), []);

  /**
   * 「只随手发了一句」检查：打开才调模型（花的是用户的额度），关掉就把判中的放回列表。
   * 判的结果按 sourceFile 记，重扫之后仍然有效（执行完自动重扫时不用再花一次）。
   */
  const setGreetingCheck = (on: boolean): void => {
    touch();
    if (!on || scan.kind !== "ready") {
      setGreetings({ kind: "off" });
      return;
    }
    setGreetings({ kind: "checking" });
    void api.import
      .checkGreetings({ sources: scan.sources })
      .then((result) =>
        setGreetings((current) =>
          current.kind === "checking"
            ? {
                kind: "on",
                leaveOut: new Set(result.greetingOnly),
                checked: result.checked,
                asked: result.asked,
                model: result.model.modelId,
              }
            : current,
        ),
      )
      .catch((cause: unknown) =>
        setGreetings((current) => {
          if (current.kind !== "checking") return current;
          const message = errorText(cause);
          return { kind: "error", reason: greetingUnavailableOf(message), message };
        }),
      );
  };

  const setRows = (rows: readonly SessionRow[], on: boolean) => {
    touch();
    setSelected((current) => {
      const next = new Set(current);
      for (const row of rows) {
        if (on) next.add(row.item.sourceFile);
        else next.delete(row.item.sourceFile);
      }
      return next;
    });
  };

  const setSkills = (skills: readonly ImportSkillItem[], on: boolean) => {
    touch();
    setSkillSelected((current) => {
      const next = new Set(current);
      for (const skill of skills) {
        if (on) next.add(skill.dir);
        else next.delete(skill.dir);
      }
      return next;
    });
  };

  const setMcp = (names: readonly string[], on: boolean) => {
    touch();
    setMcpSelected((current) => {
      const next = new Set(current);
      for (const name of names) {
        if (on) next.add(name);
        else next.delete(name);
      }
      return next;
    });
  };

  const startRun = () => {
    if (scan.kind !== "ready" || grouped === null || summary === null || nothingTicked) return;
    const sources = scan.sources;
    setRun({
      kind: "running",
      sessions: summary.sessions + summary.updates + summary.subSessions,
      skills: skillCount,
      mcp: mcpCount,
    });
    void api.import
      .run({
        sources,
        sessions: selectedSourceFiles(grouped, selected),
        destinations: destinationChoices(grouped, overrides),
        skills: selectedSkillDirs(scan.report.skills, skillSelected),
        skillMode,
        skillScopes: skillScopeChoices(skillScopes),
        mcp: selectedMcpNames(scan.report.mcp, mcpSelected),
      })
      .then((result) => {
        setRun({ kind: "done", result });
        // 落了新会话 / 新工作区：主界面两张列表重读；本页重扫，剩下没导的留在列表里
        props.onImported();
        startScan(sources, true);
      })
      .catch((cause: unknown) => setRun({ kind: "error", message: errorText(cause) }));
  };

  const probes = detect.kind === "ready" ? detect.result.sources : [];
  const skillsBySource = useMemo(() => (scan.kind === "ready" ? skillCountBySource(scan.report.skills) : {}), [scan]);
  const mcpBySource = useMemo(() => (scan.kind === "ready" ? mcpCountBySource(scan.report.mcp) : {}), [scan]);
  const scannedCount = (id: ImportSourceId): SourceCounts | null => {
    if (scan.kind !== "ready" || !scan.sources.includes(id) || grouped === null) return null;
    return {
      sessions: grouped.totalBySource[id] ?? 0,
      skills: skillsBySource[id] ?? 0,
      mcp: mcpBySource[id] ?? 0,
    };
  };

  const listedRows = grouped === null ? [] : allRows(grouped);
  const pickedRows = listedRows.filter((row) => selected.has(row.item.sourceFile));
  const skillGroups = scan.kind === "ready" ? scan.report.skills.filter((group) => group.skills.length > 0) : [];
  const selectableSkillList = skillGroups.flatMap(selectableSkills);
  const mcpItems = scan.kind === "ready" ? scan.report.mcp : [];
  const selectableMcp = mcpItems.filter(isSelectableMcp).map((item) => item.name);
  const facts = scan.kind === "ready" && grouped !== null ? sessionFacts(scan.report, grouped, scan.scannedAt, t) : [];
  const scanReady = scan.kind === "ready";

  const lines = stepLines(
    {
      states: steps,
      detect: detect.kind === "error" ? { kind: "error", message: detect.message } : { kind: detect.kind },
      ticked: probes.filter((probe) => ticked.has(probe.id)).map((probe) => probe.id),
      scan:
        scan.kind === "ready"
          ? { kind: "ready", sources: scan.sources }
          : scan.kind === "error"
            ? { kind: "error", message: scan.message }
            : { kind: scan.kind },
      sessions:
        grouped === null ? null : { picked: pickedRows.length, total: listedRows.length, present: grouped.total },
      skills:
        scan.kind === "ready"
          ? { picked: skillCount, total: selectableSkillList.length, present: skillGroups.length }
          : null,
      mcp: scan.kind === "ready" ? { picked: mcpCount, total: selectableMcp.length, present: mcpItems.length } : null,
      run:
        run.kind === "running"
          ? { kind: "running", text: runningHeadline(run.sessions, run.skills, run.mcp, t) }
          : run.kind === "done"
            ? { kind: "done", text: doneHeadline(run.result, t) }
            : run,
      selection: summary === null ? "" : headline(summary.sessions, summary.updates, skillCount, mcpCount, t),
    },
    t,
  );

  /** 全选 / 全不选：三段各自的条目 */
  const toggleAll: Record<"sessions" | "skills" | "mcp", { all: boolean; set: (on: boolean) => void }> = {
    sessions: {
      all: listedRows.length > 0 && pickedRows.length === listedRows.length,
      set: (on) => setRows(listedRows, on),
    },
    skills: {
      all: selectableSkillList.length > 0 && selectableSkillList.every((skill) => skillSelected.has(skill.dir)),
      set: (on) => setSkills(selectableSkillList, on),
    },
    mcp: {
      all: selectableMcp.length > 0 && selectableMcp.every((name) => mcpSelected.has(name)),
      set: (on) => setMcp(selectableMcp, on),
    },
  };

  const canTickMore = probes.some((probe) => probe.found && !ticked.has(probe.id));
  const showSources = !scanReady || sourcesOpen;

  const control = (line: StepLine): React.ReactNode => {
    if (line.control === "scan") {
      return (
        <span className="set-inline">
          {canTickMore && (
            <PanelButton
              disabled={busy}
              onClick={() => setTicked(new Set(probes.filter((probe) => probe.found).map((probe) => probe.id)))}
            >
              {t.migration.tickAllFound}
            </PanelButton>
          )}
          <PanelButton
            disabled={busy || ticked.size === 0}
            title={ticked.size === 0 ? t.migration.tickToScan : undefined}
            onClick={() => startScan([...ticked], false)}
          >
            <Icon name={line.busy ? "loader-circle" : "search"} size={14} spin={line.busy} />
            {line.busy ? t.migration.scanning : t.migration.scan}
          </PanelButton>
        </span>
      );
    }
    if (line.control === "rescan") {
      return (
        <span className="set-inline">
          <PanelButton onClick={() => setSourcesOpen((open) => !open)}>
            {sourcesOpen ? t.migration.hideSources : t.migration.showSources}
          </PanelButton>
          <PanelButton disabled={busy || ticked.size === 0} onClick={() => startScan([...ticked], false)}>
            <Icon name="refresh-cw" size={14} />
            {t.migration.rescan}
          </PanelButton>
        </span>
      );
    }
    if (line.control === "toggle-all" && (line.id === "sessions" || line.id === "skills" || line.id === "mcp")) {
      const which = toggleAll[line.id];
      return (
        <PanelButton disabled={busy} onClick={() => which.set(!which.all)}>
          {which.all ? t.migration.clearAll : t.migration.selectAll}
        </PanelButton>
      );
    }
    if (line.control === "import") {
      return (
        <PanelButton disabled={busy || nothingTicked} onClick={startRun}>
          <Icon name={line.busy ? "loader-circle" : "download"} size={14} spin={line.busy} />
          {line.busy ? t.migration.importing : t.migration.import}
        </PanelButton>
      );
    }
    return null;
  };

  return (
    <div className="scroll" style={{ minHeight: 0, padding: "var(--space-6) var(--space-5)", scrollbarGutter: "stable" }}>
      <div className="set-page mg-page">
        <SettingGroup label={t.migration.stepsLabel}>
          {lines.map((line, index) => (
            <SettingRow
              key={line.id}
              className="mg-step"
              name={
                <>
                  <StepMark n={index + 1} state={line.state} />
                  {STEP_TITLE[line.id](t)}
                </>
              }
              info={
                <>
                  {line.danger ? <AlertText>{line.text}</AlertText> : <span>{line.text}</span>}
                  {line.id === "import" && (
                    <ImportFacts run={run} summary={summary} skills={skillCount} mcp={mcpCount} skillMode={skillMode} />
                  )}
                </>
              }
            >
              {control(line)}
            </SettingRow>
          ))}
        </SettingGroup>

        {showSources && detect.kind === "ready" && (
          <SourcesGroup
            probes={probes}
            home={home}
            ticked={ticked}
            customRoots={detect.result.customRoots}
            scanned={scan.kind === "ready" ? scan.sources : null}
            busy={busy}
            countOf={scannedCount}
            onToggle={(id) => setTicked((current) => toggled(current, id))}
            onCustomRootsChanged={customRootsChanged}
          />
        )}

        {scan.kind === "ready" && grouped !== null && (grouped.total > 0 || facts.length > 0) && (
          <SettingGroup label={t.migration.stepSessions}>
            {grouped.total > 0 && (
              <>
                <SettingRow name={t.migration.rangeRow}>
                  <Menu
                    items={(Object.keys(t.migration.ranges) as RangeFilter[]).map((range): MenuItem => ({
                      id: range,
                      label: t.migration.ranges[range],
                      checked: filters.range === range,
                      onSelect: () => {
                        touch();
                        setFilters((current) => ({ ...current, range }));
                      },
                    }))}
                    align="end"
                    panelMinWidth={140}
                    trigger={({ open, toggle }) => (
                      <SelectButton open={open} title={t.migration.rangeTip} onClick={toggle}>
                        {t.migration.ranges[filters.range]}
                      </SelectButton>
                    )}
                  />
                </SettingRow>
                <SettingRow name={t.migration.archivedRow}>
                  <Switch
                    label={t.migration.archivedRow}
                    checked={filters.includeArchived}
                    onChange={(includeArchived) => {
                      touch();
                      setFilters((current) => ({ ...current, includeArchived }));
                    }}
                  />
                </SettingRow>
                {rootGroups.length > 0 && (
                  <SettingRow name={t.migration.dataRootsRow} info={t.migration.dataRootsTip}>
                    <Menu
                      items={rootGroups.flatMap((group) => [
                        // 分组头 = 来源名；Menu 的 header 项不可选、不抢焦点
                        {
                          id: `source:${group.source}`,
                          label: t.migration.sources[group.source],
                          header: true,
                        },
                        ...group.roots.map((entry): MenuItem => ({
                          id: entry.root,
                          label: abbreviateHome(entry.root, home),
                          hint: t.migration.dataRootOnlyHere(entry.onlyHere),
                          checked: !filters.excludedRoots.has(entry.root),
                          // 多选：点一下切一个根，菜单不关
                          keepOpen: true,
                          onSelect: () => {
                            touch();
                            setFilters((current) => ({
                              ...current,
                              excludedRoots: toggled(current.excludedRoots, entry.root),
                            }));
                          },
                        })),
                      ])}
                      align="end"
                      trigger={({ open, toggle }) => (
                        <SelectButton open={open} onClick={toggle}>
                          {shownRoots === rootTotal
                            ? t.migration.dataRootsAll
                            : t.migration.dataRootsSome(shownRoots, rootTotal)}
                        </SelectButton>
                      )}
                    />
                  </SettingRow>
                )}
                {(grouped.groups.length > 0 || grouped.changed.length > 0) && (
                  <GreetingRow
                    plan={scan.report.greetingCheck}
                    state={greetings}
                    steps={greetingSteps(props.providers, props.choreModel)}
                    choreModel={props.choreModel}
                    disabled={run.kind === "running"}
                    onOpenProviders={props.onOpenProviders}
                    onOpenGeneral={props.onOpenGeneral}
                    onToggle={setGreetingCheck}
                  />
                )}
                {grouped.changed.length > 0 && (
                  <ChangedRows
                    rows={grouped.changed}
                    now={scan.scannedAt}
                    selected={selected}
                    expanded={changedOpen}
                    disabled={busy}
                    onToggleExpand={() => setChangedOpen((open) => !open)}
                    onSetRows={setRows}
                  />
                )}
                {grouped.groups.map((group) => (
                  <GroupRows
                    key={group.folder ?? ""}
                    group={group}
                    home={home}
                    now={scan.scannedAt}
                    workspaces={props.workspaces}
                    selected={selected}
                    destination={effectiveDestination(group, overrides)}
                    expanded={expanded.has(group.folder)}
                    showAll={showAll.has(group.folder)}
                    disabled={busy}
                    onToggleExpand={() => setExpanded((current) => toggled(current, group.folder))}
                    onShowAll={() => setShowAll((current) => toggled(current, group.folder))}
                    onSetRows={setRows}
                    onDestination={(destination) => {
                      touch();
                      setOverrides((current) => {
                        const next = new Map(current);
                        if (sameDestination(destination, group.defaultDestination)) next.delete(group.folder);
                        else next.set(group.folder, destination);
                        return next;
                      });
                    }}
                  />
                ))}
              </>
            )}
            <SessionFactRows
              facts={facts}
              report={scan.report}
              home={home}
              leftOut={
                greetings.kind === "on" ? scan.report.plan.filter((item) => greetings.leaveOut.has(item.sourceFile)) : []
              }
              onKeep={(sourceFile) => {
                touch();
                setGreetings((current) => {
                  if (current.kind !== "on") return current;
                  const leaveOut = new Set(current.leaveOut);
                  leaveOut.delete(sourceFile);
                  return { ...current, leaveOut };
                });
              }}
            />
          </SettingGroup>
        )}

        {scan.kind === "ready" && (
          <SkillsGroup
            groups={skillGroups}
            home={home}
            workspaces={props.workspaces}
            selected={skillSelected}
            mode={skillMode}
            scopes={skillScopes}
            expanded={skillExpanded}
            showAll={skillShowAll}
            disabled={busy}
            onMode={(mode) => {
              touch();
              setSkillMode(mode);
            }}
            onSet={setSkills}
            onScope={(dir, scope) => {
              touch();
              setSkillScopes((current) => {
                const next = new Map(current);
                if (sameSkillScope(scope, DEFAULT_SKILL_SCOPE)) next.delete(dir);
                else next.set(dir, scope);
                return next;
              });
            }}
            onToggleExpand={(dir) => setSkillExpanded((current) => toggled(current, dir))}
            onShowAll={(dir) => setSkillShowAll((current) => toggled(current, dir))}
          />
        )}

        {scan.kind === "ready" && (
          <McpGroup items={mcpItems} home={home} selected={mcpSelected} disabled={busy} onSet={setMcp} />
        )}
      </div>
    </div>
  );
}

const STEP_TITLE: Record<StepId, (t: Messages) => string> = {
  sources: (t) => t.migration.stepSources,
  sessions: (t) => t.migration.stepSessions,
  skills: (t) => t.migration.stepSkills,
  mcp: (t) => t.migration.stepMcp,
  import: (t) => t.migration.import,
};

// ---------------------------------------------------------------------------
// 来源
// ---------------------------------------------------------------------------

const PATH_ICON: Record<PathGlyph, IconName> = { json: "file-json-2", file: "file", folder: "folder" };

function SourcesGroup(props: {
  probes: readonly ImportSourceProbe[];
  home: string;
  ticked: ReadonlySet<ImportSourceId>;
  /** 已添加的自定义来源路径（detect 随行带回） */
  customRoots: readonly ImportCustomRoot[];
  /** 上一次扫描用的来源；还没扫出结果为 null */
  scanned: readonly ImportSourceId[] | null;
  busy: boolean;
  countOf: (id: ImportSourceId) => SourceCounts | null;
  onToggle: (id: ImportSourceId) => void;
  /** 添加 / 删除自定义路径之后：重探（刷新路径清单与 found 状态） */
  onCustomRootsChanged: () => void;
}) {
  const t = useT();
  return (
    <SettingGroup label={t.migration.stepSources}>
      {/* 隐私声明常驻、不进悬停：它和每一行下面的路径清单一起，说清扫描读什么、还碰什么 */}
      <p className="set-row-desc mg-note">
        {t.migration.pathsNote} {t.migration.readOnlyTip}
      </p>
      {props.probes.map((probe) => (
        <SourceRow
          key={probe.id}
          probe={probe}
          home={props.home}
          checked={props.ticked.has(probe.id)}
          disabled={props.busy || !probe.found}
          scanReady={props.scanned !== null}
          counts={props.countOf(probe.id)}
          onToggle={() => props.onToggle(probe.id)}
        />
      ))}
      <CustomRoots
        roots={props.customRoots}
        home={props.home}
        disabled={props.busy}
        onChanged={props.onCustomRootsChanged}
      />
    </SettingGroup>
  );
}

function SourceRow(props: {
  probe: ImportSourceProbe;
  home: string;
  checked: boolean;
  disabled: boolean;
  scanReady: boolean;
  /** 扫过的来源给出能导的会话 / skill / MCP 数；没扫过为 null */
  counts: SourceCounts | null;
  onToggle: () => void;
}) {
  const t = useT();
  const { probe } = props;
  const label = t.migration.sources[probe.id];
  const status = sourceStatus(probe, props.checked, props.scanReady, props.counts);
  let statusText: React.ReactNode;
  if (status.kind === "not-found") statusText = t.migration.notFound;
  else if (status.kind === "found")
    statusText = (
      <Tipped className="mg-tipped" tip={t.migration.foundTip}>
        {t.migration.found}
      </Tipped>
    );
  else if (status.kind === "not-scanned") statusText = t.migration.notScanned;
  else statusText = countLine(status.counts, t) === "" ? t.migration.nothingNew : countLine(status.counts, t);
  return (
    <SettingRow
      name={label}
      info={
        <>
          <span>
            {t.migration.kinds[probe.kind]} · {statusText}
          </span>
          {/* 路径清单竖排、常驻：这就是隐私声明，不收进悬停 */}
          <span className="mg-paths" role="list" aria-label={t.migration.pathsReadFor(label)}>
            {probe.paths.map((path) => (
              <span key={path} className="mg-path" role="listitem" title={path}>
                <Icon name={PATH_ICON[pathGlyph(path)]} size={12} strokeWidth={1.8} />
                <span>{abbreviateHome(path, props.home)}</span>
              </span>
            ))}
          </span>
        </>
      }
    >
      <Switch label={label} checked={props.checked} disabled={props.disabled} onChange={props.onToggle} />
    </SettingRow>
  );
}

/** 自定义路径的添加 / 删除状态：null = 没在报错 */
type CustomRootError = { reason: ImportCustomRootInvalidReason | null; message: string };

/**
 * 来源一组里的自定义路径：自动定位漏掉的散落历史目录（备份、改过名的旧目录），
 * 用户选来源、粘路径（或开目录选择框），经该来源 validate 检查后加进扫描清单——与
 * 自动定位到的目录并列出现在路径清单里（隐私声明同样覆盖它）。每个已添加的目录一行，行尾可移除。
 */
function CustomRoots(props: {
  roots: readonly ImportCustomRoot[];
  home: string;
  disabled: boolean;
  /** 添加 / 移除之后：重探（父组件刷新 detect） */
  onChanged: () => void;
}) {
  const t = useT();
  const [source, setSource] = useState<ImportCustomRoot["source"]>("proma");
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<CustomRootError | null>(null);
  const locked = props.disabled || busy;

  const add = (): void => {
    const dir = path.trim();
    if (dir === "" || locked) return;
    setBusy(true);
    setError(null);
    void api.import
      .addCustomRoot({ source, dir })
      .then(() => {
        setPath("");
        props.onChanged();
      })
      .catch((cause: unknown) => {
        const message = errorText(cause);
        setError({ reason: customRootInvalidOf(message), message });
      })
      .finally(() => setBusy(false));
  };

  const remove = (root: ImportCustomRoot): void => {
    if (locked) return;
    setBusy(true);
    setError(null);
    void api.import
      .removeCustomRoot({ source: root.source, dir: root.dir })
      .then(props.onChanged)
      .catch((cause: unknown) => setError({ reason: null, message: errorText(cause) }))
      .finally(() => setBusy(false));
  };

  const pick = (): void => {
    if (locked) return;
    // 取消返回 null：不动已粘的路径
    void api.import.pickDirectory().then((picked) => {
      if (picked !== null) setPath(picked);
    });
  };

  return (
    <>
      {props.roots.map((root) => (
        <SettingRow
          key={`${root.source}:${root.dir}`}
          name={t.migration.customRootsAddedFor(t.migration.sources[root.source])}
          info={<span className="mg-wrap">{abbreviateHome(root.dir, props.home)}</span>}
        >
          <PanelButton title={t.migration.customRootsRemoveTip} disabled={locked} onClick={() => remove(root)}>
            {t.migration.customRootsRemove}
          </PanelButton>
        </SettingRow>
      ))}
      <SettingRow
        name={t.migration.customRootsTitle}
        info={t.migration.customRootsNote}
        note={
          error !== null && (
            <span className="set-row-desc">
              <AlertText>
                {error.reason !== null
                  ? t.migration.customRootsInvalid[error.reason]
                  : `${t.migration.customRootsAddFailed} ${error.message}`}
              </AlertText>
            </span>
          )
        }
        below={
          <form
            className="mg-add"
            onSubmit={(event) => {
              event.preventDefault();
              add();
            }}
          >
            <input
              className="text-field mg-add-field"
              aria-label={t.migration.customRootsPathLabel}
              spellCheck={false}
              placeholder={t.migration.customRootsPathPlaceholder}
              value={path}
              disabled={locked}
              onChange={(event) => setPath(event.target.value)}
            />
            <PanelButton disabled={locked} onClick={pick}>
              <Icon name="folder-open" size={14} />
              {t.migration.customRootsBrowse}
            </PanelButton>
            <PanelButton
              disabled={locked || path.trim() === ""}
              title={path.trim() === "" ? t.migration.customRootsPathPlaceholder : undefined}
              onClick={add}
            >
              <Icon name={busy ? "loader-circle" : "plus"} size={14} spin={busy} />
              {busy ? t.migration.customRootsAdding : t.migration.customRootsAdd}
            </PanelButton>
          </form>
        }
      >
        <Menu
          items={CUSTOM_ROOT_SOURCES.map((id): MenuItem => ({
            id,
            label: t.migration.sources[id],
            checked: id === source,
            onSelect: () => setSource(id),
          }))}
          align="end"
          trigger={({ open, toggle }) => (
            <SelectButton open={open} disabled={locked} title={t.migration.customRootsSourceLabel} onClick={toggle}>
              {t.migration.sources[source]}
            </SelectButton>
          )}
        />
      </SettingRow>
    </>
  );
}

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

function sourceBreakdown(bySource: Partial<Record<ImportSourceId, number>>, t: Messages): string {
  return (Object.entries(bySource) as [ImportSourceId, number][])
    .map(([source, count]) => `${t.migration.sources[source]} ${count}`)
    .join(" · ");
}

/**
 * 已导入、源里又有新消息的会话。没有去向菜单：追加的留在原会话里，另导的一份放在
 * 原会话旁边——两者的落点都由既有的那条会话定，说明里写「同一个会话」，整句进悬停。
 */
function ChangedRows(props: {
  rows: readonly SessionRow[];
  now: number;
  selected: ReadonlySet<string>;
  expanded: boolean;
  disabled: boolean;
  onToggleExpand: () => void;
  onSetRows: (rows: readonly SessionRow[], on: boolean) => void;
}) {
  const t = useT();
  const picked = props.rows.filter((row) => props.selected.has(row.item.sourceFile)).length;
  const all = picked === props.rows.length;
  const bySource: Partial<Record<ImportSourceId, number>> = {};
  for (const row of props.rows) bySource[row.item.source] = (bySource[row.item.source] ?? 0) + 1;
  const showSource = mixedSources(props.rows.map((row) => row.item));
  return (
    <>
      <SettingRow
        name={<Disclosure label={t.migration.updatedSinceImport} expanded={props.expanded} onToggle={props.onToggleExpand} />}
        info={
          <span className="mg-facts">
            <span>{sourceBreakdown(bySource, t)}</span>
            <span>{t.migration.groupPicked(picked, props.rows.length)}</span>
            <Tipped className="mg-tipped" tip={t.migration.sameSessionTip} focusable>
              {t.migration.sameSession}
            </Tipped>
          </span>
        }
      >
        <Switch
          label={t.migration.changedLabel}
          checked={picked > 0}
          disabled={props.disabled}
          onChange={() => props.onSetRows(props.rows, !all)}
        />
      </SettingRow>
      {props.expanded &&
        props.rows.map((row) => (
          <SessionLine
            key={row.item.sourceFile}
            row={row}
            now={props.now}
            showSource={showSource}
            checked={props.selected.has(row.item.sourceFile)}
            disabled={props.disabled}
            onToggle={(on) => props.onSetRows([row], on)}
          />
        ))}
    </>
  );
}

function GroupRows(props: {
  group: SessionGroup;
  home: string;
  now: number;
  workspaces: readonly Workspace[];
  selected: ReadonlySet<string>;
  destination: ImportDestination;
  expanded: boolean;
  showAll: boolean;
  disabled: boolean;
  onToggleExpand: () => void;
  onShowAll: () => void;
  onSetRows: (rows: readonly SessionRow[], on: boolean) => void;
  onDestination: (destination: ImportDestination) => void;
}) {
  const t = useT();
  const { group } = props;
  const picked = group.rows.filter((row) => props.selected.has(row.item.sourceFile)).length;
  const all = picked === group.rows.length;
  const subSessions = group.rows.reduce((sum, row) => sum + row.subSessions, 0);
  const destinationItems: MenuItem[] = destinationOptions(group, props.workspaces, t).map((option, index): MenuItem => ({
    id: `${index}`,
    label: option.label,
    ...(option.hint === undefined ? null : { hint: option.hint }),
    icon: option.destination.kind === "new-workspace" ? "folder-plus" : option.destination.kind === "tasks" ? "list" : "folder",
    checked: sameDestination(option.destination, props.destination),
    onSelect: () => props.onDestination(option.destination),
  }));
  const visibleRows = props.showAll ? group.rows : group.rows.slice(0, ROWS_BEFORE_MORE);
  const showSource = Object.keys(group.bySource).length > 1;
  const name = groupName(group.folder, t);

  return (
    <>
      <SettingRow
        name={<Disclosure label={name} expanded={props.expanded} onToggle={props.onToggleExpand} />}
        info={
          <span className="mg-facts">
            {group.folder !== null && (
              <span className="mg-wrap" title={group.folder}>
                {abbreviateHome(group.folder, props.home)}
              </span>
            )}
            <span>{sourceBreakdown(group.bySource, t)}</span>
            <span>{t.migration.groupPicked(picked, group.rows.length)}</span>
            {subSessions > 0 && (
              <Tipped className="mg-tipped" tip={t.migration.subSessionsComeWithParents}>
                {t.migration.subSessionCount(subSessions)}
              </Tipped>
            )}
          </span>
        }
      >
        <span className="set-inline">
          <Menu
            items={destinationItems}
            align="end"
            panelMinWidth={200}
            trigger={({ open, toggle }) => (
              <SelectButton open={open} disabled={props.disabled} title={t.migration.destinationTip} onClick={toggle}>
                {destinationLabel(props.destination, props.workspaces, t)}
              </SelectButton>
            )}
          />
          <Switch
            label={t.migration.importSessionsFrom(name)}
            checked={picked > 0}
            disabled={props.disabled}
            onChange={() => props.onSetRows(group.rows, !all)}
          />
        </span>
      </SettingRow>
      {props.expanded &&
        visibleRows.map((row) => (
          <SessionLine
            key={row.item.sourceFile}
            row={row}
            now={props.now}
            showSource={showSource}
            checked={props.selected.has(row.item.sourceFile)}
            disabled={props.disabled}
            onToggle={(on) => props.onSetRows([row], on)}
          />
        ))}
      {props.expanded && group.rows.length > ROWS_BEFORE_MORE && (
        <MoreRow hidden={group.rows.length - ROWS_BEFORE_MORE} showAll={props.showAll} onClick={props.onShowAll} />
      )}
    </>
  );
}

const BADGE_ICON: Record<ChangeBadge["kind"], IconName> = {
  updated: "message-square",
  diverged: "git-branch",
  deleted: "trash-2",
};

function SessionLine(props: {
  row: SessionRow;
  now: number;
  /** 组里不止一个来源时写出本条的来源 */
  showSource: boolean;
  checked: boolean;
  disabled: boolean;
  onToggle: (on: boolean) => void;
}) {
  const t = useT();
  const { item, subSessions } = props.row;
  const badge = changeBadge(item, t);
  return (
    <SettingRow
      className="mg-kid"
      name={
        <span className="mg-title" title={item.title}>
          {item.title}
        </span>
      }
      info={
        <span className="mg-facts">
          <span>{formatDay(item.updatedAt, props.now)}</span>
          {props.showSource && <span>{t.migration.sources[item.source]}</span>}
          {badge !== null && (
            <Fact icon={BADGE_ICON[badge.kind]} tip={badge.tip}>
              {badge.text}
            </Fact>
          )}
          {item.archived && (
            <Fact icon="archive" tip={t.migration.archivedIn(t.migration.sources[item.source])}>
              {t.migration.archived}
            </Fact>
          )}
          {subSessions > 0 && (
            <Tipped className="mg-tipped" tip={t.migration.subSessionsComeWithIt}>
              {t.migration.subSessionCount(subSessions)}
            </Tipped>
          )}
          <Tipped className="mg-tipped" tip={modelTip(t)}>
            {item.importedModel ?? t.migration.unknownModel}
          </Tipped>
        </span>
      }
    >
      <Switch label={item.title} checked={props.checked} disabled={props.disabled} onChange={props.onToggle} />
    </SettingRow>
  );
}

/** 「只随手发了一句」检查的状态：没开 / 在问模型 / 判完（判中的不列、不导）/ 失败 */
type GreetingState =
  | { kind: "off" }
  | { kind: "checking" }
  | { kind: "on"; leaveOut: ReadonlySet<string>; checked: number; asked: number; model: string }
  /** reason 非空 = 主进程抛的稳定错误码（模型不可用），按码翻文案 */
  | { kind: "error"; reason: ImportGreetingUnavailable | null; message: string };

/** 主进程错误文本里的稳定码 → 不可用原因；不认识的码返回 null（照原文显示） */
function greetingUnavailableOf(text: string): ImportGreetingUnavailable | null {
  if (!text.startsWith(IMPORT_GREETING_UNAVAILABLE_CODE)) return null;
  const reason = text.slice(IMPORT_GREETING_UNAVAILABLE_CODE.length);
  return reason === "no-provider" || reason === "no-chore-model" ? reason : null;
}

/**
 * 「不导只打了招呼的会话」一行。前置（配置服务商 → 选家务活模型）**每次渲染按当下的服务商与设置
 * 现算**（migration-page.ts 的 greetingSteps），不吃扫描报告的旧值——用户从别处配完回来要立刻看到
 * （wafo 2026-09-28：直接在迁移页可视化地告诉用户，你需要跳转两次）。
 * 前置没齐时行尾是去那一步的按钮（先服务商、再家务活模型），说明写还差什么；齐了行尾是开关，
 * 说明写用的是哪个模型。
 */
function GreetingRow(props: {
  plan: ImportGreetingCheckPlan;
  state: GreetingState;
  steps: GreetingStepsState;
  choreModel: ModelPair | undefined;
  disabled: boolean;
  onOpenProviders: () => void;
  onOpenGeneral: () => void;
  onToggle: (on: boolean) => void;
}) {
  const t = useT();
  const { plan, state, steps } = props;
  const ready = steps.provider && steps.chore;
  const sessions = t.migration.sessions(plan.candidates);
  // 显示的模型取实时设置（steps.chore 为真时必有值），不取扫描报告里的旧值
  const modelId = steps.chore ? props.choreModel?.modelId ?? null : null;
  let sub: React.ReactNode;
  if (state.kind === "checking") {
    sub = (
      <span className="mg-facts">
        <span className="mg-fact">
          <Icon name="loader-circle" size={12} spin />
          {t.migration.greetingAsking(modelId ?? t.migration.theModel, sessions)}
        </span>
      </span>
    );
  } else if (state.kind === "on") {
    sub = t.migration.greetingResult(state.checked, state.asked, state.model, state.leaveOut.size);
  } else if (state.kind === "error" && state.reason !== null) {
    // 主进程抛的稳定错误码（模型在扫描与点击之间被删）：按码翻文案，不念英文原文
    sub = (
      <AlertText>
        {state.reason === "no-provider" ? t.migration.greetingNeedsProvider : t.migration.greetingPickChore}
      </AlertText>
    );
  } else if (state.kind === "error") {
    sub = (
      <AlertText>
        {t.migration.greetingFailed} {state.message}
      </AlertText>
    );
  } else if (!steps.provider) {
    sub = t.migration.greetingNeedsBoth;
  } else if (!steps.chore) {
    sub = t.migration.greetingNeedsChore;
  } else if (plan.candidates === 0) {
    sub = t.migration.greetingNothing;
  } else {
    sub = t.migration.greetingUsesChore(sessions, modelId ?? t.migration.theModel);
  }
  let action: React.ReactNode;
  if (!steps.provider) {
    action = (
      <PanelButton onClick={props.onOpenProviders}>
        {t.migration.greetingStepProvider}
        <Icon name="arrow-right" size={14} />
      </PanelButton>
    );
  } else if (!steps.chore) {
    action = (
      <PanelButton onClick={props.onOpenGeneral}>
        {t.migration.greetingStepChore}
        <Icon name="arrow-right" size={14} />
      </PanelButton>
    );
  } else {
    action = (
      <Switch
        label={t.migration.greetingTitle}
        checked={state.kind === "checking" || state.kind === "on"}
        disabled={props.disabled || !ready || state.kind === "checking"}
        onChange={props.onToggle}
      />
    );
  }
  return (
    <SettingRow name={t.migration.greetingTitle} info={sub}>
      {action}
    </SettingRow>
  );
}

const FACT_ICON: Record<SessionFactKind, IconName> = {
  hidden: "eye-off",
  greeting: "message-square-dashed",
  duplicate: "copy",
  orphaned: FEATURE_ICON.subsessions,
  already: "circle-check",
  cannot: "circle-off",
};

type DetailKind = "cannot" | "greeting" | "duplicate";

/**
 * 列表之外的会话（被筛掉的、只打了招呼的、重复的、单列的子会话、已导入的、导不了的）：
 * 每类一行，名字是数 + 短语，说明是整句；能逐条看的行尾一个「查看 / 详情」，展开后每条一行。
 */
function SessionFactRows(props: {
  facts: readonly SessionFact[];
  report: ImportScanReport;
  /** 重复项的「留下哪一份」路径缩成 ~ */
  home: string;
  /** 「只随手发了一句」检查判中、不列的会话（逐条列出，可以单条放回） */
  leftOut: readonly ImportPlanItem[];
  onKeep: (sourceFile: string) => void;
}) {
  const t = useT();
  const [details, setDetails] = useState<DetailKind | null>(null);
  const unconvertible = unconvertibleSkips(props.report);
  const duplicates = duplicateSkips(props.report);
  const toggle = (which: DetailKind): void => setDetails((open) => (open === which ? null : which));
  const detailOf = (kind: SessionFactKind): { which: DetailKind; label: string } | null => {
    if (kind === "cannot" && unconvertible.length > 0) return { which: "cannot", label: t.migration.details };
    if (kind === "greeting" && props.leftOut.length > 0) return { which: "greeting", label: t.migration.review };
    if (kind === "duplicate") return { which: "duplicate", label: t.migration.review };
    return null;
  };
  return (
    <>
      {props.facts.map((fact) => {
        const detail = detailOf(fact.kind);
        const open = detail !== null && details === detail.which;
        return (
          <Fragment key={fact.kind}>
            <SettingRow
              name={
                <>
                  <Icon name={FACT_ICON[fact.kind]} size={14} strokeWidth={1.8} className="mg-fact-icon" />
                  {`${fact.count} ${fact.label}`}
                </>
              }
              info={fact.tip}
            >
              {detail !== null && (
                <PanelButton onClick={() => toggle(detail.which)}>
                  {open ? t.migration.hide : detail.label}
                </PanelButton>
              )}
            </SettingRow>
            {open && detail.which === "greeting" &&
              props.leftOut.map((item) => (
                <SettingRow key={item.sourceFile} className="mg-kid" name={<span className="mg-title">{item.title}</span>} info={t.migration.sources[item.source]}>
                  <PanelButton onClick={() => props.onKeep(item.sourceFile)}>{t.migration.keep}</PanelButton>
                </SettingRow>
              ))}
            {open && detail.which === "duplicate" && (
              <>
                {duplicates.slice(0, 30).map((skip, index) => (
                  // 同一个会话 id 可能有好几份重复（几个数据根各一份），id 不唯一
                  <SettingRow
                    key={`${skip.sourceId}-${index}`}
                    className="mg-kid"
                    name={<span className="mg-title">{skip.title ?? skip.sourceId}</span>}
                    info={skip.detail === undefined ? undefined : t.migration.duplicateKept(abbreviateHome(skip.detail, props.home))}
                  >
                    {null}
                  </SettingRow>
                ))}
                {duplicates.length > 30 && <p className="set-row-desc mg-note mg-kid">{t.migration.andMore(duplicates.length - 30)}</p>}
              </>
            )}
            {open && detail.which === "cannot" && (
              <>
                {unconvertible.slice(0, 30).map((skip) => (
                  <SettingRow
                    key={skip.sourceId}
                    className="mg-kid"
                    name={<span className="mg-title">{skip.title ?? skip.sourceId}</span>}
                    info={`${t.migration.skipReasons[skip.reason]}${skip.detail === undefined ? "" : ` · ${skip.detail}`}`}
                  >
                    {null}
                  </SettingRow>
                ))}
                {unconvertible.length > 30 && (
                  <p className="set-row-desc mg-note mg-kid">{t.migration.andMore(unconvertible.length - 30)}</p>
                )}
              </>
            )}
          </Fragment>
        );
      })}
    </>
  );
}

// ---------------------------------------------------------------------------
// 导入（第 5 行的说明里跟着的事实）
// ---------------------------------------------------------------------------

const FOOT_ICON: Record<FootFactKind, IconName> = {
  sub: FEATURE_ICON.subsessions,
  workspaces: "folder-plus",
  bytes: "hard-drive",
  skills: "book-open",
  mcp: "power",
};

function ImportFacts(props: {
  run: RunState;
  summary: ReturnType<typeof summarize> | null;
  /** 勾选的 skill 数 */
  skills: number;
  /** 勾选的 MCP server 数 */
  mcp: number;
  skillMode: ImportSkillMode;
}) {
  const t = useT();
  const { run, summary } = props;
  if (run.kind === "running") {
    return (
      <span className="mg-facts">
        <Fact icon="hard-drive" tip={t.migration.copyingTip}>
          {t.migration.copying}
        </Fact>
      </span>
    );
  }
  if (run.kind === "done") {
    const facts = doneFacts(run.result, t);
    if (facts.length === 0) return null;
    return (
      <span className="mg-facts" role="status">
        {facts.map((fact, index) => (
          <Fact
            key={index}
            icon={fact.kind === "sidebar" ? "panel-left" : "triangle-alert"}
            tone={fact.kind === "failed" ? "danger" : undefined}
            tip={fact.tip}
          >
            {fact.text}
          </Fact>
        ))}
      </span>
    );
  }
  if (run.kind === "error" || summary === null) return null;
  const facts = footFacts(summary, props.skills, props.skillMode, props.mcp, t);
  if (facts.length === 0) return null;
  return (
    <span className="mg-facts">
      {facts.map((fact) => (
        <Fact key={fact.kind} icon={FOOT_ICON[fact.kind]} tip={fact.tip}>
          {fact.text}
        </Fact>
      ))}
    </span>
  );
}
