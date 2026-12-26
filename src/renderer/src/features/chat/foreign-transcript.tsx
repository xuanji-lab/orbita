/**
 * 外来记录（别人本机会话的副本、互联电脑上的会话）里的路径是别的机器上的：凡是按路径读本机文件的入口，在它在场时一律换成说明。
 * 不靠文件白名单兜：fs:roots 按会话 id 现算本机的根，外来的会话 id 照样拿到本机的家目录与附件根，外来路径碰巧在本机存在就会被读出来。
 * 本地会话不提供（null），行为与没有它时一样。
 */
import { createContext, useContext } from "react";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { foreignWhere, missingImagesText, type ForeignTranscript } from "./foreign-where.ts";
import { useRemoteFileOpen } from "../remote/remote-file-open.ts";

export const ForeignTranscriptContext = createContext<ForeignTranscript | null>(null);

export function useForeignTranscript(): ForeignTranscript | null {
  return useContext(ForeignTranscriptContext);
}

export function ForeignFileRef(props: { foreign: ForeignTranscript; path: string; icon?: "image" | "file" }) {
  const t = useT();
  const where = foreignWhere(props.foreign, t);
  const name = props.path.split(/[\\/]/).filter((part) => part !== "").pop() ?? props.path;
  // 互联电脑上的会话：文件在工作区或附加文件夹里，就在文件面板里打开（只看、能下载）
  const opener = useRemoteFileOpen();
  if (props.foreign.kind === "cloud" && opener !== null && opener.canOpen(props.path)) {
    return (
      <button type="button" className="chat-foreign-file" data-opens="true" title={t.remoteFiles.refTip(props.path)} onClick={() => opener.open(props.path)}>
        <Icon name={props.icon === "image" ? "image" : "file"} size={12} strokeWidth={1.8} />
        {t.remoteFiles.ref(name, where)}
      </button>
    );
  }
  return (
    <span className="chat-foreign-file" title={t.remoteMirror.fileTip(props.path, where)}>
      <Icon name={props.icon === "image" ? "image-off" : "monitor"} size={12} strokeWidth={1.8} />
      {t.remoteMirror.file(name, where)}
    </span>
  );
}

export function MissingImages(props: { images: readonly object[] }) {
  const t = useT();
  const foreign = useForeignTranscript();
  return (
    <span style={{ display: "inline-flex", flexWrap: "wrap", gap: "var(--space-1)", maxWidth: "100%" }}>
      {missingImagesText(props.images, foreign, t).map((line) => (
        <span key={line.kind} className="chat-foreign-file" data-missing-images={line.kind} title={line.kind === "stayed" ? t.remoteMirror.imageTip : undefined}>
          <Icon name={line.kind === "uncached" ? "image" : "image-off"} size={12} strokeWidth={1.8} />
          {line.kind === "stayed"
            ? t.remoteMirror.imagesStayed(line.count, line.where)
            : line.kind === "uncached"
              ? t.remoteMirror.imagesUncached(line.count, line.host)
              : t.remoteMirror.image}
        </span>
      ))}
    </span>
  );
}

/** 只有副本与本机缓存里会有：本地与 Claude Code 的图块 data 都不空 */
export function isNotSyncedImage(image: { data: string }): boolean {
  return image.data === "";
}

/** 被读的会话不一定共享了，内容没有同步：画一句占位，不画空结果、不给任务卡 */
export function OtherSessionToolLine() {
  const t = useT();
  return (
    <div className="chat-foreign-omitted" data-other-session title={t.remoteMirror.otherSessionTip}>
      <Icon name="book-open" size={13} strokeWidth={1.8} />
      {t.remoteMirror.otherSession}
    </div>
  );
}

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
