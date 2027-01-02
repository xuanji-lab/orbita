import { deepStrictEqual, ok as assertOk, strictEqual } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { en } from "../../messages-en.ts";
import { zh } from "../../messages-zh.ts";
import { encodeInviteCode } from "../../../../shared/invite-code.ts";
import { readInvitation } from "../../../../shared/invitation.ts";
import { inviteOtherLinesOf } from "./route-guide.ts";
import { childEnv } from "../../../../shared/test-env.test-util.ts";

const FP_A = "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s";
const FP_B = "SHA256:pq/7Yk1Zr2XvB0TqA8dnTn5JvUeO8H9n4Qk1pLs6rRw";
const CODE = encodeInviteCode({ secret: Uint8Array.from({ length: 16 }, (_v, i) => i * 7 + 3), expiresAt: Date.UTC(2026, 11, 26, 9) });
const OTHERS = [
  { kind: "direct" as const, ssh: "dev@labbox" },
  { kind: "tailscale" as const, ssh: "dev@labbox.example.ts.net" },
];

/** 这条分支开始之前的那一版：旧版 Orbita 的读法 */
const BASE = "5bf386bf";

function newInvitation(table: typeof zh | typeof en): string {
  return table.cloud.invite.message("labbox", "dev@relay.example.net:2223", [FP_A, FP_B], "relay", CODE, OTHERS);
}

describe("邀请里的几条线路（新版读法）", () => {
  it("zh / en：第一条是地址那一行，另几条按顺序读出来，种类照写的", () => {
    for (const table of [zh, en]) {
      const read = readInvitation(newInvitation(table));
      strictEqual(read.kind, "ok");
      if (read.kind !== "ok") return;
      strictEqual(read.ssh, "dev@relay.example.net:2223");
      strictEqual(read.route, "relay");
      deepStrictEqual(read.fingerprints, [FP_A, FP_B]);
      strictEqual(read.code, CODE);
      deepStrictEqual(read.lines, OTHERS);
      strictEqual(read.badLines, undefined);
    }
  });

  it("另几条排在指纹之后、邀请码之前", () => {
    const text = newInvitation(zh).split("\n");
    const fingerprint = text.findLastIndex((line) => line.startsWith("主机指纹："));
    const other = text.findIndex((line) => line.startsWith("另一条线路："));
    const code = text.findIndex((line) => line.startsWith("邀请码："));
    assertOk(fingerprint >= 0 && other > fingerprint && code > other, text.join("\n"));
  });

  it("没有别的线路：邀请一个字都不变，读出来也没有 lines", () => {
    strictEqual(zh.cloud.invite.message("labbox", "dev@labbox", [FP_A], "direct", CODE, []), zh.cloud.invite.message("labbox", "dev@labbox", [FP_A], "direct", CODE));
    const read = readInvitation(zh.cloud.invite.message("labbox", "dev@labbox", [FP_A], "direct", CODE));
    strictEqual(read.kind === "ok" && "lines" in read, false);
  });

  it("与第一条同一个地址（写法不同）、重复的：不再算一条", () => {
    const text = [
      "名称：labbox",
      "地址：dev@labbox",
      `主机指纹：${FP_A}`,
      "另一条线路：直接连 dev@labbox:22",
      "另一条线路：Tailscale dev@labbox.example.ts.net",
      "另一条线路：Tailscale dev@labbox.example.ts.net",
    ].join("\n");
    const read = readInvitation(text);
    deepStrictEqual(read.kind === "ok" ? read.lines : null, [{ kind: "tailscale", ssh: "dev@labbox.example.ts.net" }]);
  });

  it("聊天软件把地址折到下一行：接上；读不出种类或地址的：badLines，别的照读", () => {
    const folded = ["名称：labbox", "地址：dev@labbox", `主机指纹：${FP_A}`, "另一条线路：Tailscale", "dev@labbox.example.ts.net"].join("\n");
    const read = readInvitation(folded);
    deepStrictEqual(read.kind === "ok" ? read.lines : null, [{ kind: "tailscale", ssh: "dev@labbox.example.ts.net" }]);
    const bad = readInvitation(["名称：labbox", "地址：dev@labbox", `主机指纹：${FP_A}`, "另一条线路：飞鸽 dev@x", "Other route: Direct not an address!"].join("\n"));
    strictEqual(bad.kind, "ok");
    strictEqual(bad.kind === "ok" ? bad.badLines : null, true);
    strictEqual(bad.kind === "ok" ? bad.ssh : null, "dev@labbox");
  });

  it("邀请方：探测里的线路去掉第一条，就是邀请里另写的几条；助手只认一条（没有 lines）就没有", () => {
    const lines = [
      { kind: "relay" as const, address: "dev@relay.example.net:2223", relay: { host: "relay.example.net", port: 2223, account: "tunnel" } },
      { kind: "direct" as const, address: "dev@labbox" },
    ];
    deepStrictEqual(inviteOtherLinesOf(lines, "dev@relay.example.net:2223"), [{ kind: "direct", ssh: "dev@labbox" }]);
    deepStrictEqual(inviteOtherLinesOf(undefined, "dev@labbox"), []);
  });
});

/**
 * 加多条线路之前的 Orbita 读邀请时认的几样东西，原样抄下（行首标签、指纹续行、邀请码标签）。
 * 新加的行一样都不能碰上：碰上了，旧版就会把它读成第二个地址、指纹或邀请码
 */
const OLD_LABEL = /^(名称|名字|name|ssh\s*地址|地址|ssh\s*address|address|ssh|主机指纹|指纹|host\s*key\s*fingerprint|host\s*fingerprint|fingerprint|线路|route)\s*:(?!\/\/)\s*(.*)$/i;
const OLD_FINGERPRINT_LINE = /^sha256[:：]/i;
const OLD_CODE_LABEL = /^(?:邀请码|invite\s*code)\s*:\s*(.*)$/i;
const OLD_LEGACY_ADDRESS = /ssh\s*(?:地址|address)\s*:/i;
const INVISIBLE = /[\u200b-\u200d\u2060\ufeff\u00ad]/g;

describe("旧版 Orbita 读新版的邀请（不靠 git 历史：对着旧版认的标签）", () => {
  it("zh / en：多出来的每一行，旧版都不认作标签、指纹、邀请码；都在最后一个指纹之后、邀请码之前", () => {
    for (const table of [zh, en]) {
      const plain = table.cloud.invite.message("labbox", "dev@relay.example.net:2223", [FP_A, FP_B], "relay", CODE).split("\n");
      const text = newInvitation(table).split("\n");
      const added = text.filter((line) => !plain.includes(line));
      strictEqual(added.length, OTHERS.length);
      for (const line of added) {
        const cleaned = line.replace(INVISIBLE, "").trim().normalize("NFKC");
        strictEqual(OLD_LABEL.test(cleaned), false, line);
        strictEqual(OLD_FINGERPRINT_LINE.test(cleaned), false, line);
        strictEqual(OLD_CODE_LABEL.test(cleaned), false, line);
        strictEqual(OLD_LEGACY_ADDRESS.test(cleaned), false, line);
      }
      const lastFingerprint = text.findLastIndex((line) => /^(主机指纹|host fingerprint)$/i.test(OLD_LABEL.exec(line.normalize("NFKC"))?.[1] ?? ""));
      const code = text.findIndex((line) => OLD_CODE_LABEL.test(line.normalize("NFKC")));
      for (const line of added) {
        const at = text.indexOf(line);
        assertOk(at > lastFingerprint && at < code, text.join("\n"));
      }
    }
  });

  it("去掉多出来的几行，读出的第一条（地址、名字、指纹、线路、邀请码）与带着时一样", () => {
    for (const table of [zh, en]) {
      const withLines = readInvitation(newInvitation(table));
      const without = readInvitation(table.cloud.invite.message("labbox", "dev@relay.example.net:2223", [FP_A, FP_B], "relay", CODE));
      strictEqual(withLines.kind, "ok");
      if (withLines.kind !== "ok") return;
      const { lines: _lines, ...first } = withLines;
      deepStrictEqual(first, without);
    }
  });
});

describe("旧版 Orbita 读新版的邀请：跑分支起点那一版的读法（仓库里没有那个提交时跳过）", () => {
  let dir = "";
  let script = "";
  let missing: string | null = null;

  before(() => {
    const has = spawnSync("git", ["cat-file", "-e", `${BASE}^{commit}`], { timeout: 10_000, env: childEnv() });
    if (has.status !== 0) {
      missing = `commit ${BASE} is not in this clone`;
      return;
    }
    dir = mkdtempSync(join(tmpdir(), "orbita-old-invitation-"));
    const archive = execFileSync("git", ["archive", BASE, "src/shared", "src/renderer/src/features/remote/invitation.ts"], { env: childEnv(), timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    execFileSync("tar", ["-x", "-C", dir], { input: archive, timeout: 30_000 });
    script = join(dir, "read.mjs");
    writeFileSync(
      script,
      [
        'import { readFileSync } from "node:fs";',
        'import { readInvitation } from "./src/renderer/src/features/remote/invitation.ts";',
        'process.stdout.write(JSON.stringify(readInvitation(readFileSync(0, "utf8"))));',
      ].join("\n"),
    );
  });

  after(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  const oldRead = (text: string): Record<string, unknown> =>
    JSON.parse(execFileSync(process.execPath, ["--no-warnings", script], { input: text, cwd: dir, timeout: 30_000, encoding: "utf8" })) as Record<string, unknown>;

  it("zh / en：旧版读出一份邀请，照第一条地址加入（不是 two-addresses），名字、指纹、线路、邀请码都在", (t) => {
    if (missing !== null) {
      t.skip(missing);
      return;
    }
    for (const table of [zh, en]) {
      const read = oldRead(newInvitation(table));
      strictEqual(read["kind"], "ok", JSON.stringify(read));
      strictEqual(read["ssh"], "dev@relay.example.net:2223");
      strictEqual(read["name"], "labbox");
      deepStrictEqual(read["fingerprints"], [FP_A, FP_B]);
      strictEqual(read["route"], "relay");
      strictEqual(read["code"], CODE);
      strictEqual(read["unreadableFingerprints"], false);
      strictEqual(read["badCode"], undefined);
    }
  });

  it("对照：另几条若写成旧版认得的「地址：」，旧版就说 two-addresses——新写法正是为了避开它", (t) => {
    if (missing !== null) {
      t.skip(missing);
      return;
    }
    const text = newInvitation(zh).replace("另一条线路：直接连 dev@labbox", "地址：dev@labbox");
    strictEqual(oldRead(text)["kind"], "two-addresses");
  });
});
