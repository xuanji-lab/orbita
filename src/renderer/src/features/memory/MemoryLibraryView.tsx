import { useMemo, useState } from "react";
import {
  MEMORY_USER_TOKEN,
  type MemoryEntryType,
  type MemoryEntryView,
  type MemoryScopeSummary,
} from "@shared/memory";
import { Icon, type IconName } from "../../shell/Icon";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { FEATURE_ICON } from "../../shell/feature-icons.ts";
import { useT } from "../../locale.ts";
import { MEMORY_TYPE_ICON, MemoryEntryCard } from "./MemoryEntryCard";
import { VectorModelView } from "./VectorModelView";
import {
  filterMemoryEntries,
  groupMemoryEntries,
  manualDraftProblem,
  MEMORY_TYPE_ORDER,
  scopeNameOf,
  type MemoryNav,
  type MemorySourceFilter,
  type MemoryTypeFilter,
} from "./memory-view.ts";
import { mutateMemory, useMemoryEntries, useMemoryHistory, useMemoryScopes } from "./useMemory.ts";
import { HistoryImport } from "./HistoryImport";
import { historyActive } from "./history-view.ts";
import { useFeature } from "../../feature-switches.ts";
import "./memory.css";

/**
 * 记忆库：设置里的一个页签（2026-11-06 从右侧图标条挪进来）——
 * 范围 / 管理导航收在页内，内容面按导航位置画两种页：某个范围的条目、向量模型。没有「待你确认」页（2026-10-29
 * 用户：「我不想去确认记忆」）——agent 判断的结果直接生效，撤销在各条目卡上。
 * 不是 Markdown 文件视图（2026-10-29 用户裁决：不要 Proma 那种）。
 */
export function MemoryLibraryView(props: {
  /** 「回到原文」：退出记忆库、打开出处会话并滚到那一轮 */
  onJump: (view: MemoryEntryView) => void;
  /** 家务活模型的显示名；null = 没设置（向量模型页底部那一行） */
  choreLabel: string | null;
  onOpenGeneral: () => void;
}) {
  const t = useT();
  // 范围导航收进页面里（设置的左栏是设置导航）：宽时页内左右两栏，窄时上下（见 memory.css 的 @container mem）
  const [nav, setNav] = useState<MemoryNav>({ kind: "scope", token: "all" });
  const scopes = useMemoryScopes(true);
  const total = scopes.data?.reduce((sum, scope) => sum + scope.count, 0);
  return (
    <div className="scroll mem-lib" style={{ height: "100%", minHeight: 0 }}>
      <div className="mem-lib-grid">
        <nav className="mem-nav" aria-label={t.memory.title}>
          <span className="mem-nav-label">{t.memory.navScopes}</span>
          <NavItem
            icon="layers"
            label={t.memory.navAll}
            count={total}
            active={nav.kind === "scope" && nav.token === "all"}
            onClick={() => setNav({ kind: "scope", token: "all" })}
          />
          {(scopes.data ?? []).map((scope) => (
            <NavItem
              key={scope.token}
              icon={scope.kind === "user" ? "user" : scope.kind === "missing" ? "archive" : "folder"}
              label={scope.kind === "user" ? t.memory.scopeUser : scope.name}
              {...(scope.kind === "missing" ? { hint: t.memory.scopeMissingHint(scope.path ?? scope.name) } : {})}
              count={scope.count}
              active={nav.kind === "scope" && nav.token === scope.token}
              onClick={() => setNav({ kind: "scope", token: scope.token })}
            />
          ))}
          <span className="mem-nav-label mem-nav-manage">{t.memory.navManage}</span>
          <NavItem
            icon="cpu"
            label={t.memory.vector}
            active={nav.kind === "vector"}
            onClick={() => setNav({ kind: "vector" })}
          />
        </nav>
        <div className="mem-page">
          {nav.kind === "vector" ? (
            <VectorModelView choreLabel={props.choreLabel} onOpenGeneral={props.onOpenGeneral} />
          ) : (
            <ScopePage token={nav.token} scopes={scopes.data} onJump={props.onJump} />
          )}
        </div>
      </div>
    </div>
  );
}

function NavItem(props: {
  icon: IconName;
  label: string;
  count?: number | undefined;
  hint?: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="option-row mem-nav-item"
      aria-pressed={props.active}
      title={props.hint ?? props.label}
      onClick={props.onClick}
    >
      <Icon name={props.icon} size={14} strokeWidth={1.8} />
      <span className="mem-nav-name">{props.label}</span>
      {props.count !== undefined && <span className="mem-nav-count">{props.count}</span>}
    </button>
  );
}

function ScopePage(props: {
  token: string;
  scopes: readonly MemoryScopeSummary[] | null;
  onJump: (view: MemoryEntryView) => void;
}) {
  const t = useT();
  const entries = useMemoryEntries(props.token);
  const [type, setType] = useState<MemoryTypeFilter>("all");
  // 来源筛选（来自对话 / 对话里改正 / 手动）从页面上撤了（2026-10-30 收敛：三层筛选太多）；
  // filterMemoryEntries 的口径不变，这里恒「全部」
  const source: MemorySourceFilter = "all";
  const [showInactive, setShowInactive] = useState(false);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const history = useMemoryHistory(true);
  const memoryOn = useFeature("memory");
  const all = props.token === "all";
  const scope = all ? null : (props.scopes?.find((item) => item.token === props.token) ?? null);
  const items = entries.data?.items ?? null;
  const shown = useMemo(
    () => (items === null ? [] : filterMemoryEntries(items, { type, source, query })),
    [items, type, source, query],
  );
  // 在用的按类型分组；过时 / 停用的收进页底一个折叠，不和在用的混排
  const active = shown.filter((view) => (view.entry.status ?? "active") === "active");
  const inactive = shown.filter((view) => (view.entry.status ?? "active") !== "active");
  const groups = groupMemoryEntries(active);

  return (
    <>
      {/* 一行页头：标题 · 搜索 · 类型 · 添加（2026-10-30：原来标题行 + 说明 + 两行筛选，三层） */}
      <header className="mem-page-head">
        <h2 className="mem-page-title">
          {scope === null ? t.memory.allTitle : scopeNameOf(props.scopes, scope.token, t.memory.scopeUser)}
        </h2>
        <label className="mem-search">
          <Icon name="search" size={12} strokeWidth={1.8} />
          <input
            value={query}
            placeholder={t.memory.search}
            aria-label={t.memory.search}
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query !== "") {
                event.stopPropagation();
                setQuery("");
              }
            }}
          />
          {query !== "" && (
            <button type="button" className="mem-icon-btn" aria-label={t.memory.clearSearch} onClick={() => setQuery("")}>
              <Icon name="x" size={12} strokeWidth={1.8} />
            </button>
          )}
        </label>
        <div className="mem-seg" role="group" aria-label={t.memory.title}>
          <button type="button" aria-pressed={type === "all"} onClick={() => setType("all")}>
            {t.memory.filterAll}
          </button>
          {MEMORY_TYPE_ORDER.map((each) => (
            <button key={each} type="button" aria-pressed={type === each} onClick={() => setType(each)}>
              <Icon name={MEMORY_TYPE_ICON[each]} size={12} strokeWidth={1.8} />
              {t.memory.typeName(each)}
            </button>
          ))}
        </div>
        {memoryOn && (
          <button
            type="button"
            className="mem-btn"
            aria-pressed={historyOpen}
            onClick={() => setHistoryOpen((value) => !value)}
          >
            <Icon name="history" size={12} strokeWidth={1.8} />
            {t.memory.historyOpen}
          </button>
        )}
        <button type="button" className="mem-btn" onClick={() => setAdding((value) => !value)}>
          <Icon name="plus" size={12} strokeWidth={1.8} />
          {t.memory.add}
        </button>
      </header>

      {memoryOn && (historyOpen || historyActive(history)) && (
        <HistoryImport token={props.token} status={history} onClose={() => setHistoryOpen(false)} />
      )}

      {adding && (
        <ManualForm
          token={all ? MEMORY_USER_TOKEN : props.token}
          scopeName={all ? t.memory.scopeUser : scopeNameOf(props.scopes, props.token, t.memory.scopeUser)}
          onDone={() => setAdding(false)}
        />
      )}

      {entries.error !== null && items === null ? (
        <PanelEmpty tone="danger" className="mem-empty" exit={{ label: t.memory.retry, onClick: entries.reload }}>
          {t.memory.loadFailed}
        </PanelEmpty>
      ) : items === null ? (
        <PanelEmpty busy className="mem-empty">
          {t.common.loading}
        </PanelEmpty>
      ) : shown.length === 0 ? (
        <PanelEmpty
          icon={items.length === 0 ? FEATURE_ICON.memory : "search"}
          className="mem-empty"
          hint={items.length === 0 ? t.memory.emptyHint : undefined}
        >
          {items.length === 0 ? t.memory.empty : t.memory.noMatch}
        </PanelEmpty>
      ) : (
        <>
          {groups.map((group) => (
            <section key={group.type} className="mem-group">
              {/* 组头：图标 + 类型名 + 计数；类型说明放悬停（原来常驻一行灰字，每组都在） */}
              <header className="mem-group-head" title={t.memory.typeHint(group.type)}>
                <Icon name={MEMORY_TYPE_ICON[group.type]} size={14} strokeWidth={1.8} />
                <span className="mem-group-title">{t.memory.typeName(group.type)}</span>
                <span className="mem-group-count">{group.items.length}</span>
              </header>
              <ul className="mem-list">
                {group.items.map((view) => (
                  <MemoryEntryCard
                    key={view.entry.id}
                    view={view}
                    scopeName={all ? scopeNameOf(props.scopes, view.token, t.memory.scopeUser) : null}
                    showOrigin
                    showTypeIcon={false}
                    onJump={props.onJump}
                  />
                ))}
              </ul>
            </section>
          ))}
          {inactive.length > 0 && (
            <section className="mem-group">
              <button
                type="button"
                className="mem-fold"
                aria-expanded={showInactive}
                onClick={() => setShowInactive((value) => !value)}
              >
                <Icon name={showInactive ? "chevron-down" : "chevron-right"} size={12} strokeWidth={1.8} />
                {t.memory.inactiveFold(inactive.length)}
              </button>
              {showInactive && (
                <ul className="mem-list">
                  {inactive.map((view) => (
                    <MemoryEntryCard
                      key={view.entry.id}
                      view={view}
                      scopeName={all ? scopeNameOf(props.scopes, view.token, t.memory.scopeUser) : null}
                      showOrigin
                      onJump={props.onJump}
                    />
                  ))}
                </ul>
              )}
            </section>
          )}
        </>
      )}
    </>
  );
}

/** 手动添加：类型 + 一句话 + 理由（偏好 / 经验必填）。落在当前范围；「全部」下落在所有工作区层。 */
function ManualForm(props: { token: string; scopeName: string; onDone: () => void }) {
  const t = useT();
  const [type, setType] = useState<MemoryEntryType>("preference");
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (): Promise<void> => {
    const missing = manualDraftProblem({ type, text, reason });
    if (missing !== null) {
      setProblem(missing === "text" ? t.memory.manualTextMissing : t.memory.manualReasonMissing);
      return;
    }
    setBusy(true);
    setProblem(null);
    const outcome = await mutateMemory({
      op: "addManual",
      token: props.token,
      type,
      text: text.trim(),
      ...(reason.trim() !== "" ? { reason: reason.trim() } : {}),
    });
    setBusy(false);
    if (!outcome.ok) {
      setProblem(t.memory.failed(outcome.error));
      return;
    }
    props.onDone();
  };
  return (
    <div className="mem-form">
      <span className="mem-form-title">{t.memory.manualTitle}</span>
      <div className="mem-seg" role="group" aria-label={t.memory.manualTitle}>
        {MEMORY_TYPE_ORDER.map((each) => (
          <button key={each} type="button" aria-pressed={type === each} onClick={() => setType(each)}>
            <Icon name={MEMORY_TYPE_ICON[each]} size={12} strokeWidth={1.8} />
            {t.memory.typeOne(each)}
          </button>
        ))}
      </div>
      <textarea
        className="mem-edit"
        value={text}
        placeholder={t.memory.manualText}
        aria-label={t.memory.manualText}
        autoFocus
        onChange={(event) => setText(event.target.value)}
      />
      <input
        className="mem-input"
        value={reason}
        placeholder={type === "fact" ? t.memory.manualReasonOptional : t.memory.manualReason(type)}
        aria-label={type === "fact" ? t.memory.manualReasonOptional : t.memory.manualReason(type)}
        onChange={(event) => setReason(event.target.value)}
      />
      <span className="mem-edit-row">
        <span className="mem-page-hint">
          {t.memory.manualScope}
          {" "}
          {props.scopeName}
        </span>
        <span className="row-trailing mem-edit-row">
          <button type="button" className="mem-btn quiet" onClick={props.onDone}>
            {t.memory.cancel}
          </button>
          <button type="button" className="mem-btn primary" disabled={busy} onClick={() => void submit()}>
            {busy && <Icon name="loader-circle" size={12} spin />}
            {t.memory.save}
          </button>
        </span>
      </span>
      {problem !== null && <p className="mem-error">{problem}</p>}
    </div>
  );
}
