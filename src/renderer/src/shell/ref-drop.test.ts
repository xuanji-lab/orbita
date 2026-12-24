import { describe, it } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { LINKED_SESSION_MIME, TASK_REF_MIME, linkedRefPayload, taskRefPayload } from "../../../shared/task-ref.ts";
import { linkedDrag, linkedSelfKey, refDropOf, taskDrag, taskSelfKey, type RefDrag } from "./ref-drop.ts";

describe("refDropOf：拖进输入框的东西", () => {
  it("本机输入框：任务插任务胶囊、互联电脑会话插会话胶囊、文件照旧", () => {
    strictEqual(refDropOf([TASK_REF_MIME, "text/plain"], false), "task");
    strictEqual(refDropOf([LINKED_SESSION_MIME, "text/plain"], false), "linked");
    strictEqual(refDropOf(["Files"], false), "files");
    strictEqual(refDropOf(["text/plain"], false), null);
  });

  it("互联电脑会话的输入框：本机任务与互联电脑会话一律拒，文件不归它管", () => {
    strictEqual(refDropOf([TASK_REF_MIME], true), "refuse");
    strictEqual(refDropOf([LINKED_SESSION_MIME], true), "refuse");
    strictEqual(refDropOf([LINKED_SESSION_MIME, TASK_REF_MIME, "Files"], true), "refuse");
    strictEqual(refDropOf(["Files"], true), "files");
    strictEqual(refDropOf([], true), null);
  });
});

describe("拖出去带什么：会话自己的「是谁」也带上，拖进它自己的输入框什么都不算", () => {
  const task = { id: "7d1e0c4a-1111-4222-8333-444455556666", title: "推第 3 节" };
  const mine = { ref: "cloud:gpubox/ws-1/s-1", title: "跑实验", owner: null, mine: true };
  const sams = { ref: "cloud:gpubox/ws-1/s-2", title: "Fix loader", owner: "Sam Lee", mine: false };
  const types = (drag: RefDrag): string[] => drag.map(([type]) => type);

  it("本机任务：任务的 payload + 它自己的类型", () => {
    deepStrictEqual(taskDrag(task), [
      [TASK_REF_MIME, taskRefPayload(task)],
      [taskSelfKey(task.id), ""],
    ]);
  });
  it("互联电脑上的会话：会话的 payload + 它自己的类型；两台电脑上同一个 id 的「是谁」不同", () => {
    deepStrictEqual(linkedDrag(sams), [
      [LINKED_SESSION_MIME, linkedRefPayload(sams)],
      [linkedSelfKey(sams.ref), ""],
    ]);
    strictEqual(linkedSelfKey("cloud:gpubox/ws-1/s-1") === linkedSelfKey("cloud:gpubox2/ws-1/s-1"), false);
    strictEqual(linkedSelfKey(mine.ref) === taskSelfKey(task.id), false);
  });
  it("「是谁」的类型名全是小写（DataTransfer 会把类型名改成小写）", () => {
    for (const type of [...types(taskDrag(task)), ...types(linkedDrag(mine))]) strictEqual(type, type.toLowerCase());
  });
  it("拖它自己：本机的、我在互联电脑上的、右栏里队友的，都什么都不算——拒绝那一句也不出", () => {
    strictEqual(refDropOf(types(taskDrag(task)), false, taskSelfKey(task.id)), null);
    strictEqual(refDropOf(types(linkedDrag(mine)), true, linkedSelfKey(mine.ref)), null);
    strictEqual(refDropOf(types(linkedDrag(sams)), false, linkedSelfKey(sams.ref)), null);
  });
  it("拖别的会话照旧：本机输入框收，互联电脑会话的输入框拒", () => {
    strictEqual(refDropOf(types(linkedDrag(sams)), false, taskSelfKey(task.id)), "linked");
    strictEqual(refDropOf(types(taskDrag(task)), true, linkedSelfKey(mine.ref)), "refuse");
    strictEqual(refDropOf(types(linkedDrag(sams)), true, linkedSelfKey(mine.ref)), "refuse");
  });
});
