/**
 * 假数据（第一版四屏只看和画，不连电脑、不读真实数据）。
 *
 * **四屏接上真数据后这份不再被界面引用**（`grep -rn "Fixture" entry/src/main/ets` 只剩本文件）：
 * 留着当设计参照（量级与文案的样本），不要在界面里重新 import 它。
 *
 * 形状照 `src/shared/mobile.ts` 的 `SessionSummary` / `TailEntry` 自己定义一份同形接口——
 * 那个文件是给 RN 与主进程的 TS，带 node 侧类型，ArkTS 不能引。
 *
 * 两处「null」改成空串 / 0，理由是 ArkTS 里 `string | null` 之外还要多写判空，而这一版只画：
 * - `workspaceId` / `workspaceName` 为 '' = 不属于任何工作区（桌面侧栏的「任务」组）；
 * - `lastLine` 为 '' = agent 还没说过话；
 * - `TailEntry.text` 为 '' = 这条没有正文，`images` / `steps` / `failed` 为 0 = 没有。
 *
 * 量级照用户认可的设计稿：四个注意力组（等你 2 / 在跑 2 / 跑完没看 2 / 出错 1）+ 2 个工作区 + 2 条
 * 不属于工作区的任务。`dense()` 是「满载演示」用的一组（等你 6 / 在跑 4 / 跑完 4 / 出错 3），
 * 让组上限与「还有 N 件」那一行也能在真机上看一眼。
 */

/** 一条会话在手机上的状态（取值同 mobile.ts 的 MobileSessionState） */
export class SessionState {
  static readonly Waiting: string = 'waiting';
  static readonly Running: string = 'running';
  static readonly Done: string = 'done';
  static readonly Failed: string = 'failed';
  static readonly Idle: string = 'idle';
}

/** 尾部一条的种类（取值同 mobile.ts 的 TailEntry.kind） */
export class EntryKind {
  static readonly User: string = 'user';
  static readonly Assistant: string = 'assistant';
  static readonly Process: string = 'process';
}

export interface SessionSummary {
  id: string;
  title: string;
  /** '' = 不属于任何工作区 */
  workspaceId: string;
  /** '' = 工作区没了或没有工作区 */
  workspaceName: string;
  state: string;
  /** agent 最近一句的首行；'' = 还没说过 */
  lastLine: string;
  /** Unix 毫秒 */
  updatedAt: number;
  /** 派出去的子会话里有几个还在跑 */
  childrenRunning: number;
}

export interface TailEntry {
  id: string;
  /** Unix 毫秒 */
  at: number;
  /** user | assistant | process */
  kind: string;
  text: string;
  /** user：带了几张图 */
  images: number;
  /** process：这一串做了几步 */
  steps: number;
  /** process：其中几步没成 */
  failed: number;
}

const MIN: number = 60 * 1000;
const HOUR: number = 60 * MIN;

function row(
  id: string,
  title: string,
  workspaceId: string,
  workspaceName: string,
  state: string,
  lastLine: string,
  updatedAt: number,
  childrenRunning: number,
): SessionSummary {
  return {
    id: id,
    title: title,
    workspaceId: workspaceId,
    workspaceName: workspaceName,
    state: state,
    lastLine: lastLine,
    updatedAt: updatedAt,
    childrenRunning: childrenRunning,
  };
}

function entry(id: string, at: number, kind: string, text: string, images: number, steps: number, failed: number): TailEntry {
  return { id: id, at: at, kind: kind, text: text, images: images, steps: steps, failed: failed };
}

/** 用户说的一句 */
function user(id: string, at: number, text: string, images: number): TailEntry {
  return entry(id, at, EntryKind.User, text, images, 0, 0);
}

/** agent 说的一段 */
function say(id: string, at: number, text: string): TailEntry {
  return entry(id, at, EntryKind.Assistant, text, 0, 0, 0);
}

/** 一轮里连着的一串工具调用 */
function proc(id: string, at: number, steps: number, failed: number): TailEntry {
  return entry(id, at, EntryKind.Process, '', 0, steps, failed);
}

export class Fixture {
  /** 电脑名（主机条第一行） */
  static readonly hostName: string = 'wafo 的 MacBook Pro';
  /** 配对页预填的地址（设置 › 手机 里写的那一个） */
  static readonly address: string = '100.64.0.12';
  /** 配对页预填的 6 位码 */
  static readonly code: string = '418207';

  /** 典型场景：四组 + 两个工作区 + 任务组 */
  static typical(now: number): SessionSummary[] {
    return [
      // 等你
      row('m-plan', '手机端第一刀：配对与会话清单', 'ws-orbita', 'orbita', SessionState.Waiting,
        '计划写好了，等你确认后开工', now - 6 * MIN, 0),
      row('m-lit', '第三章文献综述 · 立场分组', 'ws-thesis', '博士论文', SessionState.Waiting,
        '想确认：「城市数字孪生」归哪一派？', now - 18 * MIN, 0),
      // 在跑
      row('m-migrate', '迁内核到 pi-durable：会话迁移脚本', 'ws-orbita', 'orbita', SessionState.Running,
        '第 3 步：把 1973 条旧会话写进 SQLite', now - 1 * MIN, 43),
      row('m-win', '修 Windows 打包脚本', 'ws-orbita', 'orbita', SessionState.Running,
        '运行 bun run dist:win', now - 2 * MIN, 0),
      // 跑完没看
      row('m-review', '审 PR 565：子会话残留的在跑标记', 'ws-orbita', 'orbita', SessionState.Done,
        '看完了，两处要改：通道关闭时没清 running', now - 48 * MIN, 0),
      row('m-urban', '投稿前自查：引用格式', 'ws-thesis', '博士论文', SessionState.Done,
        '核对 references.bib 的 86 条', now - 95 * MIN, 3),
      // 出错
      row('m-night', '夜间回归：Windows 打包', 'ws-orbita', 'orbita', SessionState.Failed,
        '出错停下了：下载 NSIS 超时（ETIMEDOUT）', now - 11 * MIN, 0),
      // 工作区里空闲的（清单第二段：工作区收起时的计数、展开后的行）
      row('m-fig', '第二章：图表重画', 'ws-thesis', '博士论文', SessionState.Idle,
        'figure 2 的配色重画了一版', now - 5 * HOUR, 0),
      row('m-notes', '整理 11 月的验收清单', 'ws-orbita', 'orbita', SessionState.Idle,
        '把这周合进去的 PR 列一遍', now - 50 * HOUR, 0),
      // 不属于任何工作区（「任务」组）
      row('m-release', '复盘 0.9.4 的发版', '', '', SessionState.Idle,
        '把这次发版踩到的坑记下来', now - 26 * HOUR, 0),
      row('m-shots', '对照上周的验收截图', '', '', SessionState.Idle,
        '', now - 3 * HOUR, 0),
    ];
  }

  /** 满载演示：四个组都超过上限，才看得到「还有 N 件」与就地展开 */
  static dense(now: number): SessionSummary[] {
    const base: SessionSummary[] = Fixture.typical(now);
    return base.concat([
      row('d-wait-1', '看板卡片：四档尺寸的边界', 'ws-orbita', 'orbita', SessionState.Waiting,
        '截图核对 sm / md / lg / xl 的取字', now - 26 * MIN, 0),
      row('d-wait-2', '第四章提纲：证据链怎么排', 'ws-thesis', '博士论文', SessionState.Waiting,
        '三种排法各写了一版，等你挑', now - 33 * MIN, 0),
      row('d-wait-3', '配额条：Claude 的周额度', 'ws-orbita', 'orbita', SessionState.Waiting,
        '想确认：周额度要不要和 5 小时额度分开写', now - 44 * MIN, 0),
      row('d-wait-4', '外部会话只读导入', 'ws-orbita', 'orbita', SessionState.Waiting,
        'Kimi Work 的存储格式看完了，等你定从哪读', now - 55 * MIN, 0),
      row('d-run-1', 'PDF 阅读器：引用跳转', 'ws-orbita', 'orbita', SessionState.Running,
        '读取 reader/anchors.ts', now - 3 * MIN, 6),
      row('d-run-2', '关系图谱：影响面卡', 'ws-orbita', 'orbita', SessionState.Running,
        '运行 python3 atlas/check.py', now - 4 * MIN, 0),
      row('d-done-1', '修 git 面板的空仓库', 'ws-orbita', 'orbita', SessionState.Done,
        '改完了：空仓库显示「还没有提交」', now - 70 * MIN, 0),
      row('d-done-2', '语音：豆包连接重试', 'ws-orbita', 'orbita', SessionState.Done,
        '加好了：断线后 3 秒重试一次', now - 2 * HOUR, 0),
      row('d-fail-1', 'TRX40 显卡驱动升级', 'ws-orbita', 'orbita', SessionState.Failed,
        '出错停下了：nvidia-smi 找不到设备', now - 130 * MIN, 0),
      row('d-fail-2', '自动化归档：保留最近 30 次', 'ws-thesis', '博士论文', SessionState.Failed,
        '出错停下了：归档目录写不进去（EACCES）', now - 150 * MIN, 0),
    ]);
  }

  /** 空场景：这台电脑上还没有任务 */
  static empty(): SessionSummary[] {
    return [];
  }

  /** 对话页的尾部（12 条）。认不出的会话回退到迁移那条。 */
  static tail(sessionId: string, now: number): TailEntry[] {
    if (sessionId === 'm-plan') {
      return planTail(now);
    }
    if (sessionId === 'm-review') {
      return reviewTail(now);
    }
    return migrateTail(now);
  }
}

/** 等你（计划待确认）：最后一条是那份计划 */
function planTail(now: number): TailEntry[] {
  return [
    user('p1', now - 240 * MIN, '手机端先做「看与回」：列会话、读尾部、回一句、停止。先出计划，别动代码。', 1),
    proc('p2', now - 238 * MIN, 25, 0),
    say('p3', now - 210 * MIN, '先把四件事各自要什么列出来：\n\n1. 列会话：状态、工作区、agent 最近一句。\n2. 读尾部：分页与接缝，断线回来不能接错。\n3. 回一句：在跑时要排队，回执要能迟到的失败。\n4. 停止：停的是这一轮，不是这条会话。'),
    user('p4', now - 190 * MIN, '尾部按最近 60 条，别再多了。', 0),
    proc('p5', now - 188 * MIN, 12, 0),
    say('p6', now - 150 * MIN, '60 条一页、超过 128KB 就减半，这两个上限都写进契约，手机端不再自己加规则。'),
    user('p7', now - 120 * MIN, '配对码 3 分钟够吗？', 0),
    say('p8', now - 100 * MIN, '够。离线猜码堵住之后，3 分钟是唯一的在线窗口，短一点更稳。'),
    user('p9', now - 40 * MIN, '那就 3 分钟。出计划。', 0),
    proc('p10', now - 36 * MIN, 25, 0),
    user('p11', now - 20 * MIN, '计划里把「不做」的那一栏也写清楚。', 0),
    say('p12', now - 6 * MIN, '第一刀：配对与会话清单。范围先钉死。\n\n1. 配对：电脑上 设置 › 手机 生成 6 位码，3 分钟有效；手机输地址和码，换回一份长期凭据。\n2. 四个口：列会话、读尾部、回一句、停止。\n3. 状态：五档由主进程统一推导，手机和桌面读同一份。\n\n不做：审批、语音、文件、终端、推送。'),
  ];
}

/** 在跑（挂着 43 个子会话） */
function migrateTail(now: number): TailEntry[] {
  return [
    user('g1', now - 300 * MIN, '先别写代码。把迁移分成几步、每步怎么回滚，写清楚给我看。', 0),
    proc('g2', now - 297 * MIN, 57, 0),
    say('g3', now - 280 * MIN, '分三步走，每步都能单独回滚：\n\n1. 只读盘点：扫一遍 sessions/，记下每条会话的行数与最后一条记录的 id，不改任何文件。\n2. 双写影子库：新写入同时进 JSONL 和 SQLite；读还走 JSONL。出问题删掉影子库即可。\n3. 切读：读改走 SQLite，JSONL 留 7 天再删。'),
    user('g4', now - 260 * MIN, '盘点结果里有超大的会话吗？', 0),
    say('g5', now - 255 * MIN, '最大的一条 4.1 万行，单独拆出来按 500 条一批写，其余的按工作区分批。'),
    user('g6', now - 200 * MIN, '可以。按这个来，先跑第 1、2 步。', 0),
    proc('g7', now - 197 * MIN, 41, 1),
    say('g8', now - 180 * MIN, '前两步跑完了。影子库和 JSONL 逐条比对一致（1973 / 1973）。有一条 2026-08 的旧会话缺 mode 字段，按 skip 补上了，原文件没动。'),
    user('g9', now - 60 * MIN, '第 3 步先只切读，别删 JSONL。', 0),
    proc('g10', now - 30 * MIN, 9, 0),
    say('g11', now - 12 * MIN, '切读在影子库上跑完了，读路径已经指向 SQLite，JSONL 还在原处。\n\n下面在跑全量回归。'),
    proc('g12', now - 4 * MIN, 9, 0),
  ];
}

/** 跑完没看 */
function reviewTail(now: number): TailEntry[] {
  return [
    user('r1', now - 180 * MIN, '审一下 PR 565，主要看子会话关掉以后侧栏还亮着蓝饼的问题。', 0),
    proc('r2', now - 178 * MIN, 11, 0),
    say('r3', now - 170 * MIN, '看完了，方向对，两处要改：\n\n1. 通道关闭时只清了母会话那一侧的 running，子会话自己的槽还留着，重开窗口才消失。\n2. 新测试只覆盖了正常关闭，没覆盖 agent 进程崩溃的路径。'),
    user('r4', now - 160 * MIN, '第 2 点你直接补上测试。', 0),
    proc('r5', now - 158 * MIN, 6, 0),
    say('r6', now - 150 * MIN, '补好了：channel-close.test.ts 加了崩溃路径，回退修复时这条测试会红。'),
    user('r7', now - 120 * MIN, '第 1 点改在哪个文件？', 0),
    say('r8', now - 118 * MIN, 'src/main/agent/channel.ts 的 close 分支，子会话的槽在 subagents.ts 里，要一路清过去。'),
    user('r9', now - 90 * MIN, '改吧，改完把 typecheck 和全量测试跑一遍。', 0),
    proc('r10', now - 88 * MIN, 34, 0),
    say('r11', now - 60 * MIN, '改完了：关通道时子会话的槽一起清掉，重开窗口不再有残留的蓝饼。typecheck 与全量测试都过了。'),
    say('r12', now - 48 * MIN, '看完了，两处都改好了，可以合。'),
  ];
}
