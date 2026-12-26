/**
 * 本机智能体在互联电脑上直接动手（「互联」这项能力里除了交接与读会话之外的那几件）：列出互联电脑、跑一条命令、读一份文件、写一份文件。
 * 都在主进程做：ssh、名册、线路与快照都在那里；agent 进程只收一段给模型看的文字。
 *
 * 命令与文件都以团队账号的身份、经应用已经在用的那条线路（同一个执行器、同一份身份参数、同一条复用连接）。
 */

/** 内置能力「互联」在能力页上的插件名（resources/builtin-plugins/<名>）；它停用时下面这些工具与交接、读队友会话都不注册 */
export const INTERCONNECT_PLUGIN = "interconnect";

export const LINKED_TOOL_NAMES = ["linked_computers", "linked_run", "linked_read_file", "linked_write_file"] as const;
export type LinkedToolName = (typeof LINKED_TOOL_NAMES)[number];

export const LINKED_RUN_DEFAULT_TIMEOUT_S = 60;
export const LINKED_RUN_MAX_TIMEOUT_S = 600;
/** 一条命令的输出给模型看多少字（stdout 与 stderr 合计）；多出来的掐掉中间，头尾都留 */
export const LINKED_OUTPUT_MAX_CHARS = 30_000;
/** 读：一次最多给这么多字节的正文 */
export const LINKED_READ_MAX_BYTES = 256 * 1024;
/** 写：整份不超过这么多字节 */
export const LINKED_WRITE_MAX_BYTES = 1024 * 1024;

/**
 * computer 按名字认；同名的有好几台时用 team 区分。
 * cwd / workspace：共享工作区的名字，或一个路径（绝对路径或 ~/ 开头）。
 */
export type LinkedAction =
  | { action: "list" }
  | { action: "run"; computer: string; team?: string; command: string; cwd?: string; timeoutS: number }
  | { action: "read"; computer: string; team?: string; path: string; workspace?: string }
  | { action: "write"; computer: string; team?: string; path: string; workspace?: string; content: string };

export type LinkedOutcome = { ok: true; text: string } | { ok: false; error: string };
