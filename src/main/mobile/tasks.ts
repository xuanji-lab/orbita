/**
 * 手机的「新建任务」——`workspaces.list` 与 `sessions.start` 的处理核心。
 *
 * 规矩（用户已确认的三条默认值）：
 * - `workspaces.list` 只列用户工作区（id + 显示名），**不下发路径**；Home 不伪造一个工作区 id，
 *   由手机自己作为「默认」选项，`sessions.start` 不带 `workspaceId` 就走 Home。
 * - `sessions.start` 的工作区：
 *   1. 给了 `workspaceId`：必须是现存工作区，cwd 用它的 path；
 *   2. 没给：沿用最近一条根会话的 workspaceId + cwd（工作区已没了就退回 Home）；
 *   3. 一条根会话都没有：Home——workspaceId = null、cwd = `workspaces.defaultPath()`。
 * - 模型：优先最近那条根会话的 providerId / modelId / thinkingLevel；用不了（服务商关了 / 模型没了 /
 *   是导入会话的占位）就退到设置里的 `lastUsed` + 该模型的默认思考档；都落空回 `unavailable`
 *   **明确报错**，不猜第一家服务商（与 delegate / 自动化同一条裁决）。
 * - 只建根会话：不写 parentId / automationId，meta 由 `submitTurn` 首轮落盘时建（标题照常由
 *   第一条消息派生 / 自动生成），因此它自然出现在 `sessions.list` 的根清单里、由 `sessions.changed` 推送。
 * - 开轮照 `agentIpc.submitTurn`（`resume: null`、随机 UUID），首条 text 就是手机发来的那一句；
 *   带 `uploads` 时把它们转成 `SubmitAgentInput.images`（图片，base64 已在暂存里读好）与
 *   `files`（文件，`origin: "external"`，发送时由主进程复制进会话附件目录）。**不在这里读盘**。
 *
 * 纯核 + 依赖注入：不 import electron，`node --test` 用假 submitTurn 直测。
 */
import { randomUUID } from "node:crypto";
import type { SubmitAgentInput } from "../../shared/agent-ipc.ts";
import type { MobileErrorCode } from "../../shared/mobile.ts";
import type { PromptFileRef } from "../../shared/prompt-attachments.ts";
import type { PromptImage } from "../../shared/prompt-images.ts";
import { defaultThinkingLevel } from "../../shared/model-defaults.ts";
import { isProviderEnabled, type ProviderDto } from "../../shared/provider.ts";
import type { AppSettings } from "../../shared/settings.ts";
import { isRootSession, UNASSIGNED_PROVIDER_ID, type SessionMeta } from "../../shared/session.ts";
import type { ThinkingLevel } from "../../shared/thinking.ts";
import type { StagedUpload } from "./uploads.ts";

/** 一处工作区（只取开轮要用的三样；不把整条记录往下传） */
export interface TaskWorkspace {
  id: string;
  name: string;
  path: string;
}

export interface MobileTaskDeps {
  listWorkspaces(): Promise<readonly TaskWorkspace[]>;
  /** Home 会话的目录（`workspaces.defaultPath()`） */
  defaultPath(): string;
  listMetas(): Promise<readonly SessionMeta[]>;
  readSettings(): Promise<Pick<AppSettings, "lastUsed">>;
  listProviders(): Promise<readonly ProviderDto[]>;
  /** `registerAgentIpc` 返回的那个函数——与用户发消息、delegate、自动化共用同一套开轮装配 */
  submitTurn(input: SubmitAgentInput): Promise<void>;
  newId?(): string;
  log?(line: string): void;
}

export interface StartTaskInput {
  text: string;
  workspaceId?: string;
  /** 已经 claim 好的暂存附件；其 data 已由 `MobileUploads` 读成 base64 */
  uploads?: StagedUpload[];
}

export type StartTaskOutcome =
  | { ok: true; sessionId: string }
  | { ok: false; code: MobileErrorCode; message: string };

interface ResolvedModel {
  providerId: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
}

/** 最近一条根会话（清单页里的那种：没有母会话、不是自动化私生的），按 updatedAt 倒序 */
function latestRootSession(metas: readonly SessionMeta[]): SessionMeta | null {
  let latest: SessionMeta | null = null;
  for (const meta of metas) {
    if (!isRootSession(meta)) continue;
    if (latest === null || meta.updatedAt > latest.updatedAt) latest = meta;
  }
  return latest;
}

export class MobileTasks {
  private readonly deps: MobileTaskDeps;

  constructor(deps: MobileTaskDeps) {
    this.deps = deps;
  }

  /** `workspaces.list`：只列用户工作区。Home 不在这里——手机自己把它当「默认」选项 */
  async listWorkspaces(): Promise<{ workspaces: { id: string; name: string }[] }> {
    const workspaces = await this.deps.listWorkspaces();
    return { workspaces: workspaces.map((workspace) => ({ id: workspace.id, name: workspace.name })) };
  }

  /** `sessions.start`：选好工作区与模型，开一条新的根会话并把第一句话发出去 */
  async start(input: StartTaskInput): Promise<StartTaskOutcome> {
    // 与 wire 层同一个条件再判一次：正文为空时必须有附件（“只发一张图”也是一句完整的话）
    if (input.text === "" && (input.uploads === undefined || input.uploads.length === 0)) {
      return { ok: false, code: "bad_request", message: "说点什么，或者带一个附件" };
    }
    const workspaces = await this.deps.listWorkspaces();
    const latest = latestRootSession(await this.deps.listMetas());

    const place = this.resolvePlace(workspaces, latest, input.workspaceId);
    if ("error" in place) return place.error;

    const settings = await this.deps.readSettings();
    const model = this.resolveModel(latest, await this.deps.listProviders(), settings);
    if (model === null) {
      return {
        ok: false,
        code: "unavailable",
        message: "电脑上还没有可用的模型：先在电脑上发一句话，或在设置里选一个模型",
      };
    }

    const sessionId = (this.deps.newId ?? randomUUID)();
    const payload: SubmitAgentInput = {
      sessionId,
      cwd: place.cwd,
      workspaceId: place.workspaceId,
      resume: null,
      providerId: model.providerId,
      modelId: model.modelId,
      thinkingLevel: model.thinkingLevel,
      text: input.text,
    };
    this.attachUploads(payload, input.uploads);
    try {
      await this.deps.submitTurn(payload);
    } catch (cause) {
      this.log(`[mobile] 新建任务没能开轮：${cause instanceof Error ? cause.message : String(cause)}`);
      return { ok: false, code: "internal", message: "电脑这边没能开起这条任务，稍后再试" };
    }
    return { ok: true, sessionId };
  }

  /**
   * 暂存附件 → `SubmitAgentInput.images` / `files`。图片用 `PromptImage`（base64 已在 claim
   * 时读好），其余按 external 文件引用发路径；`kind` 已在 claim 时定好，这里不再看扩展名。
   */
  private attachUploads(input: SubmitAgentInput, uploads: StagedUpload[] | undefined): void {
    if (uploads === undefined || uploads.length === 0) return;
    const images: PromptImage[] = [];
    const files: PromptFileRef[] = [];
    for (const upload of uploads) {
      if (upload.kind === "image" && upload.data !== undefined) {
        images.push({ type: "image", data: upload.data, mimeType: upload.mime });
      } else {
        files.push({ path: upload.path, name: upload.name, kind: "file", origin: "external" });
      }
    }
    if (images.length > 0) input.images = images;
    if (files.length > 0) input.files = files;
  }

  /** 工作区与 cwd 的三条默认规则；显式给的 id 不在了就是 `not_found`，不静默换到别处 */
  private resolvePlace(
    workspaces: readonly TaskWorkspace[],
    latest: SessionMeta | null,
    requested: string | undefined,
  ): { workspaceId: string | null; cwd: string } | { error: Extract<StartTaskOutcome, { ok: false }> } {
    const home = (): { workspaceId: null; cwd: string } => ({ workspaceId: null, cwd: this.deps.defaultPath() });
    if (requested !== undefined) {
      const workspace = workspaces.find((candidate) => candidate.id === requested);
      if (workspace === undefined) {
        return { error: { ok: false, code: "not_found", message: "这个工作区不在了，回去重新选一个" } };
      }
      return { workspaceId: workspace.id, cwd: workspace.path };
    }
    if (latest === null) return home();
    if (latest.workspaceId === null) return { workspaceId: null, cwd: latest.cwd };
    // 会话还挂着已删工作区的 id：退回 Home，不把一个不存在的归属写进新会话
    if (!workspaces.some((workspace) => workspace.id === latest.workspaceId)) return home();
    return { workspaceId: latest.workspaceId, cwd: latest.cwd };
  }

  /**
   * 模型解析：先看最近那条根会话，再退 `lastUsed`。**只认开着、且声明了这个模型的服务商**——
   * 服务商被关 / 模型被删时退回下一档，而不是把一轮注定被拦下的请求发出去。
   */
  private resolveModel(
    latest: SessionMeta | null,
    providers: readonly ProviderDto[],
    settings: Pick<AppSettings, "lastUsed">,
  ): ResolvedModel | null {
    const usable = (providerId: string, modelId: string): boolean => {
      if (providerId === "" || modelId === "" || providerId === UNASSIGNED_PROVIDER_ID) return false;
      const provider = providers.find((candidate) => candidate.id === providerId);
      return (
        provider !== undefined &&
        isProviderEnabled(provider) &&
        provider.models.declared.some((model) => model.id === modelId)
      );
    };

    if (latest !== null && usable(latest.providerId, latest.modelId)) {
      return { providerId: latest.providerId, modelId: latest.modelId, thinkingLevel: latest.thinkingLevel };
    }
    const last = settings.lastUsed;
    if (last?.providerId !== undefined && last.modelId !== undefined && usable(last.providerId, last.modelId)) {
      return {
        providerId: last.providerId,
        modelId: last.modelId,
        thinkingLevel: defaultThinkingLevel(last.modelId),
      };
    }
    return null;
  }

  private log(line: string): void {
    (this.deps.log ?? ((entry: string) => console.warn(entry)))(line);
  }
}
