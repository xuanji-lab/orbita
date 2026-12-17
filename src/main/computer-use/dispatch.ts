/**
 * computerUseRequest 的接线层：**按动作选资源键 → 要租约 → 下发**。
 *
 * 这一层从 index.ts 里拆出来，只为一件事：让「sandbox_* 在别人持桌面时照常下发」这条
 * 回归能被测到。它不碰 electron、不碰沙箱，下发函数是注入的——测试数调用次数就够了。
 *
 * 键的选法（v1.5-2 / 0.9.0 / 0.10.0）：
 *   computer_*  → desktop:exclusive  像素工具共用唯一一块屏幕与前台焦点，必须排队
 *   screenshot + window → **不要租约**  按窗口截图（PrintWindow）读窗口自己的 surface，
 *                          被遮挡也拍得到、不抢焦点，所以多个会话可以各拍各的窗口
 *   uia-list / uia-act → **不要租约**   UIA 模式调用直接进控件（AutoSetFocus 已关），
 *                          不移动前台焦点、不依赖桌面现状——写操作也不占桌面
 *                          动作集里没有 focus（桥 0.11.0 删）：Element.SetFocus 动的是
 *                          桌面级焦点，车道不提供它，求到就当场拒并给替代方案
 *   sandbox_*   → browser:<session>  每会话自己的 Edge，永远立刻可用，不占桌面
 *
 * **硬上限的收尾也在这里**：桌面键被 15 分钟强制收回之后，那个会话的下一条命令不该因为
 * 「锁空着」就静默拿到——它已经在一个被判为「占得太久」的轮次里，要让它把这句话转告用户。
 * 只拦一条，说清楚就摘掉标记（否则这个会话以后再也用不了沙箱）。
 *
 * 窗口截图不进这条拦截：它不碰桌面，被收回的也只是一把它没用过的锁。拦截标记留着，
 * 下一条真正的像素命令再消费——「你的桌面操作权被收回了」这句话不能因为中间插了一张
 * 窗口图就消失。
 *
 * UIA 车道（uia-list / uia-act，桥 0.10.0）**不取任何键**，虽然它是写操作：AutoSetFocus
 * 关掉之后，调模式直接进目标控件，不移动前台焦点、也不依赖「屏幕上现在是什么」。它能与
 * 持着桌面的像素会话共存——这正是拆多个会话并行的意义。与窗口截图同一条边线：不进过期
 * 标记的拦截（它们不碰那把锁）。
 *
 * 这条豁免成立的前提是**动作集里没有 focus**：Element.SetFocus 动的是桌面级键盘焦点，
 * 不取锁就会把并发会话的 SendInput 吸进被聚焦的控件。桥 0.11.0 把那条动作删了，而不是
 * 给它取锁——取锁也行，但租约要到 idle 超时（60s）才放手，一次 focus 就把别人堵一分钟，
 * 车道剩下的意义没了。所以这里还有一道兜底拦截：旧 agent / 旧会话记录里来的 focus 请求
 * 直接拒，回一句带替代路径的话（同句文案也在桥与工具参数校验里）。
 */
import {
  COMPUTER_USE_DESKTOP_KEY,
  COMPUTER_USE_PASSWORD_FIELD_ERROR_CODE,
  COMPUTER_USE_LEASE,
  browserKey,
  isComputerUseWriteAction,
  isUiaFocusRequest,
  isUiaRequest,
  isSandboxBrowserAction,
  isWindowScreenshotRequest,
  type ComputerUseExpectation,
  type ComputerUseFailureKind,
  type ComputerUseNextRung,
  type ComputerUseSafeStop,
  type ComputerUseToolOutcome,
  type ComputerUseToolRequest,
  type ComputerUseVerification,
} from "../../shared/computer-use.ts";
import { computerUseClosureTexts } from "../../shared/computer-use-closure-texts.ts";
import { randomUUID } from "node:crypto";
import { cuLanguage, cuTexts } from "./ui-language.ts";
import { guestErrorText } from "./bridge-error-text.ts";
import { runWithLease, type ComputerUseLease } from "./lease.ts";
import { expectationOf, expectationSummary, intentSummary, redactRequestForAudit } from "./expectation.ts";
import { classifyComputerUseFailure } from "./failure.ts";
import { COMPUTER_USE_STUCK_LIMIT, createComputerUseStuckDetector, writeActionSignature } from "./stuck.ts";
import { createComputerUseAuditWriter, type ComputerUseAuditAppend } from "./audit.ts";
import { verificationEvidence } from "./verify.ts";

export interface ComputerUseDispatcherDeps {
  lease: ComputerUseLease;
  /** 会话标题（只是错误文案素材）。读不出就回空串——租约不会塞一对空引号 */
  titleOf: (sessionId: string) => Promise<string>;
  /**
   * 像素通道（desktop:exclusive 之下）与 UIA 车道的执行入口。UIA 请求不取锁，
   * 但执行仍在 runPixels 里（agent-requests 只认一个下发口）。
   */
  runPixels: (sessionId: string, request: ComputerUseToolRequest) => Promise<ComputerUseToolOutcome>;
  /** 浏览器通道（browser:<session> 之下） */
  runBrowser: (sessionId: string, request: ComputerUseToolRequest) => Promise<ComputerUseToolOutcome>;
  /**
   * 桌面租约键。**默认 = 全局独占键**（L2 的一块共享屏幕）；L2b（每会话一个桌面）时
   * 运行时门面传 `desktop:session:<id>`，于是两个会话的像素/截图不再互相排队。
   *
   * 不传就是旧行为——单测不需要知道档位这回事，生产在 index.ts 一律传。
   */
  desktopKey?: (sessionId: string) => string;
  /**
   * 通知 guest 桥「这一轮取消了」：宿主往映射目录写一枚取消标记，桥在命令执行中途
   * 自行停止后续注入 / CDP 消息。**不等待回执**（取消本身必须立刻返回），也允许失败：
   * 桥没在跑 / 映射目录抖一下就退化成「宿主侧不再等结果」，与旧行为一致。
   */
  cancelGuest?: (sessionId: string) => void | Promise<void>;
  /**
   * 会话工作台根（sessions.workbenchPath）。给了就开审计：
   * `<workbench>/computer-use/audit.jsonl` + `screenshots/<traceId>/<seq>.jpg`。
   * 不给（单测）就不写盘——审计是观测，不影响回执。
   */
  workbenchPath?: (sessionId: string) => string | null | undefined;
  /** 注入审计器（测试用；生产由 workbenchPath 建） */
  audit?: ComputerUseAuditAppend;
  /**
   * 核对入口（computer_verify / 写动作的 expect）。由 index.ts 用 CDP + UIA + win-list 实现；
   * 不给时核对如实回 unsupported（不猜 matched）。
   */
  runVerify?: (sessionId: string, expect: ComputerUseExpectation) => Promise<ComputerUseVerification>;
  /** 本轮追踪号生成器（测试固定值；缺省 crypto.randomUUID） */
  newTraceId?: () => string;
  /** 审计 / 耗时用的时钟（测试注入） */
  now?: () => number;
}

export interface ComputerUseDispatcher {
  /**
   * 任何路径都返回回执（不抛）：agent 进程里那次工具调用必须被结掉。
   * `entryEpoch` 缺省 = 当前轮次代号；调用方若在等待（如启动沙箱）前已捕获到达时的代号，
   * 应传回来，这样 cancel→resume 之后旧请求仍按旧代号作废、不会在等待结束后被放行。
   */
  dispatch(
    sessionId: string,
    request: ComputerUseToolRequest,
    entryEpoch?: number,
  ): Promise<ComputerUseToolOutcome>;
  /** 只读：当前取消轮次代号（请求到达时捕获，供等待后 dispatch 校验旧请求） */
  requestEpoch(sessionId: string): number;
  /** 桌面键被硬上限收回过：这个会话的下一条命令要看到终态错误 */
  noteHoldExpired(sessionId: string): void;
  /** 会话删了 / 重开了：忘掉它的硬上限标记与取消位 */
  forget(sessionId: string): void;
  /**
   * 撤销 / 急停：立刻释放这个会话的资源，把这个会话标成取消，并让它的轮次代号 +1。
   *
   * **无论有没有命令在飞都置位**：急停时一个会话可能只是在思考，而下一条命令可能紧接着
   * 到达（工具调用已经进了队列、还没拿到租约）。只在有在飞命令时置位，会把「用户已经说了停」
   * 之后到达的那条命令照常下发。
   *
   * 取消**不是一次性的消费标记**：在 resume 之前到达的每一条命令都要被拦（标记只由 resume
   * 清掉）。同样重要的是代号：入口记下当时的轮次代号，命令回来时代号对不上就说明它属于已被
   * 取消的那一轮——即使中间 resume 过，旧在飞的结果也一律作废。
   *
   * 桥端有 cancel 协议（0.17.0）：回调 `deps.cancelGuest` 往 guest 写一枚取消标记，
   * 桥会停止还在分块发送的像素注入、杀掉该会话的 CDP worker 并回 cancelled 回执。
   * **已经发生的物理动作不保证回滚**——这里保证的是「不再继续发新的」。
   *
   * **只在确有条命令在飞时才通知桥**（2026-12-11 P1 回归）：开轮胶水每轮都会
   * setTurnOrigin → onTurnAbandoned → cancel，空闲轮也有这一次。若照样写桥标记，桥的
   * watcher 会把该会话的 CDP worker（连同 Edge）杀掉——已用浏览器发下一条消息就算一次，
   * 标签页全丢。宿主的 epoch / 租约 / 取消位与在飞计数无关，空闲时照旧生效。
   */
  cancel(sessionId: string): void;
  /** 这个会话此刻是否处于取消位（急停 / 停轮已落位）——自动启沙箱据此避免为已取消的请求启动 */
  isCancelled(sessionId: string): boolean;
  /**
   * 会话回到 idle / 新一轮开始：清取消标记（否则上一轮的取消会误伤下一轮的第一条命令）。
   * **不重置轮次代号**：旧在飞命令完成后仍会因代号不匹配被作废。
   */
  resume(sessionId: string): void;
}

export function createComputerUseDispatcher(deps: ComputerUseDispatcherDeps): ComputerUseDispatcher {
  const expiredSessions = new Set<string>();
  /** 被撤销 / 急停的会话：入口一律拦，直到 resume；不是消费式 */
  const cancelled = new Set<string>();
  /**
   * 每会话的轮次代号：cancel 一次 +1，resume 不动它。命令在入口记下代号，
   * 执行前后都对一次——对不上就说明这条命令的开头已经被取消过，结果不许再算数。
   */
  const cancelEpoch = new Map<string, number>();
  /**
   * 每会话在飞命令数：dispatch 入口 +1、所有出口（含提前返回）−1。
   * 只有 >0 时 cancel 才通知桥——桥端取消会杀 CDP worker，空闲轮不该付这个代价。
   */
  const inFlight = new Map<string, number>();
  /**
   * 每会话的**本轮 traceId**（P0-5）：resume 开新的一枚，同轮所有 computer/sandbox 动作
   * （含读件与 verify）共享它。懒生成：resume 之前就来了第一条命令也能有一个 trace。
   */
  const traceIds = new Map<string, string>();
  /** 每 trace 的动作序号：键是 `${sessionId}\u0000${traceId}` */
  const traceSeqs = new Map<string, number>();
  /** 卡住检测（P0-3）：只记写动作的同一目标签名，resume 清零 */
  const stuckDetector = createComputerUseStuckDetector();
  /** 已触发 safe stop 的会话：写动作一律拦，只读件照常 */
  const safeStopped = new Set<string>();
  const newTraceId = deps.newTraceId ?? (() => randomUUID());
  const now = deps.now ?? (() => Date.now());
  const audit: ComputerUseAuditAppend | null =
    deps.audit ??
    (deps.workbenchPath === undefined
      ? null
      : createComputerUseAuditWriter({ workbenchPath: deps.workbenchPath, now }));
  const traceFor = (sessionId: string): string => {
    const existing = traceIds.get(sessionId);
    if (existing !== undefined) return existing;
    const fresh = newTraceId();
    traceIds.set(sessionId, fresh);
    return fresh;
  };
  const nextSeq = (sessionId: string, traceId: string): number => {
    const key = `${sessionId}\u0000${traceId}`;
    const seq = (traceSeqs.get(key) ?? 0) + 1;
    traceSeqs.set(key, seq);
    return seq;
  };

  /**
   * 动作之后的两件收口（P0-1 / P0-2 / P0-3）：核对 expect、失败分类、卡住检测。
   * 返回的是**要交给模型的**回执（已带上新字段与一两人话）。
   *
   * "无效"的定义只在这里写一次（验收断言与审计都读它）：失败 / suspected_noop /
   * expectMatched=false 都算；读动作永远不算。
   */
  const settleOutcome = async (
    sessionId: string,
    request: ComputerUseToolRequest,
    outcome: ComputerUseToolOutcome,
  ): Promise<ComputerUseToolOutcome> => {
    const texts = computerUseClosureTexts(cuLanguage());
    let result = outcome;
    const writeAction = isComputerUseWriteAction(request.action);
    // computer_verify 本身就是核对：它的 request.expect 是「要查什么」，不能再被当成写动作的
    // 事后期望去核对第二遍（那会多一条命令、正文多一句重复的话）。
    const expect = request.action === "verify" ? null : expectationOf(request);
    // 写动作的 expect：成功了才核对（失败已经说明了原因，再跑一次读只会白花一条命令）
    if (expect !== null && result.ok === true) {
      const verification = await verifyExpectation(sessionId, expect);
      const matchedFlag = verification.matched === null ? {} : { expectMatched: verification.matched };
      const line =
        verification.matched === null
          ? texts.verifyUnsupported(expect.kind, verification.detail, verification.nextRung ?? "observe")
          : verification.matched
            ? texts.expectMatched(expect.kind, verification.detail)
            : texts.expectMismatch(expect.kind, verification.detail, verification.nextRung ?? "observe");
      // 证据跟着核对走：matched 时是精确读回，mismatch 时是「读到了什么」——两者都要进回执。
      result = {
        ...result,
        verification,
        ...matchedFlag,
        evidence: verification.evidence ?? verificationEvidence(verification),
        text: `${result.text} ${line}`,
      };
    }
    // 失败动作带 expect：动作没成，期望按未命中记。**不发读取命令**——失败本身已经是结论，
    // 再花一条命令去读只会让模型多等（P0-1，2026-12-13 验收）。
    if (result.ok === false && expect !== null && result.expectMatched === undefined) {
      result = { ...result, expectMatched: false };
    }
    // 「无效」只对**写动作**成立：核对未命中的 verify 是事实汇报，不是一次失败的动作。
    const invalid =
      result.ok === false ||
      (writeAction &&
        (result.delivery === "suspected_noop" ||
          (result.ok === true && (result.expectMatched === false || result.verification?.matched === false))));
    if (invalid) {
      const verdict = classifyComputerUseFailure({
        action: request.action,
        error: result.ok === true ? "" : result.error,
        ...(result.ok === true ? {} : { delivery: result.delivery }),
        ...(result.ok === true || result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
        ...(result.ok === true
          ? { expectMatched: result.expectMatched, verification: result.verification }
          : {}),
      });
      const failureKind: ComputerUseFailureKind = verdict.kind;
      const nextRung: ComputerUseNextRung = verdict.nextRung;
      result =
        result.ok === true
          ? { ...result, failureKind, nextRung, text: `${result.text}${texts.failureLine(failureKind, nextRung)}` }
          : { ...result, failureKind, nextRung };
    }
    // 卡住检测：只统计写动作的同一目标签名；第 3 次本身正常完成，之后才拦
    if (writeAction) {
      const signature = writeActionSignature(request);
      const count = stuckDetector.record(sessionId, signature, invalid);
      if (invalid && count >= COMPUTER_USE_STUCK_LIMIT && !safeStopped.has(sessionId)) {
        safeStopped.add(sessionId);
        const safeStop: ComputerUseSafeStop = {
          blockedUntilResume: true,
          invalidCount: count,
          signature,
        };
        result =
          result.ok === true
            ? { ...result, safeStop, text: `${result.text} ${texts.safeStopTriggered(count)}` }
            : { ...result, safeStop, error: `${result.error} ${texts.safeStopTriggered(count)}` };
        // 锁按现有路径先放：这一轮已经不能再写，留着只会堵住别的会话
        deps.lease.releaseSession(sessionId);
      }
    }
    return result;
  };

  /** 核对入口的兜底：没接 runVerify / 它抛错，都如实回 unsupported（不猜 matched） */
  const verifyExpectation = async (
    sessionId: string,
    expect: ComputerUseExpectation,
  ): Promise<ComputerUseVerification> => {
    if (deps.runVerify === undefined) {
      return { kind: expect.kind, matched: null, detail: "no verify lane wired", nextRung: "user" };
    }
    try {
      return await deps.runVerify(sessionId, expect);
    } catch (cause: unknown) {
      const message = cause instanceof Error ? cause.message : String(cause);
      return { kind: expect.kind, matched: null, detail: `verify failed: ${message}`, nextRung: "observe" };
    }
  };

  /** 一条动作的审计（P0-5）：失败不影响回执；shot.data 只进文件，不进 JSONL */
  const recordAudit = async (
    sessionId: string,
    request: ComputerUseToolRequest,
    traceId: string,
    seq: number,
    outcome: ComputerUseToolOutcome,
    startedAt: number,
  ): Promise<void> => {
    if (audit === null) return;
    const shot = outcome.ok === true ? outcome.shot : undefined;
    let shotRecord: { path: string; width: number; height: number; nativeWidth: number; nativeHeight: number; mime?: string } | undefined;
    if (shot !== undefined) {
      const path = await audit.archiveShot(sessionId, traceId, seq, shot.data, shot.mime);
      if (path !== null) {
        shotRecord = {
          path,
          width: shot.width,
          height: shot.height,
          nativeWidth: shot.nativeWidth,
          nativeHeight: shot.nativeHeight,
          ...(shot.mime === undefined ? {} : { mime: shot.mime }),
        };
      }
    }
    const expect = expectationOf(request);
    // intent 是审计里唯一保留的可读正文：先过代码级秘密处理（请求输入值 + 常见凭据形状）
    const intent = intentSummary(request.intent, request);
    const evidence = outcome.ok === true ? outcome.evidence : undefined;
    const verification = outcome.ok === true ? outcome.verification : undefined;
    const expectMatched = outcome.expectMatched;
    const record = {
      traceId,
      sessionId,
      seq,
      at: now(),
      action: request.action,
      ...(intent === undefined ? {} : { intent }),
      args: redactRequestForAudit(request),
      ...(expect === null ? {} : { expect: expectationSummary(expect) }),
      ok: outcome.ok,
      ...(outcome.delivery === undefined ? {} : { delivery: outcome.delivery }),
      ...(expectMatched === undefined ? {} : { expectMatched }),
      ...(outcome.failureKind === undefined ? {} : { failureKind: outcome.failureKind }),
      ...(outcome.nextRung === undefined ? {} : { nextRung: outcome.nextRung }),
      ...(evidence === undefined ? {} : { evidence: { kind: evidence.kind, detail: evidence.detail } }),
      ...(verification === undefined
        ? {}
        : {
            verification: {
              kind: verification.kind,
              matched: verification.matched,
              detail: verification.detail,
              ...(verification.nextRung === undefined ? {} : { nextRung: verification.nextRung }),
            },
          }),
      ...(outcome.ok === true ? {} : { error: outcome.error }),
      durationMs: Math.max(0, now() - startedAt),
      ...(shotRecord === undefined ? {} : { shot: shotRecord }),
      ...(outcome.safeStop === undefined ? {} : { safeStop: true }),
    };
    await audit.append(record);
  };

  const beginFlight = (sessionId: string): void => {
    inFlight.set(sessionId, (inFlight.get(sessionId) ?? 0) + 1);
  };
  const endFlight = (sessionId: string): void => {
    const remaining = (inFlight.get(sessionId) ?? 0) - 1;
    if (remaining > 0) inFlight.set(sessionId, remaining);
    else inFlight.delete(sessionId);
  };
  const hasFlight = (sessionId: string): boolean => (inFlight.get(sessionId) ?? 0) > 0;
  const epochOf = (sessionId: string): number => cancelEpoch.get(sessionId) ?? 0;
  /** 这条命令是否已被 cancel 作废（取消标记在，或入口之后代号变过） */
  const invalidated = (sessionId: string, entryEpoch: number): boolean =>
    cancelled.has(sessionId) || epochOf(sessionId) !== entryEpoch;
  /**
   * 只有会话**仍处于取消状态**时才放资源。旧一轮的在飞命令回来时代号也可能对不上，
   * 但如果中间已经 resume、新一轮又拿到了同一把租约，无条件 release 会替新轮把锁放掉
   * （2026-12-11 验收后的竞态：旧轮晚回来的 click 把新轮的 desktop:exclusive 释放了）。
   */
  const releaseIfStillCancelled = (sessionId: string): void => {
    if (cancelled.has(sessionId)) deps.lease.releaseSession(sessionId);
  };
  const cancelledOutcome = (): ComputerUseToolOutcome => ({
    ok: false,
    error: cuTexts().requestCancelled,
    failureKind: "cancel",
    nextRung: "stop",
  });

  /**
   * 出口的**最后一道语言闸**（2026-11-28）：回执里的错误串只要是中文、而界面是英文，就换成
   * 英文那一句（`bridge-error-text.ts`：认得出的家族给完整英文，认不出的给通用句 + 原文进日志）。
   *
   * 为什么放在这一层而不是每条 lane 里：所有 computer_* / sandbox_* 请求都从这里出去（index.ts
   * 的 computerUseRequest → dispatch → answerComputerUse），在这里拦一次就覆盖全部出口——
   * 包括将来新加的 lane，以及别的模块抛上来、我们没预料到的中文错误。
   * 已经是英文的串原样返回（映射是幂等的），中文界面下也原样返回。
   */
  const localized = (outcome: ComputerUseToolOutcome): ComputerUseToolOutcome => {
    if (outcome.ok !== false) return outcome;
    // 失败分类优先走 errorCode：密码拒绝不依赖中英文案词根（老桥 / 无码回执才退回文案映射）。
    if (outcome.errorCode === COMPUTER_USE_PASSWORD_FIELD_ERROR_CODE) {
      return { ...outcome, error: cuTexts().passwordFieldRefused };
    }
    return { ...outcome, error: guestErrorText(outcome.error, cuLanguage()) };
  };

  /** 核对回执 → 给模型的一句话（匹配 / 未匹配 / 做不到，三支都要说清下一步） */
  const verificationOutcome = (verification: ComputerUseVerification): ComputerUseToolOutcome => {
    const texts = computerUseClosureTexts(cuLanguage());
    const rung = verification.nextRung ?? "observe";
    const text =
      verification.matched === null
        ? texts.verifyUnsupported(verification.kind, verification.detail, rung)
        : verification.matched
          ? texts.verifyMatched(verification.kind, verification.detail)
          : texts.verifyFailed(verification.kind, verification.detail, rung);
    return {
      ok: true,
      text,
      verification,
      evidence: verification.evidence ?? verificationEvidence(verification),
      ...(verification.matched === null ? {} : { expectMatched: verification.matched }),
    };
  };

  const dispatchInner = async (
    sessionId: string,
    request: ComputerUseToolRequest,
    entryEpoch: number,
  ): Promise<ComputerUseToolOutcome> => {
    /** 不占租约的直通道（窗口截图 / UIA）仍要在真正 runPixels 前看一次取消 */
    if (invalidated(sessionId, entryEpoch)) {
      releaseIfStillCancelled(sessionId);
      return cancelledOutcome();
    }
    // 按窗口截图**不占桌面租约**：PrintWindow 读的是目标窗口自己的合成 surface，
    // 被别人完全遮住也拍得到（2026-10-25 真沙箱实测与可见时逐像素一致），也不移动焦点、
    // 不改变前后台。它和「唯一一块屏幕」没有冲突，所以不进队列——这正是本 PR 的产品收益：
    // 多个会话可以同时各拍各的窗口，而不是抢同一个 desktop:exclusive。
    // 放在过期标记之前：这张图不碰桌面，不该被「上一轮占了太久」拦掉一把它没用过的锁。
    if (isWindowScreenshotRequest(request)) {
      return await deps.runPixels(sessionId, request);
    }
    // 已删除的 focus 动作（桥 0.11.0）：旧 agent / 旧会话记录里还可能出现。
    // 它不碰桌面，所以不取锁、也不消费过期标记，直接回一句带替代路径的话——模型看不见 UI，
    // 不告诉它换什么，它只会重试同一个动作。
    if (isUiaFocusRequest(request)) {
      return { ok: false, error: cuTexts().uiaFocusRemoved };
    }
    // UIA 车道不占桌面租约：调模式不移动前台焦点（AutoSetFocus 已关），不依赖桌面现状，
    // 所以它可以与别人持着的 desktop:exclusive 共存。放在过期标记之前：它也不该被
    // 「上一轮占得太久」拦掉一把它没用过的锁（理由同按窗口截图）。
    if (isUiaRequest(request)) {
      return await deps.runPixels(sessionId, request);
    }
    // computer_verify（PR6）：只读核对，不取租约、不受 safe stop 拦截。
    if (request.action === "verify") {
      return verificationOutcome(await verifyExpectation(sessionId, request.expect));
    }
    const browser = isSandboxBrowserAction(request.action);
    const key = browser ? browserKey(sessionId) : (deps.desktopKey ?? (() => COMPUTER_USE_DESKTOP_KEY))(sessionId);
    if (expiredSessions.has(sessionId)) {
      expiredSessions.delete(sessionId);
      return { ok: false, error: cuTexts().leaseHoldExpired(COMPUTER_USE_LEASE.holdMaxMs / 60_000) };
    }
    const title = await deps.titleOf(sessionId);
    // 读标题是异步的：期间可能已经 cancel（随后还可能 resume）。真正 acquire 之前再判一次，
    // 免得已取消的旧命令把锁拿进来，给 Resume 之后的新一轮添乱。
    if (invalidated(sessionId, entryEpoch)) {
      releaseIfStillCancelled(sessionId);
      return cancelledOutcome();
    }
    // 这里**只是预检**（拿得到就立刻拿到，拿不到就是排队 / 报错），真正的 acquire 在
    // runWithLease 里——两处都要读同一个标题，所以先读一次 meta 交下去。预检拿到的锁
    // 紧接着被 runWithLease 的 acquire 命中（同一会话幂等续期），不会多占一个位置。
    const preflight = await deps.lease.acquire(key, sessionId, title);
    if (!preflight.ok) return { ok: false, error: preflight.error };
    // 排到队头之后再对一次代号与取消标记：cancel 可能在排队期间落下（cancel 会
    // releaseSession，队列会前进），也不能在用户说了停之后又把那条命令真的发出去。
    if (invalidated(sessionId, entryEpoch)) {
      releaseIfStillCancelled(sessionId);
      return cancelledOutcome();
    }
    const outcome: ComputerUseToolOutcome = await runWithLease({
      lease: deps.lease,
      key,
      sessionId,
      title,
      run: async () => {
        // acquire 成功之后、真正下发之前再判一次：cancel 可能落在预检之后、
        // runWithLease 内部 acquire 与 run 之间（排队期间被 releaseSession 放下，
        // 又在这里重新拿到锁）。取消态下的命令不许再下发给桥。
        if (invalidated(sessionId, entryEpoch)) {
          releaseIfStillCancelled(sessionId);
          return cancelledOutcome();
        }
        return browser
          ? await deps.runBrowser(sessionId, request)
          : await deps.runPixels(sessionId, request);
      },
      rejected: (error) => ({ ok: false, error }),
    });
    // 执行期间被取消 / 被推进到下一轮：结果一律丢掉。
    // **不能无条件 release**：epoch 对不上也可能只是中间 resume 过、新一轮已拿到同一把租约。
    if (invalidated(sessionId, entryEpoch)) {
      releaseIfStillCancelled(sessionId);
      return cancelledOutcome();
    }
    return outcome;
  };

  const dispatch = async (
    sessionId: string,
    request: ComputerUseToolRequest,
    capturedEpoch?: number,
  ): Promise<ComputerUseToolOutcome> => {
    // 在飞计数覆盖**整条** dispatch（含入口拦截与所有提前返回）：cancel 判断的是「这一刻
    // 是否真的有条命令在跑」，不是「这个会话本轮有没有用过电脑」。
    beginFlight(sessionId);
    const startedAt = now();
    try {
      // traceId 在本轮第一次动作时生成，之后同轮所有动作共享（resume 开新的一枚）。
      // 入口已取消也要写审计行，所以 traceId / seq 在取消判断之前就分配。
      const traceId = traceFor(sessionId);
      const seq = nextSeq(sessionId, traceId);
      // 取消出口的审计：两条（入口已取消 / 在飞被取消）共用同一形状，
      // ok:false + failureKind:"cancel" + nextRung:"stop"，args 走统一脱敏。
      const recordCancelled = async (): Promise<ComputerUseToolOutcome> => {
        const outcome: ComputerUseToolOutcome = { ...cancelledOutcome(), traceId };
        await recordAudit(sessionId, request, traceId, seq, outcome, startedAt);
        return localized(outcome);
      };
      // 取消标记在**下发前**看一次：撤销 / 急停可能落在工具调用已经到达、还没排上租约的那一刻。
      // 不是消费式——在 resume 之前到达的每一条命令都拦，否则会漏掉后面紧跟的那几条。
      if (cancelled.has(sessionId)) return await recordCancelled();
      // safe stop（P0-3）：只拦写动作；读件（截图 / observe / verify）继续可诊断。
      // 第 3 次触发时**本身正常完成**，所以这里只拦第 4 次及以后。
      if (isComputerUseWriteAction(request.action) && safeStopped.has(sessionId)) {
        const texts = computerUseClosureTexts(cuLanguage());
        const blocked: ComputerUseToolOutcome = {
          ok: false,
          error: texts.safeStopBlocked(COMPUTER_USE_STUCK_LIMIT),
          failureKind: "noop",
          nextRung: "stop",
          traceId,
          safeStop: {
            blockedUntilResume: true,
            invalidCount: COMPUTER_USE_STUCK_LIMIT,
            signature: writeActionSignature(request),
          },
        };
        await recordAudit(sessionId, request, traceId, seq, blocked, startedAt);
        return localized(blocked);
      }
      const entryEpoch = capturedEpoch ?? epochOf(sessionId);
      const outcome = await dispatchInner(sessionId, request, entryEpoch);
      // 下发**后**再对一次代号：跑的过程中被取消，就把这一次的结果丢掉——桥端取消是 best-effort
      // （0.17.0 的标记可能晚到，已发生的物理动作也不回滚），但模型不该再拿它当「已经做到了」
      //（用户已经说了停）。
      // 同上：epoch 不匹配不意味着现在仍被取消（中间可能已经 resume），只有仍在取消态才放锁。
      if (invalidated(sessionId, entryEpoch)) {
        releaseIfStillCancelled(sessionId);
        return await recordCancelled();
      }
      const settled = await settleOutcome(sessionId, request, outcome);
      // 核对 / 分类也是异步的：期间被取消同样作废并补审计行（不留一条成功假象）。
      if (invalidated(sessionId, entryEpoch)) {
        releaseIfStillCancelled(sessionId);
        return await recordCancelled();
      }
      const withTrace: ComputerUseToolOutcome = { ...settled, traceId };
      await recordAudit(sessionId, request, traceId, seq, withTrace, startedAt);
      return localized(withTrace);
    } finally {
      endFlight(sessionId);
    }
  };

  return {
    dispatch,
    requestEpoch: (sessionId) => epochOf(sessionId),
    isCancelled: (sessionId) => cancelled.has(sessionId),
    noteHoldExpired: (sessionId) => expiredSessions.add(sessionId),
    forget: (sessionId) => {
      expiredSessions.delete(sessionId);
      cancelled.delete(sessionId);
      cancelEpoch.delete(sessionId);
      traceIds.delete(sessionId);
      stuckDetector.reset(sessionId);
      safeStopped.delete(sessionId);
    },
    cancel: (sessionId) => {
      // 通知桥先发（不 await）：写标记是磁盘操作，但取消的语义必须是同步生效的，
      // 不能让一个慢映射目录把 cancel 本身拖住。桥回不回执都不影响下面这张取消位。
      // **只在有在飞命令时**：桥端取消会杀该会话的 CDP worker / Edge，而开轮胶水每轮都会
      // 调一次 cancel；空闲轮也写标记的话，用户每发一条消息浏览器就重启一次、标签页全丢。
      if (deps.cancelGuest !== undefined && hasFlight(sessionId)) {
        try {
          const pending = deps.cancelGuest(sessionId);
          if (pending !== undefined) void pending.catch(() => undefined);
        } catch {
          // 桥端取消是 best-effort：宿主侧的取消位与资源释放不依赖它成功。
        }
      }
      // 资源先放：等在队列里的下一个会话不必等到 idle 线 / 硬上限。
      deps.lease.releaseSession(sessionId);
      // 轮次代号先 +1：在飞命令回来时对不上，结果作废（哪怕中间 resume 过）。
      cancelEpoch.set(sessionId, epochOf(sessionId) + 1);
      // 不管有没有在飞命令都置位：取消之后、resume 之前到达的每一条命令都要被拦。
      cancelled.add(sessionId);
    },
    resume: (sessionId) => {
      // 只清标记，不动代号：旧在飞命令仍按代号作废，新命令按当前代号放行。
      cancelled.delete(sessionId);
      // 新一轮 = 新的 traceId；上一轮的卡住账与 safe stop 一并清零（第 4 次及以后的写
      // 动作才被拦，resume 是唯一的解封点）。
      traceIds.delete(sessionId);
      stuckDetector.reset(sessionId);
      safeStopped.delete(sessionId);
      const prefix = `${sessionId}\u0000`;
      for (const key of [...traceSeqs.keys()]) {
        if (key.startsWith(prefix)) traceSeqs.delete(key);
      }
    },
  };
}
