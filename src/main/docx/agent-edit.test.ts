/**
 * agent 的 `edit_docx` 在主进程这一层：白名单、写权租约与会话归属。
 *
 * 这一层**什么都不写**，所以能钉住的是：路径该不该放行、请求该不该转给这个会话、
 * 转发时填了什么、以及转给了哪条租约。放行的判据与 `fs:read` 同一道（realpath 之后判
 * 根内、只认 .docx）；写权按文件身份（realpath + dev/ino）找持有窗口，没有租约回
 * not-open，会话 / 工作区对不上回 readonly——绝不兑底写盘。
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DocxAgentEditRequest, DocxEditOutcome, DocxEditRequestMessage } from "../../shared/docx.ts";
import type { FileRoot } from "../../shared/files.ts";
import { applyDocxEditRequest, type DocxEditDeps } from "./agent-edit.ts";
import { DocxLeaseRegistry, docxIdentity, type DocxLease } from "./lease.ts";

let root = "";
let outside = "";
let roots: FileRoot[] = [];
const sent: DocxEditRequestMessage[] = [];
const dispatched: DocxLease[] = [];

const request = (path: string): DocxAgentEditRequest => ({
  sessionId: "s1",
  workspaceId: "w1",
  path,
  replace: "新话",
  find: "旧话",
});

const capture = async (message: DocxEditRequestMessage, lease: DocxLease): Promise<DocxEditOutcome> => {
  sent.push(message);
  dispatched.push(lease);
  return { ok: true, path: message.request.path, groups: [], skipped: [], note: null };
};

/** 登记一份文档的写权（模拟「某个窗口已经把它打开」） */
async function leasFor(
  path: string,
  owner: { webContentsId: number; sessionId: string | null; workspaceId: string | null },
): Promise<{ leases: DocxLeaseRegistry; lease: DocxLease }> {
  const identity = await docxIdentity(path);
  assert.ok(identity !== null);
  const leases = new DocxLeaseRegistry();
  const grant = leases.acquire({ key: identity.key, path: identity.path, owner });
  assert.equal(grant.granted, true);
  return { leases, lease: grant.lease };
}

const deps = (leases: DocxLeaseRegistry): DocxEditDeps => ({ roots, leases, dispatch: capture });

before(async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orbita-docx-agent-")));
  outside = base;
  await mkdir(join(base, "ws"), { recursive: true });
  root = await realpath(join(base, "ws"));
  await writeFile(join(root, "paper.docx"), "PK fake");
  await writeFile(join(root, "notes.txt"), "text");
  await writeFile(join(outside, "elsewhere.docx"), "PK fake");
  roots = [{ kind: "workspace", label: "ws", path: root, exists: true }];
});

after(async () => {
  await rm(join(root, ".."), { recursive: true, force: true });
});

describe("applyDocxEditRequest", () => {
  it("根内的 .docx + 本会话持有写权：转发给持有者，路径换成 realpath", async () => {
    sent.length = 0;
    dispatched.length = 0;
    const { leases, lease } = await leasFor(join(root, "paper.docx"), {
      webContentsId: 3,
      sessionId: "s1",
      workspaceId: "w1",
    });
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(join(root, "paper.docx")),
    });
    assert.equal(outcome.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(dispatched[0], lease);
    const message = sent[0] as DocxEditRequestMessage;
    assert.equal(message.request.path, join(root, "paper.docx"));
    assert.equal(message.sessionId, "s1");
    assert.equal(message.request.workspaceId, "w1");
    assert.equal(message.request.replace, "新话");
  });

  it("文档没在任何窗口里打开：not-open，不转发", async () => {
    sent.length = 0;
    const leases = new DocxLeaseRegistry();
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(join(root, "paper.docx")),
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.reason : "", "not-open");
    assert.equal(sent.length, 0);
  });

  it("另一个会话持有写权：readonly，不转发", async () => {
    sent.length = 0;
    const { leases } = await leasFor(join(root, "paper.docx"), {
      webContentsId: 9,
      sessionId: "other-session",
      workspaceId: "w1",
    });
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(join(root, "paper.docx")),
    });
    assert.equal(outcome.ok === false ? outcome.reason : "", "readonly");
    assert.match(outcome.ok === false ? outcome.error : "", /另一个会话/);
    assert.equal(sent.length, 0);
  });

  it("同一个会话但工作区对不上：readonly，不转发", async () => {
    sent.length = 0;
    const { leases } = await leasFor(join(root, "paper.docx"), {
      webContentsId: 9,
      sessionId: "s1",
      workspaceId: "other-workspace",
    });
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(join(root, "paper.docx")),
    });
    assert.equal(outcome.ok === false ? outcome.reason : "", "readonly");
    assert.equal(sent.length, 0);
  });

  it("同一窗口另一个会话 / 工作区的标签打开：不夺写权；该会话 agent 编辑回 readonly，原会话仍路由", async () => {
    const target = join(root, "paper-cross-session.docx");
    await writeFile(target, "PK fake");
    const { leases, lease } = await leasFor(target, {
      webContentsId: 7,
      sessionId: "s1",
      workspaceId: "w1",
    });
    const identity = await docxIdentity(target);
    assert.ok(identity !== null);

    // 同一 webContents、同工作区，另一个会话的标签试图打开同一份文档
    const otherSession = leases.acquire({
      key: identity.key,
      path: identity.path,
      owner: { webContentsId: 7, sessionId: "s2", workspaceId: "w1" },
    });
    assert.equal(otherSession.granted, false);
    assert.equal(otherSession.lease.leaseId, lease.leaseId);
    // 同一会话、另一个工作区同样只读
    const otherWorkspace = leases.acquire({
      key: identity.key,
      path: identity.path,
      owner: { webContentsId: 7, sessionId: "s1", workspaceId: "w2" },
    });
    assert.equal(otherWorkspace.granted, false);

    // 另一会话的 agent 编辑：readonly，不转发
    sent.length = 0;
    dispatched.length = 0;
    const denied = await applyDocxEditRequest(deps(leases), {
      sessionId: "s2",
      workspaceId: "w1",
      request: request(target),
    });
    assert.equal(denied.ok === false ? denied.reason : "", "readonly");
    assert.equal(sent.length, 0);

    // 原会话（第一标签）不受影响：仍路由到原 owner
    const allowed = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(target),
    });
    assert.equal(allowed.ok, true);
    assert.equal(dispatched[0], lease);
  });

  it("新任务 null→正式 sessionId / 切工作区：updateOwner 后 agent 按新上下文路由，旧上下文 readonly", async () => {
    const target = join(root, "paper-lease-update.docx");
    await writeFile(target, "PK fake");
    const { leases, lease } = await leasFor(target, {
      webContentsId: 8,
      sessionId: null,
      workspaceId: null,
    });
    const identity = await docxIdentity(target);
    assert.ok(identity !== null);

    // 新任务刚拿到正式 sessionId、会话绑到工作区：活跃标签把租约 owner 更新过去
    const updated = leases.updateOwner({
      leaseId: lease.leaseId,
      webContentsId: 8,
      identity,
      owner: { webContentsId: 8, sessionId: "s-real", workspaceId: "w-real" },
    });
    assert.equal(updated?.leaseId, lease.leaseId);

    // 新上下文（正式 sessionId + 工作区）：agent 编辑成功路由到该标签
    sent.length = 0;
    dispatched.length = 0;
    const allowed = await applyDocxEditRequest(deps(leases), {
      sessionId: "s-real",
      workspaceId: "w-real",
      request: request(target),
    });
    assert.equal(allowed.ok, true);
    assert.equal(dispatched[0], lease);

    // 旧上下文（null / null 已不是 owner）：readonly，不转发
    sent.length = 0;
    const denied = await applyDocxEditRequest(deps(leases), {
      sessionId: "s-real",
      workspaceId: null,
      request: request(target),
    });
    assert.equal(denied.ok === false ? denied.reason : "", "readonly");
    assert.equal(sent.length, 0);

    // 保存授权只看令牌 + 窗口 + 文档：会话 / 工作区变了，令牌依然可写
    assert.equal(leases.canWrite(lease.leaseId, 8), true);
  });

  it("硬链接别名与大小写变体都认成同一份文档（路由到同一个持有者）", async () => {
    const original = join(root, "paper.docx");
    const alias = join(root, "paper-alias.docx");
    try {
      await link(original, alias);
    } catch {
      // 非 NTFS 卷不支持硬链接：跳过这一条，不假装通过
      return;
    }
    const { leases, lease } = await leasFor(original, {
      webContentsId: 4,
      sessionId: "s1",
      workspaceId: "w1",
    });
    sent.length = 0;
    dispatched.length = 0;
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(alias),
    });
    assert.equal(outcome.ok, true);
    assert.equal(dispatched[0], lease);
    if (process.platform === "win32") {
      const upper = join(root, "PAPER.DOCX");
      const second = await applyDocxEditRequest(deps(leases), {
        sessionId: "s1",
        workspaceId: "w1",
        request: request(upper),
      });
      assert.equal(second.ok, true);
    }
  });

  it("保存换 inode 后（已重绑）：agent 编辑仍路由到同一个 owner", async () => {
    const target = join(root, "paper-save.docx");
    await writeFile(target, "PK v1");
    const { leases, lease } = await leasFor(target, {
      webContentsId: 5,
      sessionId: "s1",
      workspaceId: "w1",
    });
    // 模拟保存：临时文件 + rename 覆盖（换 inode），再按新身份重绑
    const temp = join(root, "paper-save.tmp");
    await writeFile(temp, "PK v2");
    await rename(temp, target);
    const identity = await docxIdentity(target);
    assert.ok(identity !== null);
    leases.rebind(lease.leaseId, identity);

    sent.length = 0;
    dispatched.length = 0;
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(target),
    });
    assert.equal(outcome.ok, true);
    assert.equal(dispatched[0], lease);
  });

  it("文件在外部被换掉、租约还没重绑：仍按路径路由到 owner（不是 not-open）", async () => {
    const target = join(root, "paper-external.docx");
    await writeFile(target, "PK v1");
    const { leases, lease } = await leasFor(target, {
      webContentsId: 6,
      sessionId: "s1",
      workspaceId: "w1",
    });
    const temp = join(root, "paper-external.tmp");
    await writeFile(temp, "PK v2");
    await rename(temp, target);

    sent.length = 0;
    dispatched.length = 0;
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(target),
    });
    assert.equal(outcome.ok, true);
    assert.equal(dispatched[0], lease);
  });

  it("根外（工作区旁边那份）：拒绝，不转发", async () => {
    sent.length = 0;
    const { leases } = await leasFor(join(outside, "elsewhere.docx"), {
      webContentsId: 3,
      sessionId: "s1",
      workspaceId: "w1",
    });
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(join(outside, "elsewhere.docx")),
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false ? outcome.reason : "", "invalid");
    assert.equal(sent.length, 0);
  });

  it("不是 .docx：拒绝", async () => {
    const leases = new DocxLeaseRegistry();
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(join(root, "notes.txt")),
    });
    assert.equal(outcome.ok === false ? outcome.reason : "", "invalid");
  });

  it("相对路径：拒绝（agent 进程负责拼绝对路径）", async () => {
    const leases = new DocxLeaseRegistry();
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request("paper.docx"),
    });
    assert.equal(outcome.ok === false ? outcome.reason : "", "invalid");
  });

  it("文件不在磁盘上：拒绝，并说清是哪一份", async () => {
    const leases = new DocxLeaseRegistry();
    const outcome = await applyDocxEditRequest(deps(leases), {
      sessionId: "s1",
      workspaceId: "w1",
      request: request(join(root, "gone.docx")),
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.ok === false ? outcome.error : "", /不在磁盘上/);
  });
});
