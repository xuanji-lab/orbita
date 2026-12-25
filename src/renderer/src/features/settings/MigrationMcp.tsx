import type { ImportMcpItem } from "@shared/import";
import { isSelectableMcp, mcpOriginLabel, mcpStatusLabel } from "./migration-mcp.ts";
import { Fact } from "./MigrationStep.tsx";
import { SettingGroup, SettingRow } from "./SettingRow";
import { Switch } from "./SettingControls";
import { useT } from "../../locale.ts";

/**
 * Migration 页的 MCP 服务一组：一个名字一行（同名的多份按来源顺序取第一份，出处都写上）。
 * 导进来一律停用（设计稿裁决 #7）——这是这组唯一需要说的话，放在组首一句。
 * 配置里带 headers / env 的，说明里挂一把钥匙：它们会原样带过来，密钥也在里面。
 * 扫出来一个都没有时整组不出现——第 4 步那一行已经写了结果。
 */
export function McpGroup(props: {
  items: readonly ImportMcpItem[];
  home: string;
  selected: ReadonlySet<string>;
  disabled: boolean;
  onSet: (names: readonly string[], on: boolean) => void;
}) {
  const t = useT();
  if (props.items.length === 0) return null;
  return (
    <SettingGroup label={t.migration.stepMcp}>
      <p className="set-row-desc mg-note">{t.migration.addedOffTip}</p>
      {props.items.map((item) => {
        const can = isSelectableMcp(item);
        const status = mcpStatusLabel(item, t);
        return (
          <SettingRow
            key={item.name}
            name={item.name}
            info={
              <span className="mg-facts">
                <span>{mcpOriginLabel(item.origins, props.home, t)}</span>
                {item.detail !== "" && (
                  <span className="mg-wrap" title={item.detail}>
                    {item.detail}
                  </span>
                )}
                {status !== null ? (
                  <span>{status}</span>
                ) : (
                  item.carriesSecrets && (
                    <Fact icon="key" tip={item.transport === "http" ? t.migration.headersTip : t.migration.envTip}>
                      {item.transport === "http" ? t.migration.headers : t.migration.env}
                    </Fact>
                  )
                )}
              </span>
            }
          >
            <Switch
              label={t.migration.importItem(item.name)}
              checked={can && props.selected.has(item.name)}
              disabled={props.disabled || !can}
              onChange={(on) => props.onSet([item.name], on)}
            />
          </SettingRow>
        );
      })}
    </SettingGroup>
  );
}
