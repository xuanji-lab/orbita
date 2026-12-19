/**
 * 设置 › 电脑使用的运维面（PR7）：启动预检、沙箱文件、允许的应用、一键诊断、审计回放。
 *
 * 为什么单独一个文件：SettingsView 已经 2800 行，这四组是「只读事实 + 少量动作」，
 * 与沙箱生命周期（ComputerUseView）分开读更清楚；它们共用同一份 api / 文案 / 行原语。
 *
 * 设计系统的四条硬约束在这里逐条落地：
 *   · 图标只用 lucide（Icon 组件），不用 emoji / Unicode 符号；
 *   · 字号只取角色档（`--font-size-sm|xs|base` 的类），不写裸 px；
 *   · 颜色只用 token（`var(--color-*)`），accent 只给主操作；
 *   · 状态优先图标 + 文字，颜色是第二信号；空态 / 加载态 / 键盘可操作都有。
 */
import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { Icon, type IconName } from "../../shell/Icon";
import { SettingGroup, SettingRow } from "./SettingRow";
import { PanelButton } from "../../shell/RightPanel";
import { Chip } from "../../shell/Chip";
import { useT } from "../../locale.ts";
import { normalizeGuestAppName } from "../../../../shared/computer-use.ts";
import type { AppSettings, SettingsPatch } from "../../../../shared/settings.ts";
import type { ComputerUseProbeResult } from "../../../../shared/computer-use.ts";
import type {
  ComputerUseSandboxFile,
  ComputerUseTraceStep,
  ComputerUseTraceSummary,
} from "../../../../shared/computer-use-ops.ts";

/** 预检项 → 图标（通过 / 失败两态；颜色只是第二信号） */
const CHECK_ICONS: Record<string, { ok: IconName; fail: IconName }> = {
  platform: { ok: "check", fail: "x" },
  edition: { ok: "check", fail: "x" },
  "sandbox-feature": { ok: "check", fail: "x" },
  virtualization: { ok: "check", fail: "triangle-alert" },
  bridge: { ok: "check", fail: "x" },
  "bridge-integrity": { ok: "shield-check", fail: "triangle-alert" },
  "mapped-dir": { ok: "check", fail: "x" },
};

/**
 * 启动预检（P0-4）：逐项结果 + 本次用时。没有 checks 的旧探测结果整块不画——
 * 画一行「未检查」比不画更容易被读成「检查失败」。
 */
export function PreflightRows(props: { result: ComputerUseProbeResult | null }) {
  const t = useT();
  const result = props.result;
  if (result === null || result.checks === undefined) return null;
  return (
    <>
      <SettingRow
        name={t.computerUse.preflightRow}
        info={t.computerUse.preflightElapsed(result.durationMs ?? 0)}
      >
        <span className="cu-state">
          <Icon name={result.ready ? "shield-check" : "triangle-alert"} size={14} />
          {result.ready ? t.computerUse.probeReady : t.computerUse.probeNotReady}
        </span>
      </SettingRow>
      {result.checks.map((check) => {
        const icons = CHECK_ICONS[check.id] ?? { ok: "check" as const, fail: "x" as const };
        const label = t.computerUse.preflightItems[check.id] ?? check.id;
        return (
          <SettingRow key={check.id} name={label}>
            <span className="cu-state">
              <Icon name={check.ok ? icons.ok : icons.fail} size={14} />
              {check.detail === undefined || check.detail === "" ? null : (
                <code className="cu-mono">{check.detail}</code>
              )}
            </span>
          </SettingRow>
        );
      })}
    </>
  );
}

function formatSize(bytes: number): string | null {
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  return `${Math.round(bytes / 1024)} KB`;
}

/** 沙箱产物清单（P0-1）：下载与隔离两组，安全打开。 */
export function SandboxFilesGroup() {
  const t = useT();
  const [files, setFiles] = useState<readonly ComputerUseSandboxFile[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    setBusy(true);
    setError(null);
    void api.computerUse
      .files()
      .then((result) => {
        if (result.ok) {
          setFiles(result.files);
          return;
        }
        setFiles([]);
        setError(result.code === "not-windows" ? t.computerUse.filesNotWindows : t.computerUse.filesReadFailed);
      })
      .catch(() => {
        setFiles([]);
        setError(t.computerUse.filesReadFailed);
      })
      .finally(() => setBusy(false));
  };

  useEffect(load, []);

  const open = (path: string) => {
    void api.computerUse.openFile(path).then((result) => {
      if (result.ok) return;
      setError(
        result.code === "outside"
          ? t.computerUse.filesOpenOutside
          : result.code === "missing"
            ? t.computerUse.filesOpenMissing
            : t.computerUse.filesOpenFailed,
      );
    });
  };

  const downloads = (files ?? []).filter((file) => file.kind === "downloads");
  const quarantined = (files ?? []).filter((file) => file.kind === "quarantine");

  const renderGroup = (label: string, list: readonly ComputerUseSandboxFile[]) => (
    <li className="cu-files-group" key={label}>
      <span className="cu-files-head">
        {label}
        <span className="cu-files-count">{list.length}</span>
      </span>
      {list.length === 0 ? (
        <span className="set-row-hint">{t.computerUse.filesEmpty}</span>
      ) : (
        <ul className="cu-files">
          {list.map((file) => (
            <li key={file.path} className="cu-file">
              <Icon name={file.kind === "quarantine" ? "triangle-alert" : "file"} size={13} />
              <span className="cu-file-name" title={file.path}>
                {file.name}
              </span>
              <span className="cu-file-meta">
                {formatSize(file.size) === null ? null : formatSize(file.size)}
                {file.label === "" ? null : ` · ${file.label}`}
              </span>
              <PanelButton onClick={() => open(file.path)}>{t.computerUse.filesOpen}</PanelButton>
            </li>
          ))}
        </ul>
      )}
    </li>
  );

  return (
    <SettingGroup label={t.computerUse.sandboxFilesGroup}>
      <SettingRow
        name={t.computerUse.filesRow}
        info={t.computerUse.sandboxFilesInfo}
        note={
          error === null ? undefined : (
            <span role="alert" className="set-row-error">
              {error}
            </span>
          )
        }
      >
        <span className="set-inline">
          {busy ? (
            <span className="set-row-hint">
              <Icon name="loader-circle" size={12} spin /> {t.computerUse.filesBusy}
            </span>
          ) : null}
          <PanelButton onClick={load} disabled={busy}>
            <Icon name="refresh-cw" size={13} /> {t.computerUse.filesRefresh}
          </PanelButton>
        </span>
      </SettingRow>
      {files !== null && (
        <div className="cu-files-wrap">
          <ul className="cu-files-groups">
            {renderGroup(t.computerUse.filesDownloads, downloads)}
            {renderGroup(t.computerUse.filesQuarantine, quarantined)}
          </ul>
        </div>
      )}
    </SettingGroup>
  );
}

/** 允许的应用（P0-3）：持久化到 settings.computerUse.allowedApps；运行时读同一份。 */
export function AllowedAppsGroup(props: { settings: AppSettings; onChange: (patch: SettingsPatch) => void }) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState(false);
  const apps = props.settings.computerUse?.allowedApps ?? [];
  const inputRef = useRef<HTMLInputElement | null>(null);

  const add = () => {
    const name = normalizeGuestAppName(draft);
    if (name === null) {
      setError(true);
      inputRef.current?.focus();
      return;
    }
    setError(false);
    setDraft("");
    if (apps.includes(name)) return;
    props.onChange({ computerUse: { allowedApps: [...apps, name] } });
  };

  return (
    <SettingGroup label={t.computerUse.allowedGroup}>
      <SettingRow name={t.computerUse.allowedRow} info={t.computerUse.allowedInfo}>
        <span className="set-inline cu-allow-add">
          <input
            ref={inputRef}
            className="cu-input"
            value={draft}
            placeholder={t.computerUse.allowedPlaceholder}
            aria-label={t.computerUse.allowedRow}
            aria-invalid={error}
            onChange={(event) => {
              setDraft(event.target.value);
              if (error) setError(false);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                add();
              }
            }}
          />
          <PanelButton onClick={add}>{t.computerUse.allowedAdd}</PanelButton>
        </span>
      </SettingRow>
      {error && (
        <p className="set-row-error cu-allow-error" role="alert">
          {t.computerUse.allowedInvalid}
        </p>
      )}
      <div className="cu-allow-list">
        {apps.length === 0 ? (
          <span className="set-row-hint">{t.computerUse.allowedEmpty}</span>
        ) : (
          <ul className="set-chips" aria-label={t.computerUse.allowedRow}>
            {apps.map((app) => (
              <li key={app} className="cu-allow-chip">
                <code className="cu-mono">{app}</code>
                <button
                  type="button"
                  className="cu-allow-remove"
                  aria-label={`${t.computerUse.allowedRemove} ${app}`}
                  onClick={() =>
                    props.onChange({
                      computerUse: { allowedApps: apps.filter((item) => item !== app) },
                    })
                  }
                >
                  <Icon name="x" size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </SettingGroup>
  );
}

/** 一键诊断（P0-4）：生成 zip，显示落点与条目数；失败如实说。 */
export function DiagnosticsGroup(props: { sessionId: string | null }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [path, setPath] = useState<string | null>(null);
  const [included, setIncluded] = useState(0);
  const [failed, setFailed] = useState(false);

  const run = () => {
    setBusy(true);
    setFailed(false);
    void api.computerUse
      .diagnostics(props.sessionId)
      .then((result) => {
        if (!result.ok) {
          setFailed(true);
          return;
        }
        setPath(result.path);
        setIncluded(result.included.length);
      })
      .catch(() => setFailed(true))
      .finally(() => setBusy(false));
  };

  return (
    <SettingGroup label={t.computerUse.diagnosticsGroup}>
      <SettingRow
        name={t.computerUse.diagnosticsRow}
        info={t.computerUse.diagnosticsInfo}
        note={
          failed ? (
            <span role="alert" className="set-row-error">
              {t.computerUse.diagnosticsFailed}
            </span>
          ) : path === null ? undefined : (
            <span role="status" className="set-row-note">
              {t.computerUse.diagnosticsDone(path)} · {t.computerUse.diagnosticsIncluded(included)}
            </span>
          )
        }
      >
        <PanelButton onClick={run} disabled={busy}>
          <Icon name={busy ? "loader-circle" : "file-archive"} size={13} spin={busy} />{" "}
          {busy ? t.computerUse.diagnosticsBusy : t.computerUse.diagnosticsRun}
        </PanelButton>
      </SettingRow>
    </SettingGroup>
  );
}



/** 审计回放（P0-6）：trace 清单 + 步骤 + 证据 + 截图。 */
export function ReplayGroup(props: { sessionId: string | null }) {
  const t = useT();
  const [traces, setTraces] = useState<readonly ComputerUseTraceSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [steps, setSteps] = useState<readonly ComputerUseTraceStep[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    if (props.sessionId === null) {
      setTraces([]);
      setSteps([]);
      return;
    }
    setBusy(true);
    setError(null);
    void api.computerUse
      .traceList(props.sessionId)
      .then((result) => {
        if (!result.ok) {
          setError(result.code === "no-session" ? t.computerUse.replayNoSession : t.computerUse.replayReadFailed);
          setTraces([]);
          setSteps([]);
          return;
        }
        setTraces(result.traces);
        if (result.traces.length === 0) {
          setSteps([]);
          setSelected(null);
          return;
        }
        const stillThere = result.traces.some((trace) => trace.traceId === selected);
        const first = result.traces[0];
        if (!stillThere && first !== undefined) {
          setSelected(first.traceId);
          loadSteps(first.traceId);
        }
      })
      .catch(() => setError(t.computerUse.replayReadFailed))
      .finally(() => setBusy(false));
  };

  const loadSteps = (traceId: string) => {
    if (props.sessionId === null) return;
    setBusy(true);
    void api.computerUse
      .traceRead(props.sessionId, traceId)
      .then((result) => {
        if (result.ok) {
          setSteps(result.steps);
          return;
        }
        setSteps([]);
        setError(result.code === "not-found" ? t.computerUse.replayTraceGone : t.computerUse.replayReadFailed);
      })
      .catch(() => {
        setSteps([]);
        setError(t.computerUse.replayReadFailed);
      })
      .finally(() => setBusy(false));
  };

  useEffect(load, [props.sessionId]);

  const pick = (traceId: string) => {
    setSelected(traceId);
    loadSteps(traceId);
  };

  return (
    <SettingGroup label={t.computerUse.replayGroup}>
      <SettingRow
        name={t.computerUse.replayRow}
        info={t.computerUse.replayInfo}
        note={
          error !== null ? (
            <span role="alert" className="set-row-error">
              {error}
            </span>
          ) : props.sessionId === null ? (
            <span className="set-row-hint">{t.computerUse.replayNoSession}</span>
          ) : undefined
        }
      >
        <span className="set-inline">
          {busy ? <Icon name="loader-circle" size={12} spin /> : null}
          <PanelButton onClick={load} disabled={busy || props.sessionId === null}>
            <Icon name="refresh-cw" size={13} /> {t.computerUse.replayRefresh}
          </PanelButton>
        </span>
      </SettingRow>
      {props.sessionId !== null && traces.length === 0 && !busy && error === null && (
        <p className="cu-hint">{t.computerUse.replayEmpty}</p>
      )}
      {traces.length > 0 && (
        <div className="cu-replay-traces">
          <ul className="set-chips" aria-label={t.computerUse.replaySelect}>
            {traces.map((trace) => (
              <li key={trace.traceId}>
                <Chip active={trace.traceId === selected} onClick={() => pick(trace.traceId)}>
                  {`${trace.traceId.slice(0, 12)} · ${t.computerUse.replaySteps(trace.steps)}${
                    trace.failures === 0 ? "" : ` · ${t.computerUse.replayFailures(trace.failures)}`
                  }`}
                </Chip>
              </li>
            ))}
          </ul>
        </div>
      )}
      {steps.length > 0 && (
        <div className="cu-replay">
          <ol className="cu-replay-steps">
            {steps.map((step) => (
              <li key={step.seq} className="cu-replay-step">
                <span className="cu-replay-head">
                  <Icon name={step.ok ? "check" : "x"} size={13} />
                  <span className="cu-mono">#{step.seq}</span>
                  <span className="cu-replay-action">{step.action}</span>
                  <span className="cu-file-meta">{step.durationMs} ms</span>
                </span>
                <dl className="cu-replay-facts">
                  <dt>{t.computerUse.replayLabels.result}</dt>
                  <dd>{step.ok ? "ok" : step.failureKind ?? "failed"}</dd>
                  {step.nextRung === null ? null : (
                    <>
                      <dt>{t.computerUse.replayLabels.next}</dt>
                      <dd>{step.nextRung}</dd>
                    </>
                  )}
                  {step.evidence === null ? null : (
                    <>
                      <dt>{t.computerUse.replayLabels.evidence}</dt>
                      <dd>
                        {step.evidence.kind}: {step.evidence.detail}
                      </dd>
                    </>
                  )}
                  {step.intent === null ? null : (
                    <>
                      <dt>{t.computerUse.replayLabels.intent}</dt>
                      <dd>{step.intent}</dd>
                    </>
                  )}
                  {step.error === null ? null : (
                    <>
                      <dt>{t.computerUse.replayLabels.error}</dt>
                      <dd>{step.error}</dd>
                    </>
                  )}
                </dl>
                {step.shotDataUrl !== null ? (
                  <img
                    className="cu-replay-shot"
                    src={step.shotDataUrl}
                    alt={`${t.computerUse.replayLabels.action} ${step.action} #${step.seq}`}
                  />
                ) : step.shotMissing ? (
                  <span className="set-row-hint">{t.computerUse.replayShotMissing}</span>
                ) : null}
              </li>
            ))}
          </ol>
        </div>
      )}
    </SettingGroup>
  );
}
