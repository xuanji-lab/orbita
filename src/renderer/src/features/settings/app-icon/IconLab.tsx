import "./app-icon.css";
import "./icon-lab.css";
import "../settings-view.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_APP_ICON_DESIGN, type AppIconDesign } from "@shared/app-icon";
import { Icon } from "../../../shell/Icon";
import { SettingGroup, SettingRow } from "../SettingRow";
import { Segmented } from "../SettingControls";
import { DESKTOP_DARK, DESKTOP_LIGHT, css } from "./graphics.ts";
import {
  DEFAULT_HORIZON_CONFIG,
  HORIZON_RANGES,
  normalizeHorizonConfig,
  horizonSubjectChange,
  supportsEyeHighlight,
  type HorizonConfig,
  type HorizonEyeAdjust,
  type HorizonSky,
  type LabEyeStyle,
} from "./horizon.ts";
import { isExperimentalEyeStyle } from "./lab-eyes.ts";
import type { NatureLeafLayout, NatureLeafMode } from "./nature-leaf.ts";
import { BUILTIN_SOURCES, planetPixels } from "./planets.ts";
import {
  eyeSwatch,
  experimentalEyeSwatch,
  horizonPngBytes,
  iconParamsOf,
  renderHorizonPreview,
  type PlanetPixels,
} from "./render.ts";

const STORAGE_KEY = "orbita-icon-upward-lab-v3";
const SMALL_SIZES = [128, 64, 32, 16] as const;
const EYES: readonly { value: LabEyeStyle; label: string }[] = [
  { value: "lidDot", label: "托豆实验" },
  { value: "crescentGaze", label: "月牙实验" },
  { value: "dots", label: "豆豆" },
  { value: "capsule", label: "胶囊" },
  { value: "shiny", label: "圆亮" },
  { value: "smile", label: "弯月" },
  { value: "sleepy", label: "睡眼" },
  { value: "star", label: "星星" },
  { value: "squint", label: "眯眼" },
  { value: "glow", label: "发光" },
];

function readInitialConfig(): HorizonConfig {
  try {
    if (window.location.hash.startsWith("#c=")) {
      const raw: unknown = JSON.parse(decodeURIComponent(window.location.hash.slice(3)));
      return normalizeHorizonConfig(raw);
    }
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved !== null) return normalizeHorizonConfig(JSON.parse(saved) as unknown);
  } catch {
    // 坏 URL / 存储只回默认，不挡住图标实验。
  }
  return DEFAULT_HORIZON_CONFIG;
}

function initialTheme(): "light" | "black" {
  return new URLSearchParams(window.location.search).get("theme") === "black" ? "black" : "light";
}

function LabRange(props: {
  label: string;
  info?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  format: (value: number) => string;
  disabled?: boolean;
}) {
  return (
    <SettingRow name={props.label} info={props.info}>
      <span className="aic-slider">
        <input
          type="range"
          className="gd-range"
          min={props.min}
          max={props.max}
          step={props.step}
          value={props.value}
          aria-label={props.label}
          disabled={props.disabled}
          onChange={(event) => props.onChange(Number(event.target.value))}
        />
        <span className="aic-slider-value">{props.format(props.value)}</span>
      </span>
    </SettingRow>
  );
}

async function copyText(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    return;
  } catch {
    // 内置浏览器可能禁止 async clipboard；仍在这次明确点击里尝试传统复制，失败就如实报错。
  }
  const field = document.createElement("textarea");
  field.value = value;
  field.readOnly = true;
  field.style.position = "fixed";
  field.style.opacity = "0";
  document.body.append(field);
  field.select();
  const copied = document.execCommand("copy");
  field.remove();
  if (!copied) throw new Error("浏览器拒绝了两种复制方式");
}

function downloadBytes(bytes: Uint8Array): void {
  const copy = bytes.slice();
  const blob = new Blob([copy.buffer as ArrayBuffer], { type: "image/png" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "orbita-upward-1024.png";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function IconLab() {
  const [config, setConfig] = useState<HorizonConfig>(readInitialConfig);
  const [theme, setTheme] = useState<"light" | "black">(initialTheme);
  const [planet, setPlanet] = useState<PlanetPixels | null>(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [metrics, setMetrics] = useState<{ mainMs: number; smallMs: number } | null>(null);
  const bigRef = useRef<HTMLCanvasElement>(null);
  const smallRefs = useRef(new Map<string, HTMLCanvasElement>());

  const swatches = useMemo(
    () => new Map(EYES.map(({ value }) => [value, isExperimentalEyeStyle(value) ? experimentalEyeSwatch(value, 88) : eyeSwatch(value, 88)])),
    [],
  );
  const design = useMemo<AppIconDesign>(
    () => ({
      ...DEFAULT_APP_ICON_DESIGN,
      outer: "none",
      // lab-only 类型只给 IconParams 一个安全占位；horizon 分支实际读 config.eye。
      eye: isExperimentalEyeStyle(config.eye) ? "dots" : config.eye,
      eyeSize: config.eyeSize,
      eyeColor: config.eyeColor,
    }),
    [config.eye, config.eyeSize, config.eyeColor],
  );

  useEffect(() => {
    let live = true;
    void planetPixels(BUILTIN_SOURCES.white)
      .then((value) => {
        if (live) setPlanet(value);
      })
      .catch((error: unknown) => setStatus({ tone: "error", text: error instanceof Error ? error.message : String(error) }));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const encoded = encodeURIComponent(JSON.stringify(config));
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#c=${encoded}`);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch {
      // URL 已保留；隐私模式禁用 localStorage 不影响使用。
    }
  }, [config]);

  // 与生产设置页相同：连续输入在下一帧合并；星球像素与 stats 由缓存复用。
  useEffect(() => {
    if (planet === null) return;
    let live = true;
    const frame = requestAnimationFrame(() => {
      void renderHorizonPreview(iconParamsOf(design, planet), config)
        .then(({ master, smalls, mainMs, smallMs }) => {
          if (!live) return;
          const big = bigRef.current;
          const g = big?.getContext("2d");
          if (big != null && g !== null && g !== undefined) {
            g.clearRect(0, 0, 512, 512);
            g.drawImage(master, 0, 0);
          }
          for (const [key, target] of smallRefs.current) {
            const px = Number(key.split(":")[1]) as (typeof SMALL_SIZES)[number];
            const small = smalls[px];
            const sg = target.getContext("2d");
            if (sg === null) continue;
            sg.clearRect(0, 0, px, px);
            sg.drawImage(small, 0, 0);
          }
          setMetrics({ mainMs, smallMs });
          setLoaded(true);
        })
        .catch((error: unknown) => setStatus({ tone: "error", text: error instanceof Error ? error.message : String(error) }));
    });
    return () => {
      live = false;
      cancelAnimationFrame(frame);
    };
  }, [config, design, planet]);

  const patch = (next: Partial<HorizonConfig>): void => {
    setStatus(null);
    setConfig((current) => ({ ...current, ...next }));
  };
  const patchAdjust = (next: Partial<HorizonEyeAdjust>): void => {
    setStatus(null);
    setConfig((current) => ({ ...current, adjust: { ...current.adjust, ...next } }));
  };
  const changeTheme = (next: "light" | "black"): void => {
    setTheme(next);
    document.documentElement.dataset["theme"] = next;
    const params = new URLSearchParams(window.location.search);
    params.set("theme", next);
    window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}${window.location.hash}`);
  };

  const copyConfig = async (): Promise<void> => {
    try {
      await copyText(JSON.stringify(config, null, 2));
      setStatus({ tone: "ok", text: "当前参数 JSON 已复制" });
    } catch (error) {
      setStatus({ tone: "error", text: `复制失败：${error instanceof Error ? error.message : String(error)}` });
    }
  };

  const download = async (): Promise<void> => {
    if (planet === null) return;
    setBusy(true);
    setStatus(null);
    try {
      const bytes = await horizonPngBytes(iconParamsOf(design, planet), config, 1024);
      downloadBytes(bytes);
      setStatus({ tone: "ok", text: "已生成 1024 px PNG" });
    } catch (error) {
      setStatus({ tone: "error", text: `下载失败：${error instanceof Error ? error.message : String(error)}` });
    } finally {
      setBusy(false);
    }
  };

  const randomEyes = (): void => {
    const choice = EYES[Math.floor(Math.random() * EYES.length)] ?? EYES[0];
    if (choice === undefined) return;
    const between = (min: number, max: number, step: number): number => Math.round((min + Math.random() * (max - min)) / step) * step;
    setConfig((current) => ({
      ...current,
      eye: choice.value,
      eyeSize: between(0.7, 1.4, 0.02),
      pupilY: between(-0.28, 0.06, 0.01),
      lidArc: between(0.08, 0.26, 0.01),
      lidThickness: between(0.04, 0.075, 0.005),
      lidY: between(0.4, 0.56, 0.01),
      socketOpen: between(0.43, 0.67, 0.01),
      targetX: between(-0.08, 0.08, 0.01),
      adjust: {
        spacing: between(0.82, 1.35, 0.02),
        aspect: between(0.78, 1.35, 0.02),
        rotation: Math.round(between(-24, 24, 1)),
        highlight: between(0.45, 1.25, 0.05),
        highlightX: between(-0.5, 0.5, 0.05),
        highlightY: between(-0.65, 0.2, 0.05),
      },
    }));
    setStatus({ tone: "ok", text: "已随机一组眼神；复制参数可重现" });
  };

  return (
    <main className="icon-lab-page">
      <header className="icon-lab-header">
        <div className="icon-lab-heading">
          <span className="icon-lab-kicker">ORBITA · 应用图标实验室</span>
          <h1>仰望</h1>
          <p>白色底部球冠，连续球面明暗。眼睛不只选预设，大小、间距、比例与高光都能继续调。</p>
        </div>
        <div className="icon-lab-header-actions">
          <Segmented<"light" | "black">
            label="界面主题"
            value={theme}
            options={[
              { value: "light", label: "浅色" },
              { value: "black", label: "玄" },
            ]}
            onChange={changeTheme}
          />
          <button type="button" className="upd-btn quiet-control" onClick={() => void copyConfig()}>
            <Icon name="copy" size={14} />
            复制当前参数
          </button>
          <button type="button" className="upd-btn btn-accent" disabled={busy || planet === null} onClick={() => void download()}>
            <Icon name="download" size={14} />
            {busy ? "正在生成…" : "下载 1024 PNG"}
          </button>
        </div>
      </header>

      <div className="icon-lab-layout">
        <section className="icon-lab-preview" aria-label="图标实时预览">
          <canvas ref={bigRef} className="aic-big icon-lab-big" width={512} height={512} role="img" aria-label="当前仰望图标" />
          {!loaded && <p className="icon-lab-loading">正在加载白球与预览…</p>}
          <div className="icon-lab-desktops">
            {([
              ["dark", "深色桌面", DESKTOP_DARK],
              ["light", "浅色桌面", DESKTOP_LIGHT],
            ] as const).map(([id, label, color]) => (
              <figure key={id} className="aic-desktop">
                <div className="aic-desktop-strip" style={{ background: css(color) }}>
                  {SMALL_SIZES.map((px) => (
                    <canvas
                      key={px}
                      width={px}
                      height={px}
                      style={{ width: px, height: px }}
                      aria-label={`${label} ${px} 像素`}
                      ref={(node) => {
                        const key = `${id}:${px}`;
                        if (node === null) smallRefs.current.delete(key);
                        else smallRefs.current.set(key, node);
                      }}
                    />
                  ))}
                </div>
                <figcaption className="aic-desktop-label">{label} · 128 / 64 / 32 / 16 实际像素</figcaption>
              </figure>
            ))}
          </div>
          <p className="icon-lab-metrics" data-testid="render-metrics">
            小图从当前 512 母版同稿直缩，不是逐像素手调。
            {metrics !== null && ` 主预览 ${metrics.mainMs.toFixed(1)} ms · 四张小图 ${metrics.smallMs.toFixed(1)} ms。`}
          </p>
        </section>

        <div className="icon-lab-controls set-page">
          <SettingGroup label="主体">
            <SettingRow name="主体类型" info={config.subject === "planet" ? "白球使用原眼神与星空配置。" : "叶片没有眼睛、瞳孔目标或星空 seed；这些配置在白球模式原样保留。"}>
              <Segmented<HorizonConfig["subject"]>
                label="主体类型"
                value={config.subject}
                options={[
                  { value: "planet", label: "白球" },
                  { value: "natureLeaf", label: "叶片" },
                  { value: "leafSpiral", label: "叶片＋spiral" },
                ]}
                onChange={(subject) => setConfig((current) => horizonSubjectChange(current, subject))}
              />
            </SettingRow>
            <SettingRow name="重置">
              <button type="button" className="upd-btn quiet-control" onClick={() => setConfig(DEFAULT_HORIZON_CONFIG)}>
                <Icon name="rotate-ccw" size={14} />
                回到初始
              </button>
            </SettingRow>
          </SettingGroup>

          {config.subject === "planet" && (
            <>
          <SettingGroup label="眼神">
            <SettingRow name="基础眼型" info="眼型只是起点；预览随所有滑杆实时重画。">
              <div className="aic-tiles aic-eyes icon-lab-eyes">
                {EYES.map(({ value, label }) => (
                  <button key={value} type="button" className="aic-tile" aria-pressed={config.eye === value} title={label} onClick={() => patch({ eye: value })}>
                    <img className="aic-eye" src={swatches.get(value)} alt="" />
                    <span className="aic-tile-label">{label}</span>
                  </button>
                ))}
              </div>
            </SettingRow>
            <SettingRow name="找一组起点" info="随机会改变真实受控参数，复制 JSON 可完整重现。">
              <span className="aic-actions">
                <button type="button" className="upd-btn quiet-control" onClick={randomEyes}>
                  <Icon name="shuffle" size={14} />
                  随机眼神
                </button>
              </span>
            </SettingRow>
            <LabRange label="眼睛大小" value={config.eyeSize} {...HORIZON_RANGES.eyeSize} format={(v) => `${Math.round(v * 100)}%`} onChange={(eyeSize) => patch({ eyeSize })} />
            <LabRange label="眼睛间距" value={config.adjust.spacing} {...HORIZON_RANGES.spacing} format={(v) => `${Math.round(v * 100)}%`} onChange={(spacing) => patchAdjust({ spacing })} />
            <LabRange label="眼睛纵横比" info="小于 1 更扁，大于 1 更修长。" value={config.adjust.aspect} {...HORIZON_RANGES.aspect} format={(v) => v.toFixed(2)} onChange={(aspect) => patchAdjust({ aspect })} />
          </SettingGroup>

          {isExperimentalEyeStyle(config.eye) && (
            <SettingGroup label="真仰望实验">
              <LabRange
                label="瞳孔垂直位置"
                info="pupilY 只让瞳孔在眼睑参照内上下移动；负值向上，不搬动整只眼睛。"
                value={config.pupilY}
                {...HORIZON_RANGES.pupilY}
                format={(v) => v.toFixed(2)}
                onChange={(pupilY) => patch({ pupilY })}
              />
              <LabRange
                label="上方目标水平位置"
                info={config.sky === "natural" ? "主亮星与实验瞳孔水平方向联动。" : "仅自然星点有单颗主目标；北斗由七点结构决定，瞳孔水平偏移归零。"}
                value={config.targetX}
                {...HORIZON_RANGES.targetX}
                disabled={config.sky !== "natural"}
                format={(v) => v.toFixed(2)}
                onChange={(targetX) => patch({ targetX })}
              />
              {config.eye === "lidDot" ? (
                <>
                  <LabRange label="下眼睑弧度" info="短而开放的 U 形；过长或过平会分别像嘴或困。" value={config.lidArc} {...HORIZON_RANGES.lidArc} format={(v) => v.toFixed(2)} onChange={(lidArc) => patch({ lidArc })} />
                  <LabRange label="下眼睑厚度" value={config.lidThickness} {...HORIZON_RANGES.lidThickness} format={(v) => v.toFixed(3)} onChange={(lidThickness) => patch({ lidThickness })} />
                  <LabRange label="下眼睑位置" info="只移动眼睑参照，不跟瞳孔整体搬。" value={config.lidY} {...HORIZON_RANGES.lidY} format={(v) => v.toFixed(2)} onChange={(lidY) => patch({ lidY })} />
                </>
              ) : (
                <LabRange
                  label="半眼眶开合"
                  info="只改变下方眼白月牙的高度；开太大或缩小瞳孔会惊呆。"
                  value={config.socketOpen}
                  {...HORIZON_RANGES.socketOpen}
                  format={(v) => v.toFixed(2)}
                  onChange={(socketOpen) => patch({ socketOpen })}
                />
              )}
            </SettingGroup>
          )}
          </>
          )}

          {config.subject !== "planet" && (
            <SettingGroup label="叶片">
              <SettingRow name="构图" info="whole 是斜举整叶；arc 是巨大叶面的局部长弧，不是把整叶继续放大。">
                <Segmented<NatureLeafLayout>
                  label="叶片构图"
                  value={config.leafLayout}
                  options={[
                    { value: "whole", label: "斜举整叶" },
                    { value: "arc", label: "巨大叶面局部弧" },
                  ]}
                  onChange={(leafLayout) => patch({ leafLayout })}
                />
              </SettingRow>
              <SettingRow name="表现方式" info="透光写实与干净矢量使用同一叶形数据；组合只加局部稀疏旋臂，不加亮核或数字 6。">
                <Segmented<NatureLeafMode>
                  label="叶片表现方式"
                  value={config.leafMode}
                  options={[
                    { value: "front", label: "透光写实" },
                    { value: "back", label: "干净矢量" },
                    { value: "branches", label: "主脉分支" },
                  ]}
                  onChange={(leafMode) => patch({ leafMode })}
                />
              </SettingRow>
              <LabRange label="叶片倾角" value={config.leafAngle} {...HORIZON_RANGES.leafAngle} format={(v) => `${v}°`} onChange={(leafAngle) => patch({ leafAngle })} />
              <LabRange label="叶宽" value={config.leafWidth} {...HORIZON_RANGES.leafWidth} format={(v) => v.toFixed(2)} onChange={(leafWidth) => patch({ leafWidth })} />
              <LabRange label="大齿数量" info="每侧 1–3 个宽圆齿；不是密集三角齿轮。" value={config.leafTeeth} {...HORIZON_RANGES.leafTeeth} format={(v) => `${v} 个`} onChange={(leafTeeth) => patch({ leafTeeth })} />
              <LabRange label="叶脉分支档" info="最多 1 主脉＋2 条二级分支；重复分支只作有限自相似视觉语言。" value={config.leafVeins} {...HORIZON_RANGES.leafVeins} format={(v) => `${v} 条`} onChange={(leafVeins) => patch({ leafVeins })} />
              <LabRange label="叶面透光强度" info="中轴亮带与叶缘衰减连续变化，不是简单降低绿色透明度。" value={config.leafShade} {...HORIZON_RANGES.leafShade} format={(v) => `${Math.round((v / 1.5) * 100)}%`} onChange={(leafShade) => patch({ leafShade })} />
              {config.subject === "leafSpiral" && (
                <>
                  <LabRange label="旋臂尺度" info={config.leafLayout === "arc" ? "旋臂焦点由可见中轴决定；非闭合、非对称、无亮核。" : "旋臂焦点跟叶尖移动；非闭合、非对称、无亮核。"} value={config.spiralScale} {...HORIZON_RANGES.spiralScale} format={(v) => v.toFixed(2)} onChange={(spiralScale) => patch({ spiralScale })} />
                  <LabRange label="稀疏星点" info="只增减沿外旋臂的小点；不生成 Astra 式粒子墙。" value={config.spiralDensity} {...HORIZON_RANGES.spiralDensity} format={(v) => v.toFixed(1)} onChange={(spiralDensity) => patch({ spiralDensity })} />
                </>
              )}
            </SettingGroup>
          )}

          {config.subject === "planet" && (
            <SettingGroup label="白球与星空">
            <LabRange label="球面明暗" info="生产白球采样后，按球面法线连续打光；不是平面白灰渐变。" value={config.shade} {...HORIZON_RANGES.shade} format={(v) => `${Math.round((v / 1.5) * 100)}%`} onChange={(shade) => patch({ shade })} />
            <SettingRow name="星空" info="藏蓝三段渐变始终保留；星座数据与星球是独立参数方向。">
              <Segmented<HorizonSky>
                label="星空类型"
                value={config.sky}
                options={[
                  { value: "natural", label: "自然星点" },
                  { value: "dipper", label: "北斗七星" },
                ]}
                onChange={(sky) => patch({ sky })}
              />
            </SettingRow>
          </SettingGroup>
          )}

          <details className="icon-lab-advanced">
            <summary>
              <Icon name="sliders" size={14} />
              {config.subject === "planet" ? "高级：倾角、高光、光向与裁切" : "高级：主体裁切"}
            </summary>
            <div className="set-group">
              {config.subject === "planet" && (
                <>
              <LabRange label="眼睛倾角" value={config.adjust.rotation} {...HORIZON_RANGES.rotation} format={(v) => `${v}°`} onChange={(rotation) => patchAdjust({ rotation })} />
              <LabRange
                label="高光大小"
                info={supportsEyeHighlight(config.eye) ? "0 为关闭；豆豆眼新增高光，圆亮眼缩放既有高光。" : "当前眼型没有可独立调整的高光。"}
                value={config.adjust.highlight}
                {...HORIZON_RANGES.highlight}
                disabled={!supportsEyeHighlight(config.eye)}
                format={(v) => `${Math.round(v * 100)}%`}
                onChange={(highlight) => patchAdjust({ highlight })}
              />
              <LabRange label="高光水平位置" value={config.adjust.highlightX} {...HORIZON_RANGES.highlightX} disabled={!supportsEyeHighlight(config.eye)} format={(v) => v.toFixed(2)} onChange={(highlightX) => patchAdjust({ highlightX })} />
              <LabRange label="高光垂直位置" value={config.adjust.highlightY} {...HORIZON_RANGES.highlightY} disabled={!supportsEyeHighlight(config.eye)} format={(v) => v.toFixed(2)} onChange={(highlightY) => patchAdjust({ highlightY })} />
              <LabRange label="光照方向" info="裁切球冠不会改变光向。" value={config.lightDirection} {...HORIZON_RANGES.lightDirection} format={(v) => `${v}°`} onChange={(lightDirection) => patch({ lightDirection })} />
              <LabRange
                label="自然星空 seed"
                info={config.sky === "natural" ? "自然星点按 seed 确定性生成，可复制参数重现。" : "仅自然星点可调整；切到北斗时由七点结构决定"}
                value={config.seed}
                min={1}
                max={999999}
                step={1}
                disabled={config.sky !== "natural"}
                format={(v) => String(Math.round(v))}
                onChange={(seed) => patch({ seed: Math.round(seed) })}
              />
                </>
              )}
              {/* 主体切换会改变 cap 的合法上限；重挂载避免 range value tracker 吞掉切回后的再次调整。 */}
              <LabRange key={config.subject} label="主体裁切高度" value={config.cap} {...(config.subject === "planet" ? HORIZON_RANGES.cap : { ...HORIZON_RANGES.cap, max: 0.45 })} format={(v) => `${Math.round(v * 100)}%`} onChange={(cap) => patch({ cap })} />
            </div>
          </details>

          <div className="icon-lab-feedback" aria-live="polite">
            {status !== null && (
              <span className={status.tone === "ok" ? "set-row-note" : "set-row-error"} role={status.tone === "error" ? "alert" : "status"}>
                {status.tone === "ok" && <Icon name="check" size={12} />}
                {status.text}
              </span>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}
