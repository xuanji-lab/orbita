import { useEffect, useRef, useState } from "react";
import { ANSWER_PREFERENCE_MAX_LENGTH, type AppSettings, type SettingsPatch } from "@shared/settings";
import type { Workspace } from "@shared/workspace";
import { Icon } from "../../shell/Icon";
import { Menu } from "../../shell/Menu";
import { useT } from "../../locale.ts";
import { draftToCommit } from "./preference-draft.ts";
import { SettingGroup } from "./SettingRow";

export function PreferencesSettings(props: {
  settings: AppSettings;
  workspaces: readonly Workspace[];
  onChange: (patch: SettingsPatch) => void;
}) {
  const t = useT();
  const copy = t.settings.preferences;
  const stored = props.settings.workspaceAnswerPreferences ?? {};
  // 刚点「添加」、还没写下字的工作区：空文本不落盘，只在这一页里占着一格
  const [added, setAdded] = useState<readonly string[]>([]);
  const shown = props.workspaces.filter((workspace) => stored[workspace.id] !== undefined || added.includes(workspace.id));
  const addable = props.workspaces.filter((workspace) => !shown.includes(workspace));
  const setWorkspace = (id: string, text: string): void =>
    props.onChange({ workspaceAnswerPreferences: { [id]: text } });
  return (
    <div className="set-page">
      <SettingGroup label={copy.global}>
        <div className="pref-block">
          <p className="set-row-desc pref-lead">{copy.lead}</p>
          <PreferenceText
            label={copy.globalAria}
            value={props.settings.answerPreference ?? ""}
            onCommit={(text) => props.onChange({ answerPreference: text })}
          />
        </div>
      </SettingGroup>
      <SettingGroup label={copy.workspaces}>
        {shown.map((workspace) => (
          <div key={workspace.id} className="pref-block pref-entry">
            <div className="pref-entry-head">
              <span className="set-row-name">{workspace.name}</span>
              <button
                type="button"
                className="quiet-control pref-btn"
                onClick={() => {
                  setAdded((ids) => ids.filter((id) => id !== workspace.id));
                  setWorkspace(workspace.id, "");
                }}
              >
                {copy.remove}
              </button>
            </div>
            <PreferenceText
              label={copy.workspaceAria(workspace.name)}
              value={stored[workspace.id] ?? ""}
              autoFocus={added.includes(workspace.id) && stored[workspace.id] === undefined}
              onCommit={(text) => setWorkspace(workspace.id, text)}
            />
          </div>
        ))}
        <div className="pref-add">
          <Menu
            items={addable.map((workspace) => ({
              id: workspace.id,
              label: workspace.name,
              onSelect: () => setAdded((ids) => [...ids, workspace.id]),
            }))}
            trigger={({ toggle }) => (
              <button type="button" className="quiet-control pref-btn" onClick={toggle} disabled={addable.length === 0}>
                <Icon name="plus" size={14} />
                {copy.add}
              </button>
            )}
          />
        </div>
      </SettingGroup>
    </div>
  );
}

/**
 * 一层偏好的文本框：本地草稿，失焦、离开这一页、关窗时写设置；
 * 设置从别处变了（agent 的 update_preferences）就换成新值
 */
function PreferenceText(props: {
  label: string;
  value: string;
  autoFocus?: boolean;
  onCommit: (text: string) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState(props.value);
  const lastCommitted = useRef<string | null>(null);
  const latest = useRef({ draft, value: props.value, onCommit: props.onCommit });
  latest.current = { draft, value: props.value, onCommit: props.onCommit };
  const commit = (): void => {
    const { draft: text, value, onCommit } = latest.current;
    const next = draftToCommit(text, value, lastCommitted.current);
    if (next === null) return;
    lastCommitted.current = next;
    onCommit(next);
  };
  useEffect(() => {
    lastCommitted.current = null;
    setDraft(props.value);
  }, [props.value]);
  useEffect(() => {
    window.addEventListener("pagehide", commit);
    return () => {
      window.removeEventListener("pagehide", commit);
      commit();
    };
  }, []);
  return (
    <>
      <textarea
        className="text-field pref-text"
        aria-label={props.label}
        rows={4}
        maxLength={ANSWER_PREFERENCE_MAX_LENGTH}
        autoFocus={props.autoFocus}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
      />
      <span className="set-row-desc">{t.settings.preferences.count(draft.length, ANSWER_PREFERENCE_MAX_LENGTH)}</span>
    </>
  );
}
