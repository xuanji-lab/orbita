import type { ImportSkillGroup, ImportSkillItem, ImportSkillMode, ImportSkillScope } from "@shared/import";
import type { Workspace } from "@shared/workspace";
import { Menu, type MenuItem } from "../../shell/Menu";
import { Disclosure, MoreRow } from "./MigrationStep.tsx";
import { SettingGroup, SettingRow } from "./SettingRow";
import { SelectButton, Switch } from "./SettingControls";
import { abbreviateHome } from "./migration-groups.ts";
import {
  DEFAULT_SKILL_SCOPE,
  isSelectableSkill,
  sameSkillScope,
  selectableSkills,
  skillGroupLabel,
  skillGroupNote,
  skillScopeLabel,
  skillScopeOptions,
  skillStatusLabel,
} from "./migration-skills.ts";
import { useT } from "../../locale.ts";

/** 展开的组里先列这么多条，其余收进「再显示 N 条」（与会话一组同一个数） */
const SKILLS_BEFORE_MORE = 8;

/**
 * Migration 页的技能一组。按源目录分组（Proma 一个工作区一组），重名先到先得。
 * 第一行是导入方式（复制 / 链接，默认复制，设计稿裁决 #6），说明写当前方式的后果；
 * 每个目录一行：可用范围菜单 + 开关（默认所有会话）；没有可导的目录只写原因。
 * 扫出来一个技能都没有时整组不出现——第 3 步那一行已经写了结果。
 */
export function SkillsGroup(props: {
  /** 有技能的目录（扫描结果里一个技能都没有的目录已滤掉） */
  groups: readonly ImportSkillGroup[];
  home: string;
  workspaces: readonly Workspace[];
  selected: ReadonlySet<string>;
  mode: ImportSkillMode;
  scopes: ReadonlyMap<string, ImportSkillScope>;
  expanded: ReadonlySet<string>;
  showAll: ReadonlySet<string>;
  disabled: boolean;
  onMode: (mode: ImportSkillMode) => void;
  onSet: (skills: readonly ImportSkillItem[], on: boolean) => void;
  onScope: (dir: string, scope: ImportSkillScope) => void;
  onToggleExpand: (dir: string) => void;
  onShowAll: (dir: string) => void;
}) {
  const t = useT();
  const { groups } = props;
  if (groups.length === 0) return null;
  const selectable = groups.flatMap(selectableSkills);
  const modeLabel = (mode: ImportSkillMode): string => (mode === "copy" ? t.migration.copy : t.migration.link);
  return (
    <SettingGroup label={t.migration.stepSkills}>
      <p className="set-row-desc mg-note">{t.migration.aboutSkillsBody}</p>
      {selectable.length > 0 && (
        <SettingRow
          name={t.migration.skillModeRow}
          info={props.mode === "copy" ? t.migration.skillsCopiedTip : t.migration.skillsLinkedTip}
        >
          <Menu
            items={(["copy", "link"] as const).map((mode): MenuItem => ({
              id: mode,
              label: modeLabel(mode),
              checked: props.mode === mode,
              onSelect: () => props.onMode(mode),
            }))}
            align="end"
            trigger={({ open, toggle }) => (
              <SelectButton open={open} disabled={props.disabled} title={t.migration.skillModeAria} onClick={toggle}>
                {modeLabel(props.mode)}
              </SelectButton>
            )}
          />
        </SettingRow>
      )}
      {groups.map((group) => (
        <SkillGroupRows
          key={group.dir}
          group={group}
          groups={groups}
          home={props.home}
          workspaces={props.workspaces}
          selected={props.selected}
          scope={props.scopes.get(group.dir) ?? DEFAULT_SKILL_SCOPE}
          expanded={props.expanded.has(group.dir)}
          showAll={props.showAll.has(group.dir)}
          disabled={props.disabled}
          onSet={props.onSet}
          onScope={(scope) => props.onScope(group.dir, scope)}
          onToggleExpand={() => props.onToggleExpand(group.dir)}
          onShowAll={() => props.onShowAll(group.dir)}
        />
      ))}
    </SettingGroup>
  );
}

function SkillGroupRows(props: {
  group: ImportSkillGroup;
  groups: readonly ImportSkillGroup[];
  home: string;
  workspaces: readonly Workspace[];
  selected: ReadonlySet<string>;
  scope: ImportSkillScope;
  expanded: boolean;
  showAll: boolean;
  disabled: boolean;
  onSet: (skills: readonly ImportSkillItem[], on: boolean) => void;
  onScope: (scope: ImportSkillScope) => void;
  onToggleExpand: () => void;
  onShowAll: () => void;
}) {
  const t = useT();
  const { group } = props;
  const selectable = selectableSkills(group);
  const picked = selectable.filter((skill) => props.selected.has(skill.dir)).length;
  const all = selectable.length > 0 && picked === selectable.length;
  const empty = selectable.length === 0;
  const scopeItems: MenuItem[] = skillScopeOptions(props.workspaces, t).map((option, index): MenuItem => ({
    id: `${index}`,
    label: option.label,
    ...(option.hint === undefined ? null : { hint: option.hint }),
    icon: option.scope.kind === "global" ? "globe" : option.scope.kind === "off" ? "circle-off" : "folder",
    checked: sameSkillScope(option.scope, props.scope),
    onSelect: () => props.onScope(option.scope),
  }));
  const visible = props.showAll ? group.skills : group.skills.slice(0, SKILLS_BEFORE_MORE);
  const label = skillGroupLabel(group, t);
  const expanded = props.expanded && !empty;

  return (
    <>
      <SettingRow
        name={empty ? label : <Disclosure label={label} expanded={expanded} onToggle={props.onToggleExpand} />}
        info={
          <span className="mg-facts">
            <span>{skillGroupNote(group, t)}</span>
            <span className="mg-wrap" title={group.dir}>
              {abbreviateHome(group.dir, props.home)}
            </span>
            <span>{empty ? t.migration.nothingNew : t.migration.groupPicked(picked, selectable.length)}</span>
          </span>
        }
      >
        {!empty && (
          <span className="set-inline">
            <Menu
              items={scopeItems}
              align="end"
              panelMinWidth={200}
              trigger={({ open, toggle }) => (
                <SelectButton open={open} disabled={props.disabled} title={t.migration.scopeTip} onClick={toggle}>
                  {skillScopeLabel(props.scope, props.workspaces, t)}
                </SelectButton>
              )}
            />
            <Switch
              label={t.migration.importSkillsFrom(label)}
              checked={picked > 0}
              disabled={props.disabled}
              onChange={() => props.onSet(selectable, !all)}
            />
          </span>
        )}
      </SettingRow>
      {expanded &&
        visible.map((skill) => {
          const status = skillStatusLabel(skill, props.groups, t);
          const can = isSelectableSkill(skill);
          const info = [skill.description, status ?? ""].filter((part) => part !== "").join(" · ");
          return (
            <SettingRow
              key={skill.dir}
              className="mg-kid"
              name={<span className="mg-title">{skill.slug}</span>}
              info={info === "" ? undefined : info}
            >
              <Switch
                label={skill.slug}
                checked={can && props.selected.has(skill.dir)}
                disabled={props.disabled || !can}
                onChange={(on) => props.onSet([skill], on)}
              />
            </SettingRow>
          );
        })}
      {expanded && group.skills.length > SKILLS_BEFORE_MORE && (
        <MoreRow hidden={group.skills.length - SKILLS_BEFORE_MORE} showAll={props.showAll} onClick={props.onShowAll} />
      )}
    </>
  );
}
