/**
 * 「这份记录不是本机的」（2026-12-19）：共享工作区里打开的会话——别人本机会话同步来的只读副本（mirror），或互联电脑上的
 * Claude Code 会话（cloud）——记录里的路径都是**别的机器**上的。对话区里凡是会按路径打开 / 预览 / 读本机文件的入口
 * （回答里的本地图与链接、图片签、引用编号、结尾产物卡、过程缩略图、轮尾卡的文件行、大图里的原图、子会话 / 任务跳转、
 * 按会话 id 读本机账本的钩子）在它在场时一律不碰本机盘：换成一句「这个文件在 X 上，没有同步，这里打不开」。
 *
 * 为什么不是靠白名单兜：文件白名单（fs:roots）按会话 id 现算本机的根，外来的会话 id 照样拿到本机的家目录工作区与
 * 附件根——外来路径碰巧在本机存在就会被读出来、打开、在访达里显示（入口清单见报告）。所以在 ChatView 这一层就断：
 * 外来记录不给文件范围（ChatFileScopeContext 为 null），各入口再看这个上下文换成说明。
 *
 * 由 RemoteChat 提供；本地会话不提供（null），行为与没有它时一样。
 */
import { createContext, useContext } from "react";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";

export type ForeignTranscript =
  /** 某人本机会话的副本：owner 是主人自己起的名字；mine = 我另一台电脑上的；名册里查不到时 owner 为 null */
  | { kind: "mirror"; owner: string | null; mine: boolean }
  /** 互联电脑上的 Claude Code 会话 */
  | { kind: "cloud"; host: string };

export const ForeignTranscriptContext = createContext<ForeignTranscript | null>(null);

export function useForeignTranscript(): ForeignTranscript | null {
  return useContext(ForeignTranscriptContext);
}

/** 「在 X 上」：主人的电脑 / 我的另一台电脑 / 互联电脑 */
export function foreignWhere(foreign: ForeignTranscript, t: Messages): string {
  if (foreign.kind === "cloud") return t.remoteMirror.whereCloud(foreign.host);
  if (foreign.mine) return t.remoteMirror.whereMine;
  return foreign.owner === null ? t.remoteMirror.whereUnknown : t.remoteMirror.whereOwner(foreign.owner);
}

/** 外来记录里的一个文件引用：只显示名字与一句说明，不可点、不读盘。悬停给完整路径（是那台机器上的路径） */
export function ForeignFileRef(props: { foreign: ForeignTranscript; path: string; icon?: "image" | "file" }) {
  const t = useT();
  const where = foreignWhere(props.foreign, t);
  const name = props.path.split(/[\\/]/).filter((part) => part !== "").pop() ?? props.path;
  return (
    <span className="chat-foreign-file" title={t.remoteMirror.fileTip(props.path, where)}>
      <Icon name={props.icon === "image" ? "image-off" : "monitor"} size={12} strokeWidth={1.8} />
      {t.remoteMirror.file(name, where)}
    </span>
  );
}

/** 副本里被拿掉数据的图（data 为空串、omitted: "not-synced"）：画占位，不画一张坏图 */
export function NotSyncedImage() {
  const t = useT();
  return (
    <span className="chat-foreign-file" title={t.remoteMirror.imageTip}>
      <Icon name="image-off" size={12} strokeWidth={1.8} />
      {t.remoteMirror.image}
    </span>
  );
}

/** 图块是不是同步时被拿掉了数据（只有副本里会有：本地与 Claude Code 的图块 data 都不空） */
export function isNotSyncedImage(image: { data: string }): boolean {
  return image.data === "";
}

/** 读别的会话的那一行：被读的会话不一定共享了，内容没有同步——画一句占位，不画空结果、不给任务卡 */
export function OtherSessionToolLine() {
  const t = useT();
  return (
    <div className="chat-foreign-omitted" data-other-session title={t.remoteMirror.otherSessionTip}>
      <Icon name="book-open" size={13} strokeWidth={1.8} />
      {t.remoteMirror.otherSession}
    </div>
  );
}

/** 太大没有同步的一条（占位行摆回原位后的样子；契约 RemoteOmitted） */
export function OmittedRecordLine(props: { bytes: number }) {
  const t = useT();
  return (
    <div className="chat-foreign-omitted">
      <Icon name="file" size={13} strokeWidth={1.8} />
      {t.remoteMirror.tooLarge(formatBytes(props.bytes))}
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
