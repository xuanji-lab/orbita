import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isCloudAddWorkspaceArgs,
  isCloudComputerDraft,
  isCloudListDirsArgs,
  isCloudProbeArgs,
  isCloudRemoveWorkspaceArgs,
  isMeName,
  isSshTarget,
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
  it("我的名字：null 清掉，或 1–40 字", () => {
    strictEqual(isMeName(null), true);
    strictEqual(isMeName("alex"), true);
    strictEqual(isMeName(""), false);
  });
});
