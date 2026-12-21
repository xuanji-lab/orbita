import { deepStrictEqual, doesNotMatch } from "node:assert/strict";
import { describe, test } from "node:test";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { officeBatchStateText, officeDiscardFailureText, officeProbeText, officeRenderFailureText, officeRevertFailureText } from "./office-text.ts";
import type { OfficeRenderFailure } from "../../../../shared/office.ts";

const CJK_OR_FULLWIDTH = /[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff01-\uff5e]/;

/**
 * 这几句的中文是**逐字搬**自旧的主进程字符串（2026-11-30 拆文案时钉住）。
 * 改这里之前先想清楚：它不是新文案，是同一句话换了生成位置。
 */
describe("office 文案：中文逐字不变、英文不露中文", () => {
  test("探测失败：没有候选 / 逐个候选的原因", () => {
    deepStrictEqual(officeProbeText({ code: "no-candidates" }, zh.office), "未找到可用的 OfficeCLI。试过：没有候选路径");
    deepStrictEqual(
      officeProbeText(
        {
          code: "all-failed",
          attempts: [
            { path: "/a/officecli", why: "missing" },
            { path: "/b/officecli", why: "timeout" },
            { path: "/c/officecli", why: "exit", exit: 7 },
          ],
        },
        zh.office,
      ),
      "未找到可用的 OfficeCLI。试过：/a/officecli（不存在）；/b/officecli（--version 失败：超时）；/c/officecli（--version 失败：exit 7）",
    );
  });

  test("渲染降级：格式、体积、超时、退出码、没输出 HTML、没装", () => {
    const cases: [OfficeRenderFailure, string][] = [
      [{ code: "unsupported-format" }, "只有 .xlsx / .pptx 走 Office 渲染"],
      [{ code: "html-too-large", megabytes: 9, limitMegabytes: 8 }, "渲染结果 9 MB，超过 8 MB 上限（已退回数据视图）"],
      [{ code: "render-timeout", seconds: 60 }, "OfficeCLI 渲染超时（60 秒）"],
      [{ code: "render-failed", exit: 3, output: "boom" }, "OfficeCLI 渲染失败（exit 3）：boom"],
      [{ code: "render-no-html", preview: "<html" }, "OfficeCLI 没有输出 HTML（前 120 字：<html）"],
      [{ code: "not-installed", reason: { code: "no-candidates" } }, "未找到可用的 OfficeCLI。试过：没有候选路径"],
    ];
    for (const [failure, expected] of cases) {
      deepStrictEqual(officeRenderFailureText(failure, zh.office), expected);
    }
  });

  test("回退失败：五种原因，io 原样回系统的话", () => {
    deepStrictEqual(
      [
        officeRevertFailureText({ code: "no-session" }, zh.office),
        officeRevertFailureText({ code: "no-edits" }, zh.office),
        officeRevertFailureText({ code: "no-backup" }, zh.office),
        officeRevertFailureText({ code: "file-locked" }, zh.office),
        officeRevertFailureText({ code: "backup-damaged" }, zh.office),
        officeRevertFailureText({ code: "io", detail: "EIO: disk" }, zh.office),
      ],
      [
        "这条会话还没有 id，找不到这批改动的备份",
        "这个文件没有可回退的改动",
        "这一批没有备份（备份失败，或这条会话没有工作台），没法回退",
        "文件正被另一个程序占用（Excel / PowerPoint / 预览可能开着它），关掉它再回退",
        "备份不完整或已损坏，已拒绝回退（原文件没有动）",
        "EIO: disk",
      ],
    );
  });

  test("放弃备份失败 / 中断批次状态：中文逐字、英文不露中文", () => {
    deepStrictEqual(
      [
        officeDiscardFailureText({ code: "no-session" }, zh.office),
        officeDiscardFailureText({ code: "no-edits" }, zh.office),
        officeDiscardFailureText({ code: "not-discardable" }, zh.office),
        officeDiscardFailureText({ code: "io", detail: "EBUSY" }, zh.office),
      ],
      [
        "这条会话还没有 id，找不到这批改动的备份",
        "这个文件没有可放弃的备份",
        "这一批改动可以回退，不能直接放弃",
        "放弃备份失败：EBUSY",
      ],
    );
    deepStrictEqual(
      [
        officeBatchStateText("preparing", zh.office),
        officeBatchStateText("prepared", zh.office),
        officeBatchStateText("uncertain", zh.office),
      ],
      ["备份正在写入时上次编辑中断了", "上次编辑中断，备份已保留", "上次编辑超时或结果不确定，备份已保留"],
    );
  });

  test("英文表里这几句没有汉字 / 全角标点", () => {
    const rendered = [
      officeProbeText({ code: "no-candidates" }, en.office),
      officeProbeText(
        {
          code: "all-failed",
          attempts: [
            { path: "/a", why: "missing" },
            { path: "/b", why: "timeout" },
            { path: "/c", why: "exit", exit: 1 },
          ],
        },
        en.office,
      ),
      officeRenderFailureText({ code: "unsupported-format" }, en.office),
      officeRenderFailureText({ code: "html-too-large", megabytes: 9, limitMegabytes: 8 }, en.office),
      officeRenderFailureText({ code: "render-timeout", seconds: 60 }, en.office),
      officeRenderFailureText({ code: "render-failed", exit: 3, output: "boom" }, en.office),
      officeRenderFailureText({ code: "render-no-html", preview: "<html" }, en.office),
      officeRenderFailureText({ code: "not-installed", reason: { code: "no-candidates" } }, en.office),
      officeRevertFailureText({ code: "no-session" }, en.office),
      officeRevertFailureText({ code: "no-edits" }, en.office),
      officeRevertFailureText({ code: "no-backup" }, en.office),
      officeRevertFailureText({ code: "file-locked" }, en.office),
      officeRevertFailureText({ code: "backup-damaged" }, en.office),
      officeDiscardFailureText({ code: "no-session" }, en.office),
      officeDiscardFailureText({ code: "no-edits" }, en.office),
      officeDiscardFailureText({ code: "not-discardable" }, en.office),
      officeDiscardFailureText({ code: "io", detail: "EBUSY" }, en.office),
      officeBatchStateText("preparing", en.office),
      officeBatchStateText("prepared", en.office),
      officeBatchStateText("uncertain", en.office),
    ];
    for (const text of rendered) doesNotMatch(text, CJK_OR_FULLWIDTH);
  });
});
