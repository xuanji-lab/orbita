/**
 * 一轮落定时的文件账与旁路网页产物上报（kernel-session.ts 调）。
 */
import type { AgentEvent } from "../shared/agent-ipc.ts";
import type { TurnFileTracker } from "./file-tracker.ts";
import { measureMedia } from "./media-duration.ts";
import {
  capMediaArtifacts,
  dropSavedPages,
  foldWebArtifacts,
  makeWebAccept,
  scanWebArtifacts,
  WEB_ARTIFACT_MTIME_SLACK_MS,
  type ScanRoot,
  type ToolWindows,
  type WebScanResult,
} from "./web-artifacts.ts";

/**
 * 轮落定的文件账上报：主进程写快照 blob、落 FileTurnRecord 并广播给轮尾卡片。
 * 没有改动的轮不发（不落空记录）；报失败只记日志——快照是回退能力的代价面，
 * 不是对话的依赖面，坏一条日志好过砸一轮对话。
 *
 * 旁路网页产物（web-artifacts.ts）在同一处结算：轮尾扫一遍、只收本会话本轮脚本类工具执行窗口里写出的网页文件
 * （别的会话写的、从网上存下来的页面都不算），扣掉已在文件账里的路径；命中数超过批量上限就
 * 折叠成计数（webArtifactsBatch），不逐个列。同一次扫描顺带收音视频、量时长（mediaArtifacts）。
 * 扫描失败只丢旁路那一栏，文件账照报。与 main 旧主循环的 reportFileTurn 同一份逻辑。
 */
export async function reportFileTurn(
  sessionId: string,
  tracker: TurnFileTracker,
  webWatch: WebArtifactWatch,
  send: (event: AgentEvent) => void,
): Promise<void> {
  try {
    // 文件账与旁路扫描并行——轮尾收尾不该被其中一边白等
    const [changes, scan] = await Promise.all([
      tracker.finalize(),
      scanWebArtifactsLogged(webWatch),
    ]);
    const tracked = new Set(changes.map((change) => change.path));
    const folded = foldWebArtifacts(scan.paths.filter((path) => !tracked.has(path)));
    // 音视频候选：同一次扫描顺带收的，全部报上来（卡片再按回答点名筛）；顺手量一遍时长，量不到的不带
    const mediaArtifacts = await measureMedia(capMediaArtifacts(scan.mediaPaths.filter((path) => !tracked.has(path))));
    if (changes.length > 0 || folded.webArtifacts.length > 0 || folded.webArtifactsBatch !== undefined || mediaArtifacts.length > 0) {
      send({
        type: "fileTurn",
        sessionId,
        changes,
        ...(folded.webArtifacts.length > 0 ? { webArtifacts: folded.webArtifacts } : {}),
        ...(folded.webArtifactsBatch !== undefined ? { webArtifactsBatch: folded.webArtifactsBatch } : {}),
        ...(mediaArtifacts.length > 0 ? { mediaArtifacts } : {}),
      });
    }
  } catch (cause) {
    console.error("[agent] 轮尾文件账没报出去（回退会缺这一轮的快照）", sessionId, cause);
  }
}

/**
 * 本轮的网页产物旁路：扫描根（含各自的预算）+ 开轮时刻。类型在 OpenedTurn /
 * TurnParts 上透传，轮尾 reportFileTurn 按它扫描。
 */
export interface WebArtifactWatch {
  sessionId: string;
  roots: ScanRoot[];
  /** 开轮时刻（Date.now()）：轮尾扫描收 mtime ≥ startedAt − slack 的文件 */
  startedAt: number;
  /** 本轮脚本类工具（bash / 终端 / 外接工具）的执行窗口：旁路网页的 mtime 必须落在里面 */
  windows: ToolWindows;
}

/** 扫一遍并处理好日志面：截断 warn、失败按空结果（本轮没有旁路产物，不让扫描拖砸轮尾）。 */
async function scanWebArtifactsLogged(watch: WebArtifactWatch): Promise<WebScanResult> {
  const { roots, startedAt } = watch;
  try {
    const windows = watch.windows.snapshot(Date.now());
    // 本轮没跑过脚本类工具：不可能有旁路产物，也就不必扫盘（顺带省掉大目录的遍历）
    if (windows.length === 0) return { paths: [], mediaPaths: [], truncated: false };
    const result = await scanWebArtifacts(roots, startedAt - WEB_ARTIFACT_MTIME_SLACK_MS, undefined, {
      accept: makeWebAccept(watch.sessionId, windows, startedAt),
    });
    // 从网上存下来的页面（canonical / og:url 指向 http）是原料，不是本轮产物
    const paths = await dropSavedPages(result.paths);
    if (result.truncated) {
      console.warn(
        `[web-artifacts] 扫描撞条目上限被截断（本轮网页产物可能漏报）roots=${roots
          .map((entry) => entry.root)
          .join(" | ")}`,
      );
    }
    return { ...result, paths };
  } catch (cause) {
    console.error("[web-artifacts] 扫描失败，本轮按没有旁路网页产物处理", cause);
    return { paths: [], mediaPaths: [], truncated: false };
  }
}

