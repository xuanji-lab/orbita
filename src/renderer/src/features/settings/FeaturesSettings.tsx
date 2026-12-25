import "./features-settings.css";
import { effectiveLanguage, featureOn, type AppSettings, type SettingsPatch } from "@shared/settings";
import { FEATURE_PRESETS, FEATURE_SWITCHES, presetPatch } from "../../feature-switches.ts";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { Switch } from "./SettingControls";

export function FeaturesSettings(props: { settings: AppSettings; onChange: (patch: SettingsPatch) => void }) {
  const t = useT();
  const copy = t.settings.features;
  const language = effectiveLanguage(props.settings.language);
  return (
    <div className="set-page">
      <p className="feat-lead">{copy.lead}</p>
      <div className="feat-presets" role="group" aria-label={copy.presetsAria}>
        {FEATURE_PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            className="feat-preset"
            onClick={() => props.onChange({ features: presetPatch(preset) })}
          >
            {copy.presets[preset]}
          </button>
        ))}
      </div>
      <div className="feat-cards">
        {FEATURE_SWITCHES.filter((feature) => feature.built).map((feature) => {
          const title = feature.title[language];
          return (
            <div key={feature.id} className="feat-card">
              <div className="feat-card-head">
                <Icon name={feature.icon} size={16} strokeWidth={1.8} />
                <span className="feat-card-title">{title}</span>
                <Switch
                  label={title}
                  checked={featureOn(props.settings, feature.id)}
                  onChange={(next) => props.onChange({ features: { [feature.id]: next } })}
                />
              </div>
              <p className="feat-card-line">{feature.line[language]}</p>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 记忆库页签顶上的一行：记忆关着时说清楚，并给一个就地打开的按钮 */
export function MemoryOffNotice(props: { onTurnOn: () => void }) {
  const copy = useT().settings.features;
  return (
    <div className="feat-off-notice" role="status">
      <p className="feat-lead">{copy.memoryOff}</p>
      <button type="button" className="feat-preset" onClick={props.onTurnOn}>
        {copy.memoryTurnOn}
      </button>
    </div>
  );
}
