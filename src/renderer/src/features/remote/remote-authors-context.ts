/**
 * 远程会话的「谁说的」：对话区渲染用户消息时按 id 查署名（RemoteChat 提供，本地会话不提供 = null）。
 * 放在单独的模块里，ChatView 只依赖这一个小接口，不依赖远程会话的其他东西。
 */
import { createContext } from "react";
import type { RemoteAuthor } from "@shared/remote-sessions";

export interface RemoteAuthorsValue {
  /** 用户消息 id → 署名（null = 经 Orca / 命令行发的） */
  authors: ReadonlyMap<string, RemoteAuthor | null>;
  /** 本机用户的身份键：署名等于它的不标 */
  me: string;
  /** 这条会话所在的互联电脑（显示名）：按它查头像图 */
  host: string;
}

export const RemoteAuthorsContext = createContext<RemoteAuthorsValue | null>(null);
