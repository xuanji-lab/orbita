import "./app-icon.css";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  APP_ICON_BUILTIN_PLANETS,
  APP_ICON_EYE_SIZE,
  APP_ICON_EYE_STYLES,
  APP_ICON_OUTER_SIZES,
  APP_ICON_OUTERS,
  APP_ICON_SIZE_MIN,
  APP_ICON_UPLOAD_MAX_SIDE,
  APP_ICON_UPLOAD_MODES,
  DEFAULT_APP_ICON_DESIGN,
  clampPlanetSize,
  planetSizeOf,
  type AppIconDesign,
  type AppIconOuter,
  type AppIconPlanet,
  type AppIconUploadMode,
} from "@shared/app-icon";
import type { SettingsPatch } from "@shared/settings";
import type { Workspace } from "@shared/workspace";
import { api } from "../../../api";
import { useT } from "../../../locale.ts";
import { Icon } from "../../../shell/Icon";
import { galaxyDesigns } from "../../galaxy-designer/useGalaxyDesign.ts";
import { SettingGroup, SettingRow } from "../SettingRow";
import { Segmented } from "../SettingControls";
import { agentSurfaceKey, withSurfaceKey } from "./follow.ts";
import { DESKTOP_DARK, DESKTOP_LIGHT, EYE_PRESETS, css, rgbToHex } from "./graphics.ts";
import { BUILTIN_SOURCES, agentPlanets, agentSource, agentSurfaceOf, planetPixels, sourceOf, uploadSource } from "./planets.ts";
import { eyeSwatch, iconParamsOf, iconPngBytes, normalizeUpload, planetThumb, renderIcon512, renderSmallIcons, type PlanetSource } from "./render.ts";

const SMALL_SIZES = [128, 64, 32] as const;

/** 比较「画出来一样不一样」：指纹不算（它只是跟随用的记账） */
function sameLook(a: AppIconDesign | undefined, b: AppIconDesign): boolean {
  if (a === undefined) return false;
  const strip = (d: AppIconDesign): AppIconDesign => (d.planet.kind === "agent" ? { ...d, planet: { kind: "agent", workspaceId: d.planet.workspaceId } } : d);
  return JSON.stringify({ ...strip(a), size: planetSizeOf(a) }) === JSON.stringify({ ...strip(b), size: planetSizeOf(b) });
}

function samePlanet(a: AppIconPlanet, b: AppIconPlanet): boolean {
  if (a.kind === "builtin" && b.kind === "builtin") return a.id === b.id;
  if (a.kind === "agent" && b.kind === "agent") return a.workspaceId === b.workspaceId;
  return a.kind === "upload" && b.kind === "upload";
}

/** 星球缩略图：按来源异步解码一次 */
function PlanetThumb(props: { source: PlanetSource | null }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setSrc(null);
    if (props.source !== null) {
      void planetPixels(props.source)
        .then((planet) => {
          if (live) setSrc(planetThumb(planet, 80));
        })
        .catch(() => undefined);
    }
    return () => {
      live = false;
    };
  }, [props.source?.id]);
  return src === null ? <span className="aic-thumb aic-thumb-empty" /> : <img className="aic-thumb" src={src} alt="" />;
}

/**
 * 设置 › 外观 › 应用图标：DIY 编辑器。草稿只在本地，点「应用」才画 512 PNG 交主进程并写进设置；
 * 「恢复默认」删缓存、回到打包图标。
 */
export function AppIconSettings(props: {
  applied: AppIconDesign | undefined;
  workspaces: readonly Workspace[];
  onChange: (patch: SettingsPatch) => void;
}) {
  const t = useT();
  const x = t.settings.appIcon;
  const [draft, setDraft] = useState<AppIconDesign>(props.applied ?? DEFAULT_APP_ICON_DESIGN);
  const [upload, setUpload] = useState<string | null>(null);
  const [uploadMode, setUploadMode] = useState<AppIconUploadMode>(props.applied?.planet.kind === "upload" ? props.applied.planet.mode : "sphere");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [galaxyTick, setGalaxyTick] = useState(0);
  const bigRef = useRef<HTMLCanvasElement>(null);
  const smallRefs = useRef(new Map<string, HTMLCanvasElement>());
  const fileRef = useRef<HTMLInputElement>(null);

  // 星系稿变了（面板里换了形象、窗口回前台重读）：主智能体列表与预览跟上
  useEffect(() => galaxyDesigns.subscribe(() => setGalaxyTick((n) => n + 1)), []);
  useEffect(() => {
    void api.appIcon.readUpload().then((result) => {
      if (result.ok) setUpload(result.dataUrl);
    });
  }, []);

  const agents = useMemo(() => agentPlanets(props.workspaces), [props.workspaces, galaxyTick]);
  const eyeSwatches = useMemo(() => new Map(APP_ICON_EYE_STYLES.map((style) => [style, eyeSwatch(style, 88)])), []);
  const source = useMemo(() => sourceOf(draft.planet, upload), [draft.planet, upload, galaxyTick]);
  const missing = source === null ? (draft.planet.kind === "upload" ? x.uploadMissing : x.agentMissing) : null;
  const size = planetSizeOf(draft);
  const sizeMax = APP_ICON_OUTER_SIZES[draft.outer].max;
  const dirty = !sameLook(props.applied, draft);
  const customColor = draft.eyeColor !== "auto" && !EYE_PRESETS.some((rgb) => rgbToHex(rgb) === draft.eyeColor.toLowerCase()) ? draft.eyeColor : null;

  // 预览：参数一变就在下一帧重画（同一帧里连着改只画最后一次）
  useEffect(() => {
    let live = true;
    const frame = requestAnimationFrame(() => {
      void planetPixels(source ?? BUILTIN_SOURCES.white).then(async (planet) => {
        if (!live) return;
        const params = iconParamsOf(draft, planet);
        if (bigRef.current !== null) await renderIcon512(params, bigRef.current);
        if (!live) return;
        const smalls = await renderSmallIcons(params);
        if (!live) return;
        for (const [key, target] of smallRefs.current) {
          const px = Number(key.split(":")[1]) as 128 | 64 | 32;
          const g = target.getContext("2d");
          if (g === null) continue;
          g.clearRect(0, 0, px, px);
          g.drawImage(smalls[px], 0, 0);
        }
      });
    });
    return () => {
      live = false;
      cancelAnimationFrame(frame);
    };
  }, [draft, source]);

  const patch = (next: Partial<AppIconDesign>): void => {
    setStatus(null);
    setDraft((current) => ({ ...current, ...next }));
  };
  const setSize = (value: number): void => {
    setStatus(null);
    setDraft((current) => ({ ...current, sizes: { ...current.sizes, [current.outer]: clampPlanetSize(current.outer, value) } }));
  };

  const pickFile = (file: File): void => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") return;
      void normalizeUpload(reader.result, APP_ICON_UPLOAD_MAX_SIDE)
        .then(async ({ png, dataUrl }) => {
          const result = await api.appIcon.saveUpload({ png });
          if (!result.ok) {
            setStatus({ tone: "error", text: x.uploadFailed(result.error) });
            return;
          }
          setUpload(dataUrl);
          patch({ planet: { kind: "upload", mode: uploadMode } });
        })
        .catch((error: unknown) => setStatus({ tone: "error", text: x.uploadFailed(error instanceof Error ? error.message : String(error)) }));
    };
    reader.readAsDataURL(file);
  };

  const apply = async (): Promise<void> => {
    setBusy(true);
    setStatus(null);
    try {
      const planet = await planetPixels(source ?? BUILTIN_SOURCES.white);
      const png = await iconPngBytes(iconParamsOf(draft, planet));
      const result = await api.appIcon.apply({ png });
      if (!result.ok) {
        setStatus({ tone: "error", text: x.failed(result.error) });
        return;
      }
      // 继承主智能体：记下这张地表的指纹，之后它换了形象图标自动跟（useAppIconFollow）
      const surface = draft.planet.kind === "agent" ? agentSurfaceOf(draft.planet.workspaceId) : null;
      props.onChange({ appIcon: surface !== null && surface !== undefined ? withSurfaceKey(draft, agentSurfaceKey(surface)) : draft });
      setStatus({ tone: "ok", text: x.applied });
    } catch (error) {
      setStatus({ tone: "error", text: x.failed(error instanceof Error ? error.message : String(error)) });
    } finally {
      setBusy(false);
    }
  };

  const reset = async (): Promise<void> => {
    setBusy(true);
    setStatus(null);
    try {
      const result = await api.appIcon.reset();
      if (!result.ok) {
        setStatus({ tone: "error", text: x.failed(result.error) });
        return;
      }
      props.onChange({ appIcon: null });
      setDraft(DEFAULT_APP_ICON_DESIGN);
      setStatus({ tone: "ok", text: x.resetDone });
    } finally {
      setBusy(false);
    }
  };

  const planetTile = (key: string, planet: AppIconPlanet, label: string, tileSource: PlanetSource | null) => (
    <button
      key={key}
      type="button"
      className="aic-tile"
      aria-pressed={samePlanet(draft.planet, planet)}
      title={label}
      onClick={() => patch({ planet })}
    >
      <PlanetThumb source={tileSource} />
      <span className="aic-tile-label">{label}</span>
    </button>
  );

  return (
    <SettingGroup label={x.group}>
      <div className="aic-stage">
        <canvas ref={bigRef} className="aic-big" width={512} height={512} role="img" aria-label={x.preview} />
        <div className="aic-desktops">
          <p className="aic-intro">{x.intro}</p>
          {([["dark", x.previewDark, DESKTOP_DARK], ["light", x.previewLight, DESKTOP_LIGHT]] as const).map(([id, label, color]) => (
            <figure key={id} className="aic-desktop">
              {/* 桌面底色是模拟的壁纸（图形数据，不随主题变），见 graphics.ts */}
              <div className="aic-desktop-strip" style={{ background: css(color) }}>
                {SMALL_SIZES.map((px) => (
                  <canvas
                    key={px}
                    width={px}
                    height={px}
                    style={{ width: px, height: px }}
                    ref={(node) => {
                      const key = `${id}:${px}`;
                      if (node === null) smallRefs.current.delete(key);
                      else smallRefs.current.set(key, node);
                    }}
                  />
                ))}
              </div>
              <figcaption className="aic-desktop-label">
                {label} · {SMALL_SIZES.join(" / ")}
              </figcaption>
            </figure>
          ))}
        </div>
      </div>

      <SettingRow name={x.planet} info={missing ?? x.planetInfo}>
        <div className="aic-tiles">
          {APP_ICON_BUILTIN_PLANETS.map((id) => planetTile(`builtin:${id}`, { kind: "builtin", id }, x.builtin[id] ?? id, BUILTIN_SOURCES[id]))}
          {agents.map((agent) =>
            planetTile(`agent:${agent.workspaceId}`, { kind: "agent", workspaceId: agent.workspaceId }, agent.name, agentSource(agent.workspaceId, agent.surface)),
          )}
          {upload !== null && planetTile("upload", { kind: "upload", mode: uploadMode }, x.uploaded, uploadSource(upload, uploadMode))}
          <button type="button" className="aic-tile aic-tile-add" title={x.upload} onClick={() => fileRef.current?.click()}>
            <span className="aic-thumb aic-thumb-add">
              <Icon name="image-plus" size={16} />
            </span>
            <span className="aic-tile-label">{x.upload}</span>
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file !== undefined) pickFile(file);
            }}
          />
        </div>
        {agents.length === 0 && <span className="set-row-hint aic-hint">{x.agentNone}</span>}
        {draft.planet.kind === "agent" && source !== null && <span className="set-row-hint aic-hint">{x.followNote}</span>}
      </SettingRow>

      {draft.planet.kind === "upload" && (
        <SettingRow name={x.uploadMode} info={x.uploadModeInfo}>
          <Segmented<AppIconUploadMode>
            label={x.uploadMode}
            value={uploadMode}
            options={APP_ICON_UPLOAD_MODES.map((mode) => ({ value: mode, label: x.uploadModes[mode] ?? mode }))}
            onChange={(mode) => {
              setUploadMode(mode);
              patch({ planet: { kind: "upload", mode } });
            }}
          />
        </SettingRow>
      )}

      <SettingRow name={x.outer} info={x.outerInfo}>
        <Segmented<AppIconOuter>
          label={x.outer}
          value={draft.outer}
          options={APP_ICON_OUTERS.map((outer) => ({ value: outer, label: x.outers[outer] ?? outer }))}
          onChange={(outer) => patch({ outer })}
        />
      </SettingRow>

      <SettingRow name={x.size} info={x.sizeInfo(x.sizeValue(sizeMax))}>
        <span className="aic-slider">
          <input
            type="range"
            className="gd-range"
            min={APP_ICON_SIZE_MIN}
            max={sizeMax}
            step={0.01}
            value={size}
            aria-label={x.size}
            onChange={(event) => setSize(Number(event.target.value))}
          />
          <span className="aic-slider-value">{x.sizeValue(size)}</span>
        </span>
      </SettingRow>

      <SettingRow name={x.eyes}>
        <div className="aic-tiles aic-eyes">
          {APP_ICON_EYE_STYLES.map((style) => (
            <button key={style} type="button" className="aic-tile" aria-pressed={draft.eye === style} title={x.eyeStyles[style]} onClick={() => patch({ eye: style })}>
              <img className="aic-eye" src={eyeSwatches.get(style)} alt="" />
              <span className="aic-tile-label">{x.eyeStyles[style] ?? style}</span>
            </button>
          ))}
        </div>
      </SettingRow>

      <SettingRow name={x.eyeColor} info={x.eyeColorInfo}>
        <span className="aic-colors">
          <Segmented<"auto" | "custom">
            label={x.eyeColor}
            value={draft.eyeColor === "auto" ? "auto" : "custom"}
            options={[{ value: "auto", label: x.eyeColorAuto }]}
            onChange={() => patch({ eyeColor: "auto" })}
          />
          {EYE_PRESETS.map((rgb) => {
            const hex = rgbToHex(rgb);
            return (
              <button
                key={hex}
                type="button"
                className="aic-swatch"
                aria-pressed={draft.eyeColor.toLowerCase() === hex}
                aria-label={x.eyeColorPreset(hex)}
                title={x.eyeColorPreset(hex)}
                style={{ background: css(rgb) }}
                onClick={() => patch({ eyeColor: hex })}
              />
            );
          })}
          {/* 自定义色：系统取色器藏在圈里；选过自定义色时圈里就是那个颜色，否则是一支画笔 */}
          <label
            className="aic-swatch aic-swatch-custom"
            title={x.eyeColorCustom}
            data-active={customColor !== null}
            style={customColor === null ? undefined : { background: customColor }}
          >
            {customColor === null && <Icon name="paintbrush" size={12} />}
            <input
              type="color"
              aria-label={x.eyeColorCustom}
              value={customColor ?? rgbToHex(EYE_PRESETS[0] ?? [0, 0, 0])}
              onChange={(event) => patch({ eyeColor: event.target.value as `#${string}` })}
            />
          </label>
        </span>
      </SettingRow>

      <SettingRow name={x.eyeSize}>
        <span className="aic-slider">
          <input
            type="range"
            className="gd-range"
            min={APP_ICON_EYE_SIZE.min}
            max={APP_ICON_EYE_SIZE.max}
            step={0.02}
            value={draft.eyeSize}
            aria-label={x.eyeSize}
            disabled={draft.eye === "none"}
            onChange={(event) => patch({ eyeSize: Number(event.target.value) })}
          />
          <span className="aic-slider-value">{x.eyeSizeValue(draft.eyeSize)}</span>
        </span>
      </SettingRow>

      <SettingRow
        name={x.actions}
        info={x.macNote}
        note={
          status === null ? (
            !dirty ? <span className="set-row-note">{x.unchanged}</span> : null
          ) : status.tone === "ok" ? (
            <span className="set-row-note">
              <Icon name="check" size={12} />
              {status.text}
            </span>
          ) : (
            <span className="set-row-error">{status.text}</span>
          )
        }
      >
        <span className="aic-actions">
          <button type="button" className="upd-btn quiet-control" disabled={busy || props.applied === undefined} onClick={() => void reset()}>
            <Icon name="rotate-ccw" size={14} />
            {x.reset}
          </button>
          <button type="button" className="upd-btn btn-accent" disabled={busy || !dirty} onClick={() => void apply()}>
            {busy ? x.applying : x.apply}
          </button>
        </span>
      </SettingRow>
    </SettingGroup>
  );
}
