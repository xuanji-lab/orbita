/**
 * 主区里我本机的一条会话：页边与状态卡的「评论」一行。单拎成组件，页边的量与重排只重画这一块，不重画整个 App。
 */
import type { ReactNode } from "react";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import type { RemoteSnapshot } from "@shared/remote-sessions";
import type { SessionMeta } from "@shared/session";
import { useCloudLinks } from "../../shell/use-cloud-links.ts";
import { useLocalCommentSource } from "./comment-sources.ts";
import { useTranscriptComments, type CommentStatus } from "./TranscriptComments.tsx";

export function LocalComments(props: {
  meta: SessionMeta | undefined;
  metas: readonly SessionMeta[];
  snapshot: RemoteSnapshot | null | "loading";
  transcript: readonly TranscriptItem[];
  /** null = 这里没有能收草稿的输入框（只读） */
  onHandToAgent: ((draft: string) => void) | null;
  children: (comments: { wrap: (node: ReactNode) => ReactNode; status: CommentStatus | null }) => ReactNode;
}) {
  const links = useCloudLinks();
  const source = useLocalCommentSource({ meta: props.meta, metas: props.metas, links, snapshot: props.snapshot });
  const comments = useTranscriptComments({ source, transcript: props.transcript, onHandToAgent: props.onHandToAgent });
  return <>{props.children(comments)}</>;
}
