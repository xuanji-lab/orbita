/**
 * 设置页「LaTeX 论文」面板 —— preflight 环境自检（用户 2026-11-22 定：
 * 开功能时先把这台机器验一遍，缺什么、怎么修、交给 agent 修时用什么提示词，都在面板里）。
 *
 * checklist 全部走真实探测（latex:probe / latex:env-check），不是写死的状态；
 * 「交给智能体」把修复指令交给会话（App 的 repairLatex），不在面板里自己装。
 *
 * 版式与通用 / 浏览器 / 语音同一套两栏行（.set-page）：页名由顶栏给，不再自带标题；
 * 每一项都是 SettingRow——名字（带状态图标）+ 下面一行探测结果，缺的那一行行尾一个「交给智能体」。
 */
import { useEffect, useState } from "react";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import { Icon } from "../../shell/Icon";
import { PanelButton } from "../../shell/RightPanel";
import { AlertText, SettingGroup, SettingRow } from "./SettingRow";
import { envRowsOf, type EnvRowTexts } from "./latex-settings-rows.ts";
import type { LatexEnvCheckResult, LatexProbeResult } from "@shared/latex";

/** 「交给智能体」的结局：false = 没能开好会话（面板要如实说，不再静默丢掉） */
export type RepairOutcome = { ok: boolean };

export function LatexSettings(props: { onRepair: (item: string) => Promise<RepairOutcome> }) {
  const t = useT();
  const [probe, setProbe] = useState<LatexProbeResult | null>(null);
  const [env, setEnv] = useState<LatexEnvCheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 正在等会话开好的那一行（按钮转圈 + 禁用，防连点开出一串任务） */
  const [repairing, setRepairing] = useState<string | null>(null);
  const [repairFailed, setRepairFailed] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.latex
      .probe()
      .then((result) => { if (!cancelled) setProbe(result); })
      .catch((err: unknown) => { if (!cancelled) setError(String(err)); });
    void api.latex
      .envCheck()
      .then((result) => { if (!cancelled) setEnv(result); })
      .catch((err: unknown) => { if (!cancelled) setError(String(err)); });
    return () => { cancelled = true; };
  }, []);

  const texts = t.latexSettings;
  const rows = envRowsOf(
    { probe, env },
    {
      latexmk: texts.latexmk,
      synctex: texts.synctex,
      chktex: texts.chktex,
      pandoc: texts.pandoc,
      probing: texts.probing,
      notFound: texts.notFound,
      synctexMissing: texts.synctexMissing,
      chktexMissing: texts.chktexMissing,
      pandocMissing: texts.pandocMissing,
      pandocTooOld: texts.pandocTooOld,
      pandocReady: texts.pandocReady,
      latexmkSource: texts.latexmkSource,
    } satisfies EnvRowTexts,
  );

  const repair = (id: string): void => {
    setRepairFailed(null);
    setRepairing(id);
    void props
      .onRepair(id)
      .then((outcome) => { if (!outcome.ok) setRepairFailed(texts.repairFailed); })
      .catch((cause: unknown) => setRepairFailed(String(cause)))
      .finally(() => setRepairing(null));
  };

  const latexmkPath = (probe?.ok === true ? probe.latexmk : null) ?? texts.latexmkNotFound;

  return (
    <div className="scroll" style={{ minHeight: 0, padding: "var(--space-6) var(--space-5)", scrollbarGutter: "stable" }}>
      <div className="set-page">
        <SettingGroup label={texts.checks}>
          {error !== null && (
            <p className="set-row-desc set-alert-line">
              <AlertText>{error}</AlertText>
            </p>
          )}
          {repairFailed !== null && (
            <p className="set-row-desc set-alert-line">
              <AlertText>{repairFailed}</AlertText>
            </p>
          )}
          {rows.map((row) => (
            <SettingRow
              key={row.id}
              name={
                <>
                  <Icon
                    name={row.ok ? "circle-check" : "octagon-x"}
                    size={14}
                    style={{ color: row.ok ? "var(--color-success)" : "var(--color-danger)" }}
                  />
                  {row.name}
                </>
              }
              info={<span className="latex-detail">{row.detail}</span>}
            >
              {!row.ok && (
                <PanelButton
                  title={texts.repair(row.id)}
                  disabled={repairing !== null}
                  onClick={() => repair(row.id)}
                >
                  <Icon name={repairing === row.id ? "loader-circle" : "wrench"} size={14} spin={repairing === row.id} />
                  {repairing === row.id ? texts.repairing : texts.repairShort}
                </PanelButton>
              )}
            </SettingRow>
          ))}
        </SettingGroup>

        <SettingGroup label={texts.config}>
          <SettingRow name={texts.latexmkPath} info={<span className="latex-detail">{latexmkPath}</span>}>
            <PanelButton onClick={() => { void api.latex.locate(); }}>
              <Icon name="folder-open" size={14} />
              {texts.locate}
            </PanelButton>
          </SettingRow>
          <SettingRow name={texts.saveCompile} info={texts.saveCompileInfo}>
            {null}
          </SettingRow>
          <SettingRow name={texts.cnTemplateName} info={texts.cnTemplate}>
            {null}
          </SettingRow>
        </SettingGroup>

        <SettingGroup label={texts.promptLabel}>
          <SettingRow
            name={texts.promptName}
            info={texts.promptInfo}
            below={<p className="latex-prompt">{api.platform === "darwin" ? texts.promptMac : texts.promptWin}</p>}
          >
            {null}
          </SettingRow>
        </SettingGroup>
      </div>
    </div>
  );
}
