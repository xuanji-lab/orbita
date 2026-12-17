/**
 * AppSandbox headless HTTP API 客户端（Windows 软件机 / PR5 的外部服务边界）。
 *
 * 边界：
 *   - host.json 固定读 `%ProgramData%\AppSandbox\host.json`（测试可注入路径 / fetch）。
 *   - 所有请求带 Bearer token、带超时；401 时**重读一次 host.json** 再重试一次
 *     （AppSandbox 每次运行随机生成 token/端口，旧文件可能还没换过来）。
 *   - 失败只抛 `AppsandboxClientError`：`code` + 可复核 `facts`；**绝不把 token 写进
 *     错误消息、facts 或日志**，错误响应的 detail 也会把 token 替换掉再截短。
 *   - 不 spawn、不提权、不下载 AppSandbox；这里只有 HTTP 方法。
 */
import fs from "node:fs";
import path from "node:path";

export type AppsandboxErrorCode =
  | "appsandbox-missing"
  | "appsandbox-unreachable"
  | "appsandbox-auth"
  | "app-sandbox-error";

export class AppsandboxClientError extends Error {
  readonly code: AppsandboxErrorCode;
  readonly facts: Record<string, string>;

  constructor(code: AppsandboxErrorCode, facts: Record<string, string>) {
    super(code);
    this.name = "AppsandboxClientError";
    this.code = code;
    this.facts = facts;
  }
}

/** 可注入的 fetch 最小面（单测用本地 http.createServer，不碰真实 AppSandbox） */
export type AppsandboxFetchResponse = {
  status: number;
  text(): Promise<string>;
};

export type AppsandboxFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
) => Promise<AppsandboxFetchResponse>;

export interface AppsandboxClientOptions {
  /** host.json 路径；缺省 `%ProgramData%\AppSandbox\host.json` */
  hostJsonPath?: string;
  /** 单请求超时（毫秒）；缺省 15s */
  timeoutMs?: number;
  /** 可注入的 fetch（单测） */
  fetchImpl?: AppsandboxFetch;
  /** 环境变量（只用于算默认 host.json 路径） */
  env?: Readonly<Record<string, string | undefined>>;
}

export interface AppsandboxHostJson {
  endpoint: string;
  port: number;
  token: string;
  pid: number | null;
  version: string;
  apiVersion: string;
  mcpEndpoint: string | null;
  mcpTransport: string | null;
}

/** 默认的 host.json 路径（`%ProgramData%\AppSandbox\host.json`） */
export function appsandboxHostJsonPath(
  overrides: { env?: Readonly<Record<string, string | undefined>> } = {},
): string {
  const env = overrides.env ?? process.env;
  const programData =
    (typeof env.ProgramData === "string" && env.ProgramData.trim() !== "" ? env.ProgramData : null) ??
    (typeof env.PROGRAMDATA === "string" && env.PROGRAMDATA.trim() !== "" ? env.PROGRAMDATA : null) ??
    "C:\\ProgramData";
  return path.join(programData, "AppSandbox", "host.json");
}

/** AppSandbox `/v1/version` 回执（字段按需读取，未知字段向前兼容） */
export interface AppsandboxVersionInfo {
  product?: string;
  version?: string;
  apiVersion?: string;
  hostOs?: string;
  capabilities?: Record<string, unknown>;
  [key: string]: unknown;
}

/** AppSandbox `/v1/host` 回执（资源与网络选择） */
export interface AppsandboxHostStatus {
  hostCores?: number;
  hostRamMb?: number;
  freeGb?: number;
  vmCores?: number;
  vmRamMb?: number;
  vmHddGb?: number;
  defaultDiskDirectory?: string;
  [key: string]: unknown;
}

export interface AppsandboxTemplate {
  id?: string;
  name?: string;
  osType?: string;
  osName?: string;
  hddGb?: number;
  ready?: boolean;
  state?: string;
  building?: boolean;
  progress?: number;
  [key: string]: unknown;
}

export interface AppsandboxTemplatesReply {
  templates?: AppsandboxTemplate[];
  [key: string]: unknown;
}

export interface AppsandboxVm {
  id?: string;
  name?: string;
  osType?: string;
  osName?: string;
  state?: string;
  running?: boolean;
  agentOnline?: boolean;
  sshState?: number;
  sshPort?: number;
  ramMb?: number;
  hddGb?: number;
  cpuCores?: number;
  displayOpen?: boolean;
  agentVersion?: string;
  [key: string]: unknown;
}

export interface AppsandboxVmsReply {
  vms?: AppsandboxVm[];
  [key: string]: unknown;
}

export interface AppsandboxSshInfo {
  host?: string;
  port?: number;
  user?: string;
  sshState?: number;
  enabled?: boolean;
  keyDeployed?: boolean;
  [key: string]: unknown;
}

/** create/start/stop/delete/display 等写操作的接受回执 */
export interface AppsandboxAccepted {
  ok?: boolean;
  accepted?: boolean;
  action?: string;
  name?: string;
  id?: string;
  [key: string]: unknown;
}

export interface AppsandboxVmCreateRequest {
  name: string;
  osType: string;
  imagePath?: string;
  templateId?: string;
  templateName?: string;
  ramMb?: number;
  hddGb?: number;
  cpuCores?: number;
  networkMode?: number;
  testMode?: boolean;
  sshEnabled?: boolean;
  sshDeployKey?: boolean;
  adminUser?: string;
  adminPass?: string;
  isTemplate?: boolean;
}

export interface AppsandboxRequestOptions {
  timeoutMs?: number;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sanitize(text: string, token: string | null): string {
  let out = text;
  if (token !== null && token !== "") out = out.split(token).join("[redacted]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
  return out.replace(/\s+/g, " ").trim().slice(0, 240);
}

/** 读 host.json 并校验必填字段（token 只在内部连接对象里用，不进错误事实） */
function readHostJson(file: string): { ok: true; info: AppsandboxHostJson } | { ok: false; facts: Record<string, string> } {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (cause: unknown) {
    const code = (cause as { code?: string } | null)?.code;
    return {
      ok: false,
      facts: { hostJsonPath: file, reason: code === "ENOENT" ? "missing" : "unreadable" },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, facts: { hostJsonPath: file, reason: "invalid-json" } };
  }
  if (!isRecord(parsed)) {
    return { ok: false, facts: { hostJsonPath: file, reason: "invalid-host-json" } };
  }
  const endpointRaw = nonEmptyString(parsed["endpoint"]);
  let endpoint: string | null = null;
  if (endpointRaw !== null) {
    const trimmed = endpointRaw.replace(/\/+$/, "");
    if (/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(trimmed)) endpoint = trimmed;
  }
  const token = nonEmptyString(parsed["token"]);
  const version = nonEmptyString(parsed["version"]);
  const apiVersion = nonEmptyString(parsed["apiVersion"]);
  const port = optionalNumber(parsed["port"]);
  const pid = optionalNumber(parsed["pid"]);
  const mcpEndpoint = nonEmptyString(parsed["mcpEndpoint"]);
  const mcpTransport = nonEmptyString(parsed["mcpTransport"]);
  if (endpoint === null || token === null || version === null || apiVersion === null || port === null) {
    return {
      ok: false,
      facts: {
        hostJsonPath: file,
        reason: "invalid-host-json",
        missing: [
          endpoint === null ? "endpoint" : null,
          token === null ? "token" : null,
          version === null ? "version" : null,
          apiVersion === null ? "apiVersion" : null,
          port === null ? "port" : null,
        ]
          .filter((item): item is string => item !== null)
          .join(","),
      },
    };
  }
  return {
    ok: true,
    info: {
      endpoint,
      port,
      token,
      pid,
      version,
      apiVersion,
      mcpEndpoint,
      mcpTransport,
    },
  };
}

/** 从 AppSandbox 的错误 JSON 里提取短错误码与消息（不含 token） */
function parseErrorBody(raw: string, token: string | null): { errorName: string; detail: string } {
  let errorName = "unknown";
  let detail = "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      const error = parsed["error"];
      if (isRecord(error)) {
        const code = nonEmptyString(error["code"]);
        const message = nonEmptyString(error["message"]);
        if (code !== null) errorName = code;
        if (message !== null) detail = message;
      } else {
        const code = nonEmptyString(parsed["code"]);
        const message = nonEmptyString(parsed["message"]);
        if (code !== null) errorName = code;
        if (message !== null) detail = message;
      }
      if (detail === "") {
        const top = nonEmptyString(parsed["detail"]);
        if (top !== null) detail = top;
      }
    }
  } catch {
    detail = raw;
  }
  return { errorName: sanitize(errorName, token), detail: sanitize(detail, token) };
}

interface HostConnection {
  endpoint: string;
  token: string;
}

export class AppsandboxClient {
  private readonly hostJsonPath: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: AppsandboxFetch;
  private cached: HostConnection | null = null;

  constructor(options: AppsandboxClientOptions = {}) {
    this.hostJsonPath = options.hostJsonPath ?? appsandboxHostJsonPath({ env: options.env ?? process.env });
    this.timeoutMs = options.timeoutMs ?? 15_000;
    const impl = options.fetchImpl;
    this.fetchImpl =
      impl ??
      ((url, init) =>
        fetch(url, {
          method: init.method,
          headers: init.headers,
          ...(init.body === undefined ? {} : { body: init.body }),
          signal: init.signal,
        }));
  }

  /** 读 host.json（不导出 token；只给内部连接与诊断用版本/端口等） */
  readHostJson(): { ok: true; info: AppsandboxHostJson } | { ok: false; facts: Record<string, string> } {
    return readHostJson(this.hostJsonPath);
  }

  private connection(): HostConnection {
    if (this.cached !== null) return this.cached;
    const read = readHostJson(this.hostJsonPath);
    if (!read.ok) throw new AppsandboxClientError("appsandbox-missing", read.facts);
    this.cached = { endpoint: read.info.endpoint, token: read.info.token };
    return this.cached;
  }

  private async rawRequest(
    connection: HostConnection,
    method: string,
    route: string,
    body: JsonRecord | undefined,
    timeoutMs: number,
  ): Promise<{ status: number; text: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${connection.token}`,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    try {
      const response = await this.fetchImpl(`${connection.endpoint}${route}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      const text = await response.text();
      return { status: response.status, text };
    } catch (cause: unknown) {
      const timedOut = controller.signal.aborted;
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new AppsandboxClientError("appsandbox-unreachable", {
        path: route,
        reason: timedOut ? "timeout" : "network",
        timeoutMs: String(timeoutMs),
        detail: sanitize(detail, connection.token),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 发一次请求；401 时重读 host.json 并只重试一次 */
  private async request(
    method: string,
    route: string,
    body?: JsonRecord,
    options: AppsandboxRequestOptions = {},
  ): Promise<JsonRecord> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    let connection = this.connection();
    let retriedAuth = false;
    for (;;) {
      const response = await this.rawRequest(connection, method, route, body, timeoutMs);
      if (response.status === 401) {
        if (!retriedAuth) {
          retriedAuth = true;
          this.cached = null;
          const reread = readHostJson(this.hostJsonPath);
          if (!reread.ok) {
            throw new AppsandboxClientError("appsandbox-auth", {
              path: route,
              status: "401",
              reason: "host-json-unavailable-after-401",
            });
          }
          connection = { endpoint: reread.info.endpoint, token: reread.info.token };
          this.cached = connection;
          continue;
        }
        throw new AppsandboxClientError("appsandbox-auth", {
          path: route,
          status: "401",
          reason: "unauthorized",
        });
      }
      if (response.status >= 200 && response.status < 300) {
        if (response.text.trim() === "") return {};
        let parsed: unknown;
        try {
          parsed = JSON.parse(response.text);
        } catch {
          throw new AppsandboxClientError("app-sandbox-error", {
            path: route,
            status: String(response.status),
            errorName: "invalid-json",
          });
        }
        if (!isRecord(parsed)) {
          throw new AppsandboxClientError("app-sandbox-error", {
            path: route,
            status: String(response.status),
            errorName: "invalid-json",
            detail: "response is not a JSON object",
          });
        }
        return parsed;
      }
      const parsed = parseErrorBody(response.text, connection.token);
      throw new AppsandboxClientError("app-sandbox-error", {
        path: route,
        status: String(response.status),
        errorName: parsed.errorName,
        ...(parsed.detail === "" ? {} : { detail: parsed.detail }),
      });
    }
  }

  private static vmRoute(vmId: string, suffix: string): string {
    return `/v1/vm-ids/${encodeURIComponent(vmId)}${suffix}`;
  }

  async version(options: AppsandboxRequestOptions = {}): Promise<AppsandboxVersionInfo> {
    const reply = await this.request("GET", "/v1/version", undefined, options);
    return reply as AppsandboxVersionInfo;
  }

  async host(options: AppsandboxRequestOptions = {}): Promise<AppsandboxHostStatus> {
    const reply = await this.request("GET", "/v1/host", undefined, options);
    return reply as AppsandboxHostStatus;
  }

  async templates(options: AppsandboxRequestOptions = {}): Promise<AppsandboxTemplatesReply> {
    const reply = await this.request("GET", "/v1/templates", undefined, options);
    return reply as AppsandboxTemplatesReply;
  }

  async template(templateId: string, options: AppsandboxRequestOptions = {}): Promise<AppsandboxTemplate> {
    const reply = await this.request("GET", `/v1/template-ids/${encodeURIComponent(templateId)}`, undefined, options);
    return reply as AppsandboxTemplate;
  }

  async vms(options: AppsandboxRequestOptions = {}): Promise<AppsandboxVmsReply> {
    const reply = await this.request("GET", "/v1/vms", undefined, options);
    return reply as AppsandboxVmsReply;
  }

  async vm(vmId: string, options: AppsandboxRequestOptions = {}): Promise<AppsandboxVm> {
    const reply = await this.request("GET", AppsandboxClient.vmRoute(vmId, ""), undefined, options);
    return reply as AppsandboxVm;
  }

  async create(body: AppsandboxVmCreateRequest, options: AppsandboxRequestOptions = {}): Promise<AppsandboxAccepted> {
    const reply = await this.request("POST", "/v1/vms", { ...body } as JsonRecord, options);
    return reply as AppsandboxAccepted;
  }

  async start(vmId: string, body: { openDisplay?: boolean } = {}, options: AppsandboxRequestOptions = {}): Promise<AppsandboxAccepted> {
    const reply = await this.request("POST", AppsandboxClient.vmRoute(vmId, "/start"), { ...body }, options);
    return reply as AppsandboxAccepted;
  }

  async stop(vmId: string, options: AppsandboxRequestOptions = {}): Promise<AppsandboxAccepted> {
    const reply = await this.request("POST", AppsandboxClient.vmRoute(vmId, "/stop"), {}, options);
    return reply as AppsandboxAccepted;
  }

  async deleteVm(vmId: string, options: AppsandboxRequestOptions = {}): Promise<AppsandboxAccepted> {
    const reply = await this.request("POST", AppsandboxClient.vmRoute(vmId, "/delete"), {}, options);
    return reply as AppsandboxAccepted;
  }

  /** 按名字查 VM；不存在回 null */
  async findVmByName(name: string, options: AppsandboxRequestOptions = {}): Promise<AppsandboxVm | null> {
    const reply = await this.vms(options);
    const list = Array.isArray(reply.vms) ? reply.vms : [];
    for (const vm of list) {
      if (isRecord(vm) && vm["name"] === name) return vm as AppsandboxVm;
    }
    return null;
  }

  /** 按名字删除 VM（返回被删的 id；不存在时 id=null，不抛） */
  async deleteVmByName(
    name: string,
    options: AppsandboxRequestOptions = {},
  ): Promise<{ id: string | null }> {
    const vm = await this.findVmByName(name, options);
    if (vm === null) return { id: null };
    const id = nonEmptyString(vm.id);
    if (id === null) {
      throw new AppsandboxClientError("app-sandbox-error", { errorName: "vm-invalid-id", detail: `no id for ${name}` });
    }
    await this.deleteVm(id, options);
    return { id };
  }

  async sshInfo(vmId: string, options: AppsandboxRequestOptions = {}): Promise<AppsandboxSshInfo> {
    const reply = await this.request("GET", AppsandboxClient.vmRoute(vmId, "/sshInfo"), undefined, options);
    return reply as AppsandboxSshInfo;
  }

  async sshOpen(
    vmId: string,
    body: { command?: string },
    options: AppsandboxRequestOptions = {},
  ): Promise<JsonRecord> {
    return await this.request("POST", AppsandboxClient.vmRoute(vmId, "/ssh/sessions"), { ...body }, options);
  }

  async sshRead(
    vmId: string,
    sessionId: string,
    body: { timeoutMs?: number } = {},
    options: AppsandboxRequestOptions = {},
  ): Promise<JsonRecord> {
    return await this.request(
      "POST",
      AppsandboxClient.vmRoute(vmId, `/ssh/sessions/${encodeURIComponent(sessionId)}/read`),
      { ...body },
      options,
    );
  }

  async sshWrite(
    vmId: string,
    sessionId: string,
    body: { stdin?: string; stdinBase64?: string; closeStdin?: boolean },
    options: AppsandboxRequestOptions = {},
  ): Promise<JsonRecord> {
    return await this.request(
      "POST",
      AppsandboxClient.vmRoute(vmId, `/ssh/sessions/${encodeURIComponent(sessionId)}`),
      { ...body },
      options,
    );
  }

  async sshClose(
    vmId: string,
    sessionId: string,
    options: AppsandboxRequestOptions = {},
  ): Promise<JsonRecord> {
    return await this.request(
      "DELETE",
      AppsandboxClient.vmRoute(vmId, `/ssh/sessions/${encodeURIComponent(sessionId)}`),
      undefined,
      options,
    );
  }

  async fileList(vmId: string, body: JsonRecord, options: AppsandboxRequestOptions = {}): Promise<JsonRecord> {
    return await this.request("POST", AppsandboxClient.vmRoute(vmId, "/files/list"), { ...body }, options);
  }

  async fileTransferStart(
    vmId: string,
    body: JsonRecord,
    options: AppsandboxRequestOptions = {},
  ): Promise<JsonRecord> {
    return await this.request("POST", AppsandboxClient.vmRoute(vmId, "/files/transfers"), { ...body }, options);
  }

  async fileTransferStatus(
    vmId: string,
    transferId: string,
    options: AppsandboxRequestOptions = {},
  ): Promise<JsonRecord> {
    return await this.request(
      "GET",
      AppsandboxClient.vmRoute(vmId, `/files/transfers/${encodeURIComponent(transferId)}`),
      undefined,
      options,
    );
  }

  async fileTransferCancel(
    vmId: string,
    transferId: string,
    options: AppsandboxRequestOptions = {},
  ): Promise<JsonRecord> {
    return await this.request(
      "DELETE",
      AppsandboxClient.vmRoute(vmId, `/files/transfers/${encodeURIComponent(transferId)}`),
      undefined,
      options,
    );
  }

  async displayStatus(vmId: string, options: AppsandboxRequestOptions = {}): Promise<JsonRecord> {
    return await this.request("GET", AppsandboxClient.vmRoute(vmId, "/display"), undefined, options);
  }

  async displayOpen(vmId: string, options: AppsandboxRequestOptions = {}): Promise<AppsandboxAccepted> {
    const reply = await this.request("POST", AppsandboxClient.vmRoute(vmId, "/display"), {}, options);
    return reply as AppsandboxAccepted;
  }

  async displayClose(vmId: string, options: AppsandboxRequestOptions = {}): Promise<AppsandboxAccepted> {
    const reply = await this.request("DELETE", AppsandboxClient.vmRoute(vmId, "/display"), undefined, options);
    return reply as AppsandboxAccepted;
  }
}
