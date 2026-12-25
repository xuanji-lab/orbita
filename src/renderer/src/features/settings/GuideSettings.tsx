/**
 * 设置 › 新手引导页签：全屏引导的唯一常驻入口。
 * 第一组只有一行「从头看」；下面是整张章节目录——入门篇 / 进阶篇 / 附录三组，
 * 点任意一章全屏打开到那一章的章首页（← 仍能翻回上一章）。
 * 章节行整行是按钮；章号放在行尾、chevron 之前，行名与别的设置页的行名同一条左边。
 */
import { Icon } from "../../shell/Icon";
import { PanelButton } from "../../shell/RightPanel";
import { useT } from "../../locale.ts";
import { GUIDE } from "../onboarding/onboarding-pages.ts";
import { guideParts, startIndexOfChapter } from "../onboarding/onboarding-nav.ts";
import { SettingGroup, SettingRow } from "./SettingRow";

export function GuideSettings(props: {
  /** 设置里的 onboardingSeen：只决定说明里那半句，不限制重看 */
  seen: boolean;
  /** 全屏打开引导，从摊平后的第几页开始（0 = 从头） */
  onOpen: (startAt: number) => void;
}) {
  const t = useT();
  const copy = t.onboarding;
  return (
    <div className="set-page">
      <SettingGroup label={t.settings.guideTourLabel}>
        <SettingRow
          name={t.settings.guideTour}
          info={`${t.settings.guideLead} · ${props.seen ? t.settings.guideSeen : t.settings.guideUnseen}`}
        >
          <PanelButton onClick={() => props.onOpen(0)}>
            <Icon name="play" size={14} />
            {t.settings.guideStart}
          </PanelButton>
        </SettingRow>
      </SettingGroup>
      {guideParts(GUIDE).map((group) => (
        <SettingGroup key={group.part} label={copy.parts[group.part].name}>
          {group.chapters.map((chapter) => {
            const text = copy.chapters[chapter.id];
            return (
              <button
                key={chapter.id}
                type="button"
                className="set-row set-guide-row"
                aria-label={t.settings.guideChapterOpen(text.name)}
                onClick={() => props.onOpen(startIndexOfChapter(GUIDE, chapter.id))}
              >
                <span className="set-row-head">
                  <span className="set-row-name">{text.name}</span>
                  <span className="set-row-desc">{text.blurb}</span>
                </span>
                <span className="set-guide-no">{chapter.no}</span>
                <Icon name="chevron-right" size={16} className="set-guide-go" />
              </button>
            );
          })}
        </SettingGroup>
      ))}
    </div>
  );
}
