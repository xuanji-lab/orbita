/** 单独一个模块：ChatView 只依赖这一个小接口，不依赖远程会话的其他东西。本地会话不提供 = null。 */
import { createContext } from "react";
import type { RemoteAuthor } from "@shared/remote-sessions";

export interface RemoteAuthorsValue {
  /** null = 经 Orca / 命令行发的 */
  authors: ReadonlyMap<string, RemoteAuthor | null>;
  /** 署名等于它的不标 */
  me: string;
  /** 显示名：按它查头像图 */
  host: string;
}

export const RemoteAuthorsContext = createContext<RemoteAuthorsValue | null>(null);
