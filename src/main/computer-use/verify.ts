/**
 * 结构化核对（P0-4 / P0-1 的 expect）——把一条 `ComputerUseExpectation` 变成
 * `matched` / 证据 / 下一档建议。**五类断言共用这一份实现**：`computer_verify` 与写动作
 * 之后的 expect 走同一条判据，两处不可能给出不同答案。
 *
 * 车道分工（复用现有只读能力，不改 guest 桥协议）：
 *   · url-contains / text-contains / element-exists → sandbox_* 的 CDP 读命令（cdp-tabs /
 *     cdp-extract / cdp-wait）。浏览器没起时 CDP 命令自己会抛「没有在运行」——那按
 *     unsupported 报，下一档是 browser（先 sandbox_navigate），而不是让模型重试。
 *   · value-equals → 带 window + ref/name 走 UIA（uia-list 已经带 value / valueMasked）；
 *     带 selector 走 CDP 的 cdp-extract，比对元素文本（输入框的值读不到，描述里写清）。
 *   · window-title-contains → 宿主的 win-list（与按标题截图同一份数据源）。
 *
 * **不抛错**：核对是观测，失败也必须回一个可读的结论。`matched: null` 表示「这条车道
 * 做不到」——不是「没对上」，模型该换档而不是重试。
 */
import { sha256Hex } from "./expectation.ts";
import {
  computerUseGuestCommands,
  type ComputerUseEvidence,
  type ComputerUseExpectation,
  type ComputerUseNextRung,
  type ComputerUseUiaListResult,
  type ComputerUseVerification,
  type ComputerUseWindowListResult,
} from "../../shared/computer-use.ts";

/** 核对用到的 CDP 入口（CdpSession 结构上满足；单测注入一个假实现） */
export interface ComputerUseVerifyCdp {
  call(
    sessionId: string,
    command: (typeof computerUseGuestCommands)[keyof typeof computerUseGuestCommands],
    fields: Record<string, unknown>,
    mode: "nav" | "open",
  ): Promise<Record<string, unknown>>;
}

export interface ComputerUseVerifyUia {
  list(options: { hwnd?: number; title?: string; maxItems?: number }): Promise<ComputerUseUiaListResult>;
}

export interface ComputerUseVerifyWindows {
  list(timeoutMs?: number): Promise<ComputerUseWindowListResult>;
}

export interface ComputerUseVerifySources {
  cdp?: ComputerUseVerifyCdp;
  uia?: ComputerUseVerifyUia;
  windows?: ComputerUseVerifyWindows;
}

/** 等待元素出现 / 文本可读的预算：核对不是等待接口，模型要等会用 sandbox_wait */
const VERIFY_TARGET_TIMEOUT_MS = 600;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 一条短的、可公开的证据串（selector / url / 标题，不含 value 原文） */
function clip(text: string, max: number = 200): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function unsupported(
  expect: ComputerUseExpectation,
  detail: string,
  nextRung: ComputerUseNextRung,
): ComputerUseVerification {
  return { kind: expect.kind, matched: null, detail, nextRung };
}

function mismatch(expect: ComputerUseExpectation, detail: string, nextRung: ComputerUseNextRung): ComputerUseVerification {
  return { kind: expect.kind, matched: false, detail, nextRung };
}

function matched(
  expect: ComputerUseExpectation,
  detail: string,
  evidence?: ComputerUseEvidence,
): ComputerUseVerification {
  return { kind: expect.kind, matched: true, detail, ...(evidence === undefined ? {} : { evidence }) };
}

/** 当前活动标签页的 URL（cdp-tabs list 的回执里 active 那一项） */
function activeTabUrl(resp: Record<string, unknown>): string | null {
  const tabs = resp["tabs"];
  if (!Array.isArray(tabs)) return null;
  let first: string | null = null;
  for (const entry of tabs) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const url = record["url"];
    if (typeof url !== "string") continue;
    if (record["active"] === true) return url;
    if (first === null) first = url;
  }
  return first;
}

/**
 * 一次核对。调用方给出**当前能用的读取源**（缺哪条车道就少一个 source），
 * 这里只决定「用哪条、读到什么、算不算对上、没对上该换什么」。
 */
export async function verifyComputerUseExpectation(
  sources: ComputerUseVerifySources,
  sessionId: string,
  expect: ComputerUseExpectation,
): Promise<ComputerUseVerification> {
  switch (expect.kind) {
    case "url-contains": {
      const contains = expect.contains ?? "";
      if (sources.cdp === undefined) return unsupported(expect, "no CDP lane in this context", "browser");
      try {
        const resp = await sources.cdp.call(sessionId, computerUseGuestCommands.cdpTabs, { op: "list" }, "open");
        const url = activeTabUrl(resp);
        if (url === null) return mismatch(expect, "no active tab reported", "browser");
        const hit = url.includes(contains);
        const detail = `url="${clip(url)}" contains-match=${hit}`;
        return hit ? matched(expect, detail, { kind: "url", detail }) : mismatch(expect, detail, "browser");
      } catch (cause: unknown) {
        return unsupported(expect, `CDP read failed: ${clip(errorText(cause))}`, "browser");
      }
    }
    case "text-contains": {
      const contains = expect.contains ?? "";
      if (sources.cdp === undefined) return unsupported(expect, "no CDP lane in this context", "browser");
      try {
        const resp = await sources.cdp.call(
          sessionId,
          computerUseGuestCommands.cdpExtract,
          expect.selector === undefined ? {} : { selector: expect.selector },
          "open",
        );
        const text = typeof resp["text"] === "string" ? resp["text"] : "";
        const hit = text.includes(contains);
        const detail =
          `textChars=${text.length}` +
          (expect.selector === undefined ? "" : ` selector="${clip(expect.selector)}"`) +
          ` contains-match=${hit}`;
        return hit ? matched(expect, detail, { kind: "text", detail }) : mismatch(expect, detail, "observe");
      } catch (cause: unknown) {
        return unsupported(expect, `CDP read failed: ${clip(errorText(cause))}`, "browser");
      }
    }
    case "element-exists": {
      const selector = expect.selector ?? "";
      const wanted = expect.exists !== false;
      if (sources.cdp === undefined) return unsupported(expect, "no CDP lane in this context", "browser");
      try {
        const resp = await sources.cdp.call(
          sessionId,
          computerUseGuestCommands.cdpWait,
          { selector, timeoutMs: VERIFY_TARGET_TIMEOUT_MS },
          "open",
        );
        const appeared = resp["appeared"] === true;
        const hit = appeared === wanted;
        const detail = `selector="${clip(selector)}" appeared=${appeared} expected=${wanted}`;
        return hit ? matched(expect, detail, { kind: "text", detail }) : mismatch(expect, detail, "observe");
      } catch (cause: unknown) {
        return unsupported(expect, `CDP read failed: ${clip(errorText(cause))}`, "browser");
      }
    }
    case "value-equals": {
      const equals = expect.equals ?? "";
      // UIA 车道：原生控件（带 window + ref/name）；uia-list 的 item 已经带 value / valueMasked
      if (expect.ref !== undefined || (expect.name !== undefined && expect.selector === undefined)) {
        if (sources.uia === undefined) return unsupported(expect, "no UIA lane in this context", "pixel");
        const target = expect.window === undefined
          ? {}
          : typeof expect.window === "number"
            ? { hwnd: expect.window }
            : { title: expect.window };
        try {
          const reply = await sources.uia.list({ ...target, maxItems: 200 });
          if (!reply.ok) return unsupported(expect, `uia-list failed: ${clip(reply.reason.detail ?? reply.reason.code)}`, "pixel");
          const item = reply.items.find((candidate) =>
            expect.ref !== undefined
              ? candidate.ref === expect.ref
              : candidate.name.toLowerCase().includes((expect.name ?? "").toLowerCase()),
          );
          if (item === undefined) {
            const detail = `control not in the current list (${expect.ref ?? expect.name ?? "?"})`;
            return mismatch(expect, detail, "observe");
          }
          if (item.isPassword || item.valueMasked === true) {
            return unsupported(
              expect,
              `control "${clip(item.name)}" is a password field — its value is not readable by design`,
              "user",
            );
          }
          if (typeof item.value !== "string") {
            return unsupported(expect, `control "${clip(item.name)}" reports no value (pattern not readable)`, "observe");
          }
          const hit = item.value === equals || item.value.trim() === equals.trim();
          const detail = `control="${clip(item.name)}" valueLength=${item.value.length} equal=${hit}`;
          return hit
            ? matched(expect, detail, { kind: "value", detail })
            : mismatch(expect, detail, "observe");
        } catch (cause: unknown) {
          return unsupported(expect, `uia-list failed: ${clip(errorText(cause))}`, "pixel");
        }
      }
      // 浏览器车道：cdp-value 只回 {chars, sha256}，宿主用 SHA-256 比对——原文既不进回执也不进审计。
      const selector = expect.selector ?? "";
      if (sources.cdp === undefined) return unsupported(expect, "no CDP lane in this context", "browser");
      const expectedHash = sha256Hex(equals);
      try {
        const resp = await sources.cdp.call(
          sessionId,
          computerUseGuestCommands.cdpValue,
          { selector },
          "open",
        );
        const chars = typeof resp["chars"] === "number" ? resp["chars"] : undefined;
        const sha = typeof resp["sha256"] === "string" ? resp["sha256"] : undefined;
        if (chars === undefined || sha === undefined) {
          return unsupported(expect, `selector="${clip(selector)}" returned no chars/sha256 (old bridge?)`, "browser");
        }
        const hit = sha.toLowerCase() === expectedHash.toLowerCase();
        const detail = `selector="${clip(selector)}" chars=${chars} equal=${hit}`;
        return hit ? matched(expect, detail, { kind: "value", detail }) : mismatch(expect, detail, "observe");
      } catch (cause: unknown) {
        const code = (cause as { errorCode?: unknown }).errorCode;
        if (code === "password-field") {
          return unsupported(
            expect,
            `selector="${clip(selector)}" is a password field — its value is never read`,
            "user",
          );
        }
        if (code === "not-value-field") {
          return unsupported(
            expect,
            `selector="${clip(selector)}" is not a value control (no value to read)`,
            "observe",
          );
        }
        return unsupported(expect, `CDP value read failed: ${clip(errorText(cause))}`, "browser");
      }
    }
    case "window-title-contains": {
      const contains = (expect.contains ?? "").toLowerCase();
      if (sources.windows === undefined) return unsupported(expect, "window list unavailable here", "pixel");
      try {
        const list = await sources.windows.list();
        if (!list.ok) return unsupported(expect, `win-list failed: ${clip(list.reason.detail ?? list.reason.code)}`, "pixel");
        const titles = list.windows.map((window) => window.title);
        const found = titles.find((title) => title.toLowerCase().includes(contains));
        const detail =
          found === undefined
            ? `no title contains it (${titles.length} windows)`
            : `title="${clip(found)}" contains-match=true`;
        return found === undefined
          ? mismatch(expect, detail, "observe")
          : matched(expect, detail, { kind: "window", detail });
      } catch (cause: unknown) {
        return unsupported(expect, `win-list failed: ${clip(errorText(cause))}`, "pixel");
      }
    }
  }
}

/**
 * 核对结果的**证据对象**（回执的 `evidence` 字段）：五类断言各映射到既有证据类型
 * （url / window / value / text）。对不上也有证据——「读到了什么」正是回放要看的。
 */
export function verificationEvidence(verification: ComputerUseVerification): ComputerUseEvidence {
  const kind: ComputerUseEvidence["kind"] =
    verification.kind === "url-contains"
      ? "url"
      : verification.kind === "window-title-contains"
        ? "window"
        : verification.kind === "value-equals"
          ? "value"
          : "text";
  return { kind, detail: verification.detail };
}

/**
 * 核对结果的**一行证据串**（审计 / 回执共用）：`kind matched detail [nextRung]`。
 * 不含任何 value 原文（detail 由上面各分支保证）。
 */
export function verificationEvidenceLine(verification: ComputerUseVerification): string {
  const state = verification.matched === null ? "unsupported" : verification.matched ? "matched" : "mismatch";
  return `${verification.kind} ${state}: ${verification.detail}` +
    (verification.nextRung === undefined ? "" : ` (next: ${verification.nextRung})`);
}
