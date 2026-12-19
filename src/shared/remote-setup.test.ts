import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isCloudAddWorkspaceArgs,
  isCloudAdoptArgs,
  isCloudComputerDraft,
  isCloudListDirsArgs,
  isCloudProbeArgs,
  isCloudRemoveWorkspaceArgs,
  isCloudSetNameArgs,
  isPersonId,
  isPersonName,
  isSshTarget,
  personNameProblem,
} from "./remote-setup.ts";

describe("SSH 目标", () => {
  it("主机 / 用户@主机 / IP / 别名可以", () => {
    for (const ok of ["gpubox", "dev@gpubox", "100.64.0.10", "dev@100.64.0.10", "my-box.tail1234.ts.net"]) {
      strictEqual(isSshTarget(ok), true, ok);
    }
  });
  it("空白、shell 元字符、选项开头、多个 @、首尾空格都拒", () => {
    for (const bad of ["", " gpubox", "gpubox ", "a b", "gpubox;rm", "$(x)", "-oProxyCommand=x", "a@b@c", "@gpubox", "dev@", "~/x"]) {
      strictEqual(isSshTarget(bad), false, bad);
    }
    strictEqual(isSshTarget(12), false);
  });
});

describe("配置与新建的入参", () => {
  it("草稿：名字、SSH 目标、登录目录（null 或绝对路径）", () => {
    strictEqual(isCloudComputerDraft({ name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null }), true);
    strictEqual(isCloudComputerDraft({ name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: "/home/dev/.claude" }), true);
    strictEqual(isCloudComputerDraft({ name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: "relative" }), false);
    strictEqual(isCloudComputerDraft({ name: " ", ssh: "gpubox", claudeConfigDir: null }), false);
  });
  it("探测：按 id 或按草稿", () => {
    strictEqual(isCloudProbeArgs({ id: "gpubox" }), true);
    strictEqual(isCloudProbeArgs({ id: "../x" }), false);
    strictEqual(isCloudProbeArgs({ draft: { name: "x", ssh: "x", claudeConfigDir: null } }), true);
  });
  it("列目录：path 为 null（家目录）或绝对路径", () => {
    strictEqual(isCloudListDirsArgs({ computerId: "gpubox", path: null }), true);
    strictEqual(isCloudListDirsArgs({ computerId: "gpubox", path: "/home/dev" }), true);
    strictEqual(isCloudListDirsArgs({ computerId: "gpubox", path: "home" }), false);
  });
  it("登记 / 移除共享工作区", () => {
    strictEqual(isCloudAddWorkspaceArgs({ computerId: "gpubox", dir: "/home/dev/orbita", name: "orbita" }), true);
    strictEqual(isCloudAddWorkspaceArgs({ computerId: "gpubox", dir: "/home/dev/orbita", name: "" }), false);
    strictEqual(isCloudRemoveWorkspaceArgs({ host: "gpubox", dir: "/home/dev/orbita" }), true);
    strictEqual(isCloudRemoveWorkspaceArgs({ host: "", dir: "/x" }), false);
  });
  it("人名：去首尾空白后 1–40 个字符（按字符数，不按 UTF-16 单元），不含控制字符；必填，没有 null", () => {
    strictEqual(isPersonName("alex"), true);
    strictEqual(isPersonName("  周航 "), true);
    strictEqual(isPersonName("字".repeat(40)), true);
    strictEqual(isPersonName("😀".repeat(40)), true);
    strictEqual(isPersonName("x".repeat(41)), false);
    strictEqual(isPersonName("   "), false);
    strictEqual(isPersonName("a\tb"), false);
    strictEqual(isPersonName("a\u0085b"), false);
    strictEqual(isPersonName("Alex\ud800"), false); // 落单的代理项写不成 UTF-8
    strictEqual(isPersonName(null), false);
  });
  it("人名哪里不行：空着不解释；太长、控制 / 改写方向的字符、只有看不见的字符各有原因", () => {
    strictEqual(personNameProblem("  "), "empty");
    strictEqual(personNameProblem("x".repeat(41)), "too-long");
    strictEqual(personNameProblem("Alex\u202eniL"), "bad-char"); // RLO 会把后面的界面文字倒过来
    strictEqual(personNameProblem("\u2067Alex"), "bad-char");
    strictEqual(personNameProblem("\u200b"), "invisible");
    strictEqual(personNameProblem("\u200b \u200d\ufeff"), "invisible");
    strictEqual(isPersonName("\u200b"), false);
    // 格式字符夹在看得见的字里不拒（零宽连接符是 emoji 序列的正当组成）；查重时助手忽略它们
    strictEqual(personNameProblem("Alex Lin\u200b"), null);
    strictEqual(personNameProblem("\u{1F469}\u200d\u{1F4BB} Sam"), null);
  });
  it("身份 id：32 位小写十六进制（客户端随机生成），邮箱 / claimed: 之类都不是", () => {
    strictEqual(isPersonId("0123456789abcdef0123456789abcdef"), true);
    strictEqual(isPersonId("0123456789ABCDEF0123456789ABCDEF"), false);
    strictEqual(isPersonId("me@example.com"), false);
    strictEqual(isPersonId("claimed:Alex"), false);
  });
  it("起名 / 认领的入参", () => {
    strictEqual(isCloudSetNameArgs({ computerId: "gpubox", name: "Alex" }), true);
    strictEqual(isCloudSetNameArgs({ computerId: "gpubox", name: "" }), false);
    strictEqual(isCloudSetNameArgs({ computerId: "../x", name: "Alex" }), false);
    strictEqual(isCloudAdoptArgs({ computerId: "gpubox", personId: "0123456789abcdef0123456789abcdef" }), true);
    strictEqual(isCloudAdoptArgs({ computerId: "gpubox", personId: "Alex" }), false);
  });
});
