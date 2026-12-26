import "./features-settings.css";
import { effectiveLanguage, featureOn, type AppSettings, type SettingsPatch } from "@shared/settings";
import { FEATURE_PRESETS, FEATURE_SWITCHES, matchingPreset, presetPatch } from "../../feature-switches.ts";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { Switch } from "./SettingControls";
import { WallGroupHead, WallToolbar } from "./WallToolbar";

export function FeaturesSettings(props: { settings: AppSettings; onChange: (patch: SettingsPatch) => void }) {
  const t = useT();
  const copy = t.settings.features;
  const language = effectiveLanguage(props.settings.language);
  const current = matchingPreset(props.settings);
  return (
    <div className="wall-page feat-page">
      <div className="wall">
        <section className="pv-wall-group">
          <WallGroupHead title={t.settings.tabs.features} />
          <p className="exp-lead">{copy.lead}</p>
          <WallToolbar label={copy.presetsLabel}>
            <span className="feat-presets-label">{copy.presetsLabel}</span>
            {FEATURE_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className="wall-btn"
                aria-pressed={current === preset}
                onClick={() => props.onChange({ features: presetPatch(preset) })}
              >
                <span className="wall-btn-label">{copy.presets[preset]}</span>
              </button>
            ))}
          </WallToolbar>
          <div className="pv-cards large feat-cards">
            {FEATURE_SWITCHES.filter((feature) => feature.built).map((feature) => {
              const title = feature.title[language];
              return (
                <div key={feature.id} className="pv-vcard feat-card" data-feature={feature.id}>
                  <span className="pv-vcard-top">
                    <span className="feat-card-title">
                      <Icon name={feature.icon} size={16} strokeWidth={1.8} />
                      <span className="pv-vcard-name">{title}</span>
                    </span>
                    <span className="pv-card-switch">
                      <Switch
                        label={title}
                        checked={featureOn(props.settings, feature.id)}
                        onChange={(next) => props.onChange({ features: { [feature.id]: next } })}
                      />
                    </span>
                  </span>
                  <span className="pv-vcard-note">{feature.line[language]}</span>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}

export function MemoryOffNotice(props: { onTurnOn: () => void }) {
  const copy = useT().settings.features;
  return (
    <div className="feat-off-notice" role="status">
      <p className="exp-lead">{copy.memoryOff}</p>
      <button type="button" className="wall-btn" onClick={props.onTurnOn}>
        <span className="wall-btn-label">{copy.memoryTurnOn}</span>
      </button>
    </div>
  );
}
