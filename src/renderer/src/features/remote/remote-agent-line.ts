import { createContext } from "react";

/**
 * 互联电脑上用 Orbita 跑的会话：回答上方的模型行在模型名后面加上是谁的服务（我的 / 主人的），头像按服务的种类画。
 * null = Claude Code 的会话，模型行照旧
 */
export interface RemoteAgentLine {
  service: string;
  kind: string | null;
  providerName: string;
}

export const RemoteAgentLineContext = createContext<RemoteAgentLine | null>(null);
