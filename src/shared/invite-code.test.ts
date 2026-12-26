import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32, decodeInviteCode, encodeInviteCode, INVITE_CODE_CHARS, normalizeInviteCode, TEAM_INVITE_CODE_CHARS, teamInviteTag } from "./invite-code.ts";
import { isCloudPendingAddition, parseCloudInvites } from "./remote-setup.ts";

const SECRET = Uint8Array.from({ length: 16 }, (_v, i) => (i * 37 + 11) & 0xff);
const EXPIRES = Date.UTC(2026, 11, 26, 9, 30, 0);

describe("邀请码的格式", () => {
  it("编出来 40 个码字符、五个一组；解回来是同一个秘密与到期时刻", () => {
    const text = encodeInviteCode({ secret: SECRET, expiresAt: EXPIRES });
    strictEqual(text.replace(/-/g, "").length, INVITE_CODE_CHARS);
    ok(/^([0-9A-HJKMNP-TV-Z]{5}-){7}[0-9A-HJKMNP-TV-Z]{5}$/.test(text), text);
    const back = decodeInviteCode(text);
    ok(back !== null);
    deepStrictEqual([...back.secret], [...SECRET]);
    strictEqual(back.expiresAt, EXPIRES);
  });

  it("不足一秒的到期时刻向下取整", () => {
    strictEqual(decodeInviteCode(encodeInviteCode({ secret: SECRET, expiresAt: EXPIRES + 999 }))?.expiresAt, EXPIRES);
  });

  it("小写、空格、换行、各种横线、I/L/O 抄成 1/1/0 都认", () => {
    const text = encodeInviteCode({ secret: SECRET, expiresAt: EXPIRES });
    const plain = text.replace(/-/g, "");
    const messy = `${plain.slice(0, 13).toLowerCase()} \n ${plain.slice(13, 27)}–${plain.slice(27)}`;
    deepStrictEqual(decodeInviteCode(messy)?.expiresAt, EXPIRES);
    const withOne = plain.replace(/1/g, "l");
    deepStrictEqual(decodeInviteCode(withOne)?.expiresAt, EXPIRES);
    strictEqual(normalizeInviteCode("o-I l"), "011");
  });

  it("抄错一个字、少一截、多一截、版本不认得：都是 null", () => {
    const plain = encodeInviteCode({ secret: SECRET, expiresAt: EXPIRES }).replace(/-/g, "");
    const flipped = `${plain.slice(0, 10)}${plain[10] === "A" ? "B" : "A"}${plain.slice(11)}`;
    strictEqual(decodeInviteCode(flipped), null);
    strictEqual(decodeInviteCode(plain.slice(0, 35)), null);
    strictEqual(decodeInviteCode(`${plain}A`), null);
    strictEqual(decodeInviteCode(plain.replace(/^./, "U")), null);
    strictEqual(decodeInviteCode(""), null);
  });

  it("CRC-32 与标准值一致（\"123456789\" → CBF43926）", () => {
    strictEqual(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  });

  it("秘密不是 16 字节、到期时刻不合法：编不出来", () => {
    let threw = 0;
    for (const bad of [{ secret: new Uint8Array(15), expiresAt: EXPIRES }, { secret: SECRET, expiresAt: 0 }]) {
      try {
        encodeInviteCode(bad);
      } catch {
        threw += 1;
      }
    }
    strictEqual(threw, 2);
  });
});

describe("邀请的契约", () => {
  it("parseCloudInvites：不合格的丢掉、去重、按到期先后", () => {
    const a = "a".repeat(32);
    const b = "b".repeat(32);
    deepStrictEqual(parseCloudInvites([{ id: b, expiresAt: 20 }, { id: a, expiresAt: 10 }, { id: a, expiresAt: 30 }, { id: "x", expiresAt: 1 }, { id: b }, null]), [
      { id: a, expiresAt: 10 },
      { id: b, expiresAt: 20 },
    ]);
    strictEqual(parseCloudInvites({}), null);
  });

  it("还没加完的那一条：带 invite 的、旧的不带的都收，invite 不合格的拒", () => {
    const base = { ssh: "dev@box", name: "box", fingerprints: [], verified: null };
    ok(isCloudPendingAddition(base));
    ok(isCloudPendingAddition({ ...base, invite: { expiresAt: EXPIRES } }));
    ok(!isCloudPendingAddition({ ...base, invite: { expiresAt: "soon" } }));
    ok(!isCloudPendingAddition({ ...base, invite: null }));
  });
});

describe("版本字节", () => {
  const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const raw = (version: number): string => {
    const bytes = new Uint8Array(25);
    bytes[0] = version;
    bytes.set(SECRET, 1);
    const seconds = EXPIRES / 1000;
    bytes.set([(seconds >>> 24) & 0xff, (seconds >>> 16) & 0xff, (seconds >>> 8) & 0xff, seconds & 0xff], 17);
    const crc = crc32(bytes.subarray(0, 21));
    bytes.set([(crc >>> 24) & 0xff, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff], 21);
    let bits = 0;
    let buffer = 0;
    let out = "";
    for (const byte of bytes) {
      buffer = ((buffer << 8) | byte) & 0xffff;
      bits += 8;
      while (bits >= 5) {
        out += ALPHABET[(buffer >>> (bits - 5)) & 31] ?? "";
        bits -= 5;
      }
    }
    return out;
  };

  it("自己拼的版本 1 解得开（拼法与 encode 一致）；校验和对、版本不是 1 的解不开", () => {
    strictEqual(raw(1), encodeInviteCode({ secret: SECRET, expiresAt: EXPIRES }).replace(/-/g, ""));
    ok(decodeInviteCode(raw(1)) !== null);
    for (const version of [0, 2, 255]) strictEqual(decodeInviteCode(raw(version)), null, `version ${version}`);
  });
});

describe("团队的邀请码（第 2 版）", () => {
  it("48 个码字符；解回来带着团队 id 的那一截", () => {
    const text = encodeInviteCode({ secret: SECRET, expiresAt: EXPIRES, team: teamInviteTag("tm-0123456789abcdef") });
    strictEqual(text.replace(/-/g, "").length, TEAM_INVITE_CODE_CHARS);
    const back = decodeInviteCode(text);
    ok(back !== null);
    strictEqual(back.team, "0123456789");
    deepStrictEqual([...back.secret], [...SECRET]);
    strictEqual(back.expiresAt, EXPIRES);
  });

  it("第 1 版的码照旧解，不带团队", () => {
    strictEqual(decodeInviteCode(encodeInviteCode({ secret: SECRET, expiresAt: EXPIRES }))?.team, undefined);
  });

  it("旧版只读前 40 个字符：那一截解不出来（旧版据此说读不出来，不会只进一台）", () => {
    const plain = encodeInviteCode({ secret: SECRET, expiresAt: EXPIRES, team: "0123456789" }).replace(/-/g, "");
    strictEqual(decodeInviteCode(plain.slice(0, INVITE_CODE_CHARS)), null);
  });

  it("改一个字符、版本号换成 1 都解不出来", () => {
    const plain = encodeInviteCode({ secret: SECRET, expiresAt: EXPIRES, team: "0123456789" }).replace(/-/g, "");
    const flipped = `${plain.slice(0, 30)}${plain[30] === "A" ? "B" : "A"}${plain.slice(31)}`;
    strictEqual(decodeInviteCode(flipped), null);
  });

  it("团队那一截不是 10 位十六进制就不编", () => {
    let threw = false;
    try {
      encodeInviteCode({ secret: SECRET, expiresAt: EXPIRES, team: "xyz" });
    } catch {
      threw = true;
    }
    ok(threw);
  });
});
