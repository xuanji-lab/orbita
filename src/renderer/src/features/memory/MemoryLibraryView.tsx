import { useMemo, useState } from "react";
import {
  MEMORY_USER_TOKEN,
  type MemoryEntryType,
  type MemoryEntryView,
  type MemoryScopeSummary,
} from "@shared/memory";
import { Icon } from "../../shell/Icon";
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
  type MemorySourceFilter,
  type MemoryTypeFilter,
} from "./memory-view.ts";
import { mutateMemory, useMemoryEntries, useMemoryHistory, useMemoryScopes } from "./useMemory.ts";
import { HistoryImport } from "./HistoryImport";
import { historyActive } from "./history-view.ts";
import { WallButton, WallFilter, WallGroupHead, WallSearch, WallToolbar } from "../settings/WallToolbar";
import { memoryScopeOptions, type WallFilterOption } from "../settings/wall-toolbar.ts";
import "./memory.css";

/**
 * 记忆库：设置里的一个页签（2026-11-06 从右侧图标条挪进来）——设置里卡片墙一类页签的同一个外壳：
 * 顶上一条工具条（搜索 · 范围 · 类型 · 从历史生成 · 手动添加 · 向量模型），下面按类型分组的条目行。
 * 条目是一句话、没有图标与状态，所以是行不是卡；行的量度与设置行（.set-row）相同。
 * 没有「待你确认」页（2026-10-29 用户：「我不想去确认记忆」）——agent 判断的结果直接生效，撤销在各条目卡上。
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
  const [vector, setVector] = useState(false);
  const [token, setToken] = useState("all");
  const [type, setType] = useState<MemoryTypeFilter>("all");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const scopes = useMemoryScopes(true);
  // 向量模型是「管理」页：看着它时再去搜、去筛、去添加，要的是条目——回到条目
  const backToEntries = (): void => setVector(false);
  const scopeOptions = memoryScopeOptions(scopes.data, {
    all: t.memory.navAll,
    user: t.memory.scopeUser,
    missingNote: t.memory.scopeMissingHint,
  });
  const typeOptions: WallFilterOption[] = [
    { id: "all", label: t.memory.typeAll },
    ...MEMORY_TYPE_ORDER.map((each): WallFilterOption => ({ id: each, label: t.memory.typeName(each), icon: MEMORY_TYPE_ICON[each] })),
  ];
  return (
    <div className="wall-page mem-lib">
      <div className="wall">
        <WallToolbar label={t.memory.title}>
          <WallSearch
            value={query}
            placeholder={t.memory.search}
            onChange={(next) => {
              setQuery(next);
              if (vector) backToEntries();
            }}
          />
          <WallFilter
            label={t.memory.navScopes}
            options={scopeOptions}
            selected={token}
            onSelect={(next) => {
              setToken(next);
              backToEntries();
            }}
          />
          <WallFilter
            label={t.memory.typeLabel}
            options={typeOptions}
            selected={type}
            onSelect={(next) => {
              setType(next === "all" ? "all" : (MEMORY_TYPE_ORDER.find((each) => each === next) ?? "all"));
              if (vector) backToEntries();
            }}
          />
          <WallButton
            icon="history"
            label={t.memory.historyOpen}
            pressed={historyOpen}
            onClick={() => {
              setHistoryOpen((value) => !value);
              if (vector) backToEntries();
            }}
          />
          <WallButton
            icon="plus"
            label={t.memory.add}
            pressed={adding}
            onClick={() => {
              setAdding((value) => !value);
              if (vector) backToEntries();
            }}
          />
          <WallButton
            icon="cpu"
            label={t.memory.vector}
            pressed={vector}
            onClick={() => setVector((value) => !value)}
          />
        </WallToolbar>
        {vector ? (
          <VectorModelView choreLabel={props.choreLabel} onOpenGeneral={props.onOpenGeneral} />
        ) : (
          <ScopeEntries
            token={token}
            scopes={scopes.data}
            type={type}
            query={query}
            adding={adding}
            onAddDone={() => setAdding(false)}
            historyOpen={historyOpen}
            onHistoryClose={() => setHistoryOpen(false)}
            onJump={props.onJump}
          />
        )}
      </div>
    </div>
  );
}

function ScopeEntries(props: {
  token: string;
  scopes: readonly MemoryScopeSummary[] | null;
  type: MemoryTypeFilter;
  query: string;
  adding: boolean;
  onAddDone: () => void;
  historyOpen: boolean;
  onHistoryClose: () => void;
  onJump: (view: MemoryEntryView) => void;
}) {
  const t = useT();
  const entries = useMemoryEntries(props.token);
  // 来源筛选（来自对话 / 对话里改正 / 手动）从页面上撤了（2026-10-30 收敛：三层筛选太多）；
  // filterMemoryEntries 的口径不变，这里恒「全部」
  const source: MemorySourceFilter = "all";
  const [showInactive, setShowInactive] = useState(false);
  const history = useMemoryHistory(true);
  const all = props.token === "all";
  const items = entries.data?.items ?? null;
  const { type, query } = props;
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
      {(props.historyOpen || historyActive(history)) && (
        <HistoryImport token={props.token} status={history} onClose={props.onHistoryClose} />
      )}

      {props.adding && (
        <ManualForm
          token={all ? MEMORY_USER_TOKEN : props.token}
          scopeName={all ? t.memory.scopeUser : scopeNameOf(props.scopes, props.token, t.memory.scopeUser)}
          onDone={props.onAddDone}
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
            <section key={group.type} className="pv-wall-group mem-group">
              {/* 组头：类型名 + 条数；类型说明放悬停 */}
              <WallGroupHead title={t.memory.typeName(group.type)} count={group.items.length} hint={t.memory.typeHint(group.type)} />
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
            <section className="pv-wall-group mem-group">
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
