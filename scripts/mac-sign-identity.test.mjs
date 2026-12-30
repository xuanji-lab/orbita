import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADHOC_REFUSED_MESSAGE,
  allowAdhocBuild,
  electronBuilderMacIdentityArgs,
  parseCodesigningIdentities,
  resolveSignIdentity,
  resolveSigningPlan,
  selectIdentityMatches,
  verifyArtifactSignature,
} from "./mac-sign-identity.mjs";

describe("resolveSignIdentity", () => {
  it("未设置时返回 null（没指定证书，怎么签由 resolveSigningPlan 决定）", () => {
    assert.equal(resolveSignIdentity({}), null);
  });

  it("空串与全空白返回 null", () => {
    assert.equal(resolveSignIdentity({ ORBITA_MAC_SIGN_IDENTITY: "" }), null);
    assert.equal(resolveSignIdentity({ ORBITA_MAC_SIGN_IDENTITY: "   \t " }), null);
  });

  it("去掉首尾空白后返回证书名（名字可含空格）", () => {
    assert.equal(resolveSignIdentity({ ORBITA_MAC_SIGN_IDENTITY: "orbita-sign" }), "orbita-sign");
    assert.equal(resolveSignIdentity({ ORBITA_MAC_SIGN_IDENTITY: "  orbita sign cert \n" }), "orbita sign cert");
  });
});

describe("parseCodesigningIdentities", () => {
  it("解析证书名（含带空格的名字）并去重", () => {
    const output = [
      "Policy: X.509 Basic",
      "  Matching identities",
      '  1) ABCDEF0123 "orbita sign" (CSSM OK)',
      '  2) 1234ABCDEF "orbita sign" (CSSM OK)',
      '  3) FEDCBA9876 "another-cert"',
      "  3 valid identities found",
    ].join("\n");
    assert.deepEqual(parseCodesigningIdentities(output), ["orbita sign", "another-cert"]);
  });

  it("过滤缺 codeSigning 扩展的证书与汇总行", () => {
    const output = [
      '  1) ABCDEF0123 "no-eku-cert" (Missing required extension)',
      '  2) 1234ABCDEF "good-cert"',
      "  1 valid identities found",
    ].join("\n");
    assert.deepEqual(parseCodesigningIdentities(output), ["good-cert"]);
  });

  it("空输出与无证书输出都返回空数组", () => {
    assert.deepEqual(parseCodesigningIdentities(""), []);
    assert.deepEqual(parseCodesigningIdentities("0 valid identities found"), []);
  });
});

describe("selectIdentityMatches", () => {
  it("子串匹配，与 electron-builder 的 line.includes 一致", () => {
    const names = ["orbita sign", "orbita sign (old)", "other"];
    assert.deepEqual(selectIdentityMatches(names, "orbita sign"), ["orbita sign", "orbita sign (old)"]);
    assert.deepEqual(selectIdentityMatches(names, "orbita sign (old)"), ["orbita sign (old)"]);
  });

  it("无命中返回空数组", () => {
    assert.deepEqual(selectIdentityMatches(["a", "b"], "c"), []);
  });
});

describe("electronBuilderMacIdentityArgs", () => {
  it("null 与显式 - 不产生覆盖参数（走 package.json 的 ad-hoc 配置）", () => {
    assert.deepEqual(electronBuilderMacIdentityArgs(null), []);
    assert.deepEqual(electronBuilderMacIdentityArgs("-"), []);
  });

  it("生成点号形式的单 token 覆盖参数", () => {
    assert.deepEqual(electronBuilderMacIdentityArgs("orbita sign"), ["--config.mac.identity=orbita sign"]);
  });
});

describe("allowAdhocBuild", () => {
  it("只有显式的 1 才放行 ad-hoc 包", () => {
    assert.equal(allowAdhocBuild({ ORBITA_MAC_ALLOW_ADHOC: "1" }), true);
    assert.equal(allowAdhocBuild({ ORBITA_MAC_ALLOW_ADHOC: " 1 " }), true);
  });

  it("未设置与顺手填的别的值都不放行", () => {
    assert.equal(allowAdhocBuild({}), false);
    for (const value of ["", "0", "true", "yes", "adhoc"]) {
      assert.equal(allowAdhocBuild({ ORBITA_MAC_ALLOW_ADHOC: value }), false, value);
    }
  });
});

describe("resolveSigningPlan —— 正式包必须用固定证书签名", () => {
  it("设了证书名：signed，用这张证书（放行开关不参与）", () => {
    for (const allowAdhoc of [false, true]) {
      assert.deepEqual(resolveSigningPlan({ identity: "orbita sign", allowAdhoc }), { mode: "signed", identity: "orbita sign" });
    }
  });

  it("没设证书、没放行：refused，不再静默产出 ad-hoc 包；报错写清两个变量怎么设", () => {
    for (const identity of [null, "-"]) {
      const plan = resolveSigningPlan({ identity, allowAdhoc: false });
      assert.equal(plan.mode, "refused");
      assert.equal(plan.message, ADHOC_REFUSED_MESSAGE);
      assert.match(plan.message, /ORBITA_MAC_SIGN_IDENTITY=<证书名>/);
      assert.match(plan.message, /ORBITA_MAC_ALLOW_ADHOC=1/);
      assert.match(plan.message, /自动更新/);
    }
  });

  it("没设证书且显式放行：adhoc，不给 electron-builder 覆盖参数（走 package.json 的 ad-hoc 配置）", () => {
    for (const identity of [null, "-"]) {
      const plan = resolveSigningPlan({ identity, allowAdhoc: true });
      assert.deepEqual(plan, { mode: "adhoc", identity: null });
      assert.deepEqual(electronBuilderMacIdentityArgs(plan.identity), []);
    }
  });
});

describe("verifyArtifactSignature —— 出包后看产物到底是怎么签的", () => {
  const appBundle = "dist/mac-arm64/orbita.app";
  const execLine = "Executable=dist/mac-arm64/orbita.app/Contents/MacOS/orbita\n";
  /** 用非 Apple 签发的固定证书签出来的包（真机输出） */
  const stableProbe = {
    error: null,
    status: 0,
    stderr: `${execLine}designated => identifier "com.orbita.desktop" and certificate root = H"ff1688211b6af7b8196eef7fc03adf0448c17c12"\n`,
  };
  /** ad-hoc 包（Electron 自带二进制的真机输出） */
  const adhocProbe = { error: null, status: 0, stderr: `${execLine}# designated => cdhash H"2d736f70f78371a38977a25c4d5e1991d1dba133"\n` };

  it("要求签名 + 产物签名稳定：通过，带回签名要求", () => {
    const verdict = verifyArtifactSignature({ mode: "signed", appBundle, probe: stableProbe });
    assert.deepEqual(verdict, {
      ok: true,
      stability: "stable",
      requirement: 'identifier "com.orbita.desktop" and certificate root = H"ff1688211b6af7b8196eef7fc03adf0448c17c12"',
    });
  });

  it("要求签名 + 产物还是 cdhash：失败——electron-builder 没用上证书时照样会出包", () => {
    const verdict = verifyArtifactSignature({ mode: "signed", appBundle, probe: adhocProbe });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.stability, "adhoc");
    assert.match(verdict.message, /产物还是 ad-hoc 签名/);
    assert.match(verdict.message, /electron-builder/);
  });

  it("要求签名 + codesign 读不出签名（非 0 退出 / 起不来）：失败", () => {
    for (const probe of [
      { error: null, status: 1, stderr: `${appBundle}: code object is not signed at all` },
      { error: new Error("spawnSync codesign ENOENT"), status: null, stderr: "" },
    ]) {
      const verdict = verifyArtifactSignature({ mode: "signed", appBundle, probe });
      assert.equal(verdict.ok, false);
      assert.match(verdict.message, /产物的签名读不出来/);
    }
  });

  it("放行 ad-hoc：如实报告，不拦（读不出来也不拦）", () => {
    assert.deepEqual(verifyArtifactSignature({ mode: "adhoc", appBundle, probe: adhocProbe }), {
      ok: true,
      stability: "adhoc",
      requirement: 'cdhash H"2d736f70f78371a38977a25c4d5e1991d1dba133"',
    });
    const unreadable = verifyArtifactSignature({ mode: "adhoc", appBundle, probe: { error: null, status: 1, stderr: "" } });
    assert.equal(unreadable.ok, true);
    assert.equal(unreadable.stability, "adhoc");
    assert.equal(unreadable.requirement, null);
  });
});
