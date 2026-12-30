/**
 * macOS 签名要求的判定（updater/mac-signature.ts）。
 *
 * 钉两件事：解析（`codesign -d -r-` 的输出 → stable / adhoc，样本是真机输出），以及取签名的那一步
 * （只在打包的 macOS 上跑、失败不抛）。测试不真的调 codesign：取签名那步注入替身。
 *
 * 判错的代价不对称：把 ad-hoc 认成 stable，用户会点了「重启安装」再失败；把 stable 认成 adhoc
 * 只是少一个下载键。所以拿不准的一律 adhoc——下面的「读不出来」用例钉的就是这条。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  detectMacSignature,
  designatedRequirementOf,
  parseDesignatedRequirement,
  type CodesignRunner,
  type MacSignatureContext,
} from "./mac-signature.ts";

/** Electron 自带二进制：ad-hoc 签名，codesign 给的是推定要求（行首带 #） */
const ADHOC_OUTPUT = [
  "Executable=/Users/me/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
  '# designated => cdhash H"2d736f70f78371a38977a25c4d5e1991d1dba133"',
  "",
].join("\n");

/** 用一张非 Apple 签发的固定证书签出来的包（本机已装的 orbita.app，实测） */
const FIXED_CERT_OUTPUT = [
  "Executable=/Applications/orbita.app/Contents/MacOS/orbita",
  'designated => identifier "com.orbita.desktop" and certificate root = H"ff1688211b6af7b8196eef7fc03adf0448c17c12"',
  "",
].join("\n");

/** Developer ID 签的包（本机 Android Studio，实测） */
const DEVELOPER_ID_OUTPUT = [
  "Executable=/Applications/Android Studio.app/Contents/MacOS/Android Studio",
  'designated => identifier "com.google.android.studio" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = EQHXZ8M8AV',
  "",
].join("\n");

describe("parseDesignatedRequirement —— codesign -d -r- 的输出 → stable / adhoc", () => {
  test("cdhash 是 ad-hoc（行首带不带 # 都认）：要求绑在这一次构建上，旧版认不出新版", () => {
    assert.equal(parseDesignatedRequirement(ADHOC_OUTPUT), "adhoc");
    assert.equal(parseDesignatedRequirement('designated => cdhash H"2d736f70f78371a38977a25c4d5e1991d1dba133"'), "adhoc");
  });

  test("固定证书的要求跨版本不变 → stable：certificate root / certificate leaf / anchor apple generic", () => {
    assert.equal(parseDesignatedRequirement(FIXED_CERT_OUTPUT), "stable");
    assert.equal(
      parseDesignatedRequirement('designated => identifier "com.orbita.desktop" and certificate leaf = H"ff1688211b6af7b8196eef7fc03adf0448c17c12"'),
      "stable",
    );
    assert.equal(parseDesignatedRequirement(DEVELOPER_ID_OUTPUT), "stable");
  });

  test("空串、垃圾串、codesign 的报错、没有要求正文 → 一律 adhoc", () => {
    assert.equal(parseDesignatedRequirement(""), "adhoc");
    assert.equal(parseDesignatedRequirement("hello world"), "adhoc");
    assert.equal(parseDesignatedRequirement("Executable=/Applications/orbita.app/Contents/MacOS/orbita"), "adhoc");
    assert.equal(parseDesignatedRequirement("/tmp: bundle format unrecognized, invalid, or unsuitable"), "adhoc");
    assert.equal(parseDesignatedRequirement("/Applications/x.app: code object is not signed at all"), "adhoc");
    assert.equal(parseDesignatedRequirement("designated =>"), "adhoc");
    assert.equal(parseDesignatedRequirement("designated => \n"), "adhoc");
  });

  test("标识符里恰好带 cdhash 字样不算关键字（先摘掉引号串再找）", () => {
    assert.equal(parseDesignatedRequirement('designated => identifier "com.cdhash.app" and certificate leaf = H"ab12"'), "stable");
  });

  test("designatedRequirementOf 给出要求原文；没有那一行是 null", () => {
    assert.equal(designatedRequirementOf(ADHOC_OUTPUT), 'cdhash H"2d736f70f78371a38977a25c4d5e1991d1dba133"');
    assert.equal(designatedRequirementOf("Executable=/a/b\n"), null);
    assert.equal(designatedRequirementOf(""), null);
  });
});

interface RunCall {
  file: string;
  args: readonly string[];
  timeout: number;
}

type Reply = { error: Error | null; stderr: string } | "throw";

/** codesign 的替身：记下每次调用，按 `reply` 回话（或同步抛错） */
function fakeCodesign(reply: (call: RunCall) => Reply): { run: CodesignRunner; calls: RunCall[] } {
  const calls: RunCall[] = [];
  const run: CodesignRunner = (file, args, options, done) => {
    const call: RunCall = { file, args: [...args], timeout: options.timeout };
    calls.push(call);
    const answer = reply(call);
    if (answer === "throw") throw new Error("execFile 同步抛错");
    done(answer.error, answer.stderr);
  };
  return { run, calls };
}

const PACKAGED_MAC: MacSignatureContext = {
  packaged: true,
  platform: "darwin",
  execPath: "/Applications/orbita.app/Contents/MacOS/orbita",
};

describe("detectMacSignature —— 只在打包的 macOS 上问一次 codesign", () => {
  test("dev 与非 macOS 不去问（那个值在这些场景不参与判定）", async () => {
    const { run, calls } = fakeCodesign(() => ({ error: null, stderr: FIXED_CERT_OUTPUT }));
    for (const context of [
      { ...PACKAGED_MAC, packaged: false },
      { ...PACKAGED_MAC, platform: "win32" },
      { ...PACKAGED_MAC, platform: "linux" },
    ]) {
      assert.equal(await detectMacSignature(context, run), "adhoc");
    }
    assert.equal(calls.length, 0, "一次都不该调 codesign");
  });

  test("打包的 macOS：对可执行文件跑 `codesign -d -r-`（带超时），读 stderr 判定", async () => {
    const { run, calls } = fakeCodesign(() => ({ error: null, stderr: FIXED_CERT_OUTPUT }));
    assert.equal(await detectMacSignature(PACKAGED_MAC, run), "stable");
    assert.deepEqual(calls, [
      { file: "codesign", args: ["-d", "-r-", "/Applications/orbita.app/Contents/MacOS/orbita"], timeout: 3_000 },
    ]);
  });

  test("打包的 macOS，ad-hoc 输出 → adhoc", async () => {
    const { run } = fakeCodesign(() => ({ error: null, stderr: ADHOC_OUTPUT }));
    assert.equal(await detectMacSignature(PACKAGED_MAC, run), "adhoc");
  });

  test("codesign 失败、超时、输出读不出要求、替身同步抛错 → 都是 adhoc，不 reject", async (t) => {
    t.mock.method(console, "warn", () => undefined);
    const timeoutError = Object.assign(new Error("spawned process timed out"), { killed: true });
    const cases: Reply[] = [
      { error: new Error("Command failed: codesign -d -r- …\ncodesign: code object is not signed at all"), stderr: "" },
      { error: timeoutError, stderr: "" },
      { error: null, stderr: "bundle format unrecognized, invalid, or unsuitable" },
      { error: null, stderr: "" },
      "throw",
    ];
    for (const reply of cases) {
      const { run, calls } = fakeCodesign(() => reply);
      assert.equal(await detectMacSignature(PACKAGED_MAC, run), "adhoc");
      assert.equal(calls.length, 1, "问一次就定论，不重试");
    }
  });
});
