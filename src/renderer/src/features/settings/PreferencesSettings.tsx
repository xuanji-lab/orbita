import { useEffect, useRef, useState } from "react";
import { ANSWER_PREFERENCE_MAX_LENGTH, type AppSettings, type SettingsPatch } from "@shared/settings";
import type { Workspace } from "@shared/workspace";
import { Menu } from "../../shell/Menu";
import { PanelButton } from "../../shell/RightPanel";
import { useT } from "../../locale.ts";
import { draftToCommit } from "./preference-draft.ts";
import { SettingGroup, SettingRow } from "./SettingRow";

export function PreferencesSettings(props: {
  settings: AppSettings;
  workspaces: readonly Workspace[];
  onChange: (patch: SettingsPatch) => void;
}) {
  const t = useT();
  const copy = t.settings.preferences;
  const stored = props.settings.workspaceAnswerPreferences ?? {};
  // 刚点「添加」、还没写下字的工作区：空文本不落盘，只在这一页里占着一行
  const [added, setAdded] = useState<readonly string[]>([]);
  const shown = props.workspaces.filter((workspace) => stored[workspace.id] !== undefined || added.includes(workspace.id));
  const addable = props.workspaces.filter((workspace) => !shown.includes(workspace));
  const setWorkspace = (id: string, text: string): void => props.onChange({ workspaceAnswerPreferences: { [id]: text } });
  return (
    <div className="set-page pref-page">
      <SettingGroup label={copy.global}>
        <PreferenceRow
          name={copy.globalName}
          info={copy.lead}
          label={copy.globalAria}
          value={props.settings.answerPreference ?? ""}
          onCommit={(text) => props.onChange({ answerPreference: text })}
        />
      </SettingGroup>
      <SettingGroup label={copy.workspaces}>
        {shown.map((workspace) => (
          <PreferenceRow
            key={workspace.id}
            name={workspace.name}
            label={copy.workspaceAria(workspace.name)}
            value={stored[workspace.id] ?? ""}
            autoFocus={added.includes(workspace.id) && stored[workspace.id] === undefined}
            onCommit={(text) => setWorkspace(workspace.id, text)}
            onRemove={() => {
              setAdded((ids) => ids.filter((id) => id !== workspace.id));
              setWorkspace(workspace.id, "");
            }}
          />
        ))}
        <SettingRow name={copy.addName} info={props.workspaces.length === 0 ? copy.noWorkspaces : copy.addInfo}>
          <Menu
            align="end"
            items={addable.map((workspace) => ({
              id: workspace.id,
              label: workspace.name,
              onSelect: () => setAdded((ids) => [...ids, workspace.id]),
            }))}
            trigger={({ toggle }) => (
              <PanelButton onClick={toggle} disabled={addable.length === 0}>
                {copy.add}
              </PanelButton>
            )}
          />
        </SettingRow>
      </SettingGroup>
    </div>
  );
}

/**
 * 一层偏好：行尾是字数与「移除」，文本框占满行下方；本地草稿，失焦、离开这一页、关窗时写设置；
 * 设置从别处变了（agent 的 update_preferences）就换成新值
 */
function PreferenceRow(props: {
  name: string;
  info?: string;
  label: string;
  value: string;
  autoFocus?: boolean;
  onCommit: (text: string) => void;
  onRemove?: () => void;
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
    <SettingRow
      name={props.name}
      {...(props.info === undefined ? {} : { info: props.info })}
      below={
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
      }
    >
      <span className="pref-foot">
        <span className="set-row-hint">{t.settings.preferences.count(draft.length, ANSWER_PREFERENCE_MAX_LENGTH)}</span>
        {props.onRemove !== undefined && <PanelButton onClick={props.onRemove}>{t.settings.preferences.remove}</PanelButton>}
      </span>
    </SettingRow>
  );
}
