import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { errorCode, ioErrorCode, isNotFound, isUnreadable } from "./fs-errors.ts";

describe("isNotFound", () => {
  test("ENOENT 是「查无此物」——目录还没建，返回空是对的", () => {
    assert.equal(isNotFound(Object.assign(new Error("no such file"), { code: "ENOENT" })), true);
  });

  // 这条是这一刀的由来：权限坏了曾经被当成「一条都没有」
  test("EACCES 不是「没有」，是「读不出来」", () => {
    assert.equal(isNotFound(Object.assign(new Error("permission denied"), { code: "EACCES" })), false);
  });

  test("ENOTDIR 也不是「没有」——该是目录的地方成了文件，说明盘上的东西不对劲", () => {
    assert.equal(isNotFound(Object.assign(new Error("not a directory"), { code: "ENOTDIR" })), false);
  });

  test("不带 code 的普通错误不算「没有」", () => {
    assert.equal(isNotFound(new Error("boom")), false);
  });

  test("null / 字符串这类非对象不会把判定弄崩", () => {
    assert.equal(isNotFound(null), false);
    assert.equal(isNotFound("ENOENT"), false);
    assert.equal(errorCode(undefined), null);
  });

  test("code 不是字符串就当没有 code", () => {
    assert.equal(errorCode(Object.assign(new Error("x"), { code: 2 })), null);
  });
});

describe("isUnreadable / ioErrorCode：在却读不出来，不列白名单；程序错不算", () => {
  const io = (code: string): Error => Object.assign(new Error(`${code}: x`), { code, syscall: "read" });

  test("系统报的每一个非 ENOENT 的码都算读不出来（不只是常见的那几个）", () => {
    for (const code of ["EISDIR", "EACCES", "EPERM", "EIO", "EBUSY", "ELOOP", "ESTALE", "ENXIO", "EMFILE", "ENOTDIR", "EAGAIN"]) assert.equal(isUnreadable(io(code)), true, code);
  });

  test("ENOENT 是不在，不是读不出来；它仍是系统报的错", () => {
    assert.equal(isUnreadable(io("ENOENT")), false);
    assert.equal(ioErrorCode(io("ENOENT")), "ENOENT");
  });

  test("没有 code 的（TypeError）、Node 自己的 ERR_*、非对象：是程序错，不算", () => {
    assert.equal(isUnreadable(new TypeError("x is not a function")), false);
    assert.equal(isUnreadable(Object.assign(new RangeError("out of range"), { code: "ERR_OUT_OF_RANGE" })), false);
    assert.equal(ioErrorCode(Object.assign(new Error("x"), { code: "ERR_INVALID_ARG_TYPE" })), null);
    assert.equal(isUnreadable("EIO"), false);
    assert.equal(isUnreadable(null), false);
  });
});
