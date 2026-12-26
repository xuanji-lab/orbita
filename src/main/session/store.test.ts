import { test, describe, beforeEach, afterEach } from "node:test";
import { CLOSING_SCAN_HEAD } from "../../shared/legacy-closing-scan.ts";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import { branchRoles, parseLogLine, SessionStore } from "./store.ts";
import { ChannelStore } from "../channel/store.ts";
import { UNASSIGNED_PROVIDER_ID, SESSION_INITIAL_RECORDS, SESSION_PAGE_RECORDS, isChannelMarkRecord, isCompactedRecord, sortSessions, type ChannelMarkRecord, type SessionMeta, type SessionRecord } from "../../shared/session.ts";
import { isFileTurnRecord, isRevertRecord, isUndoRecord } from "../../shared/revert.ts";
import type { ChannelMessage } from "../../shared/channel.ts";

const ID = "a7f3c1d2-4b8e-4f21-9c3a-0d1e2f3a4b5c";
const OTHER = "b1c2d3e4-5f60-4a71-8b92-0c1d2e3f4a5b";

const meta = (patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id: ID,
  title: "",
  titleSource: "derived",
  stats: null,
  cwd: "/repo/orbita-lab",
  providerId: "zai",
  modelId: "glm-5.3",
  thinkingLevel: "medium",
  createdAt: 1000,
  updatedAt: 1000,
  ...patch,
  workspaceId: patch.workspaceId ?? null,
  piSessionFile: patch.piSessionFile ?? null,
  pinned: patch.pinned ?? false,
  archived: patch.archived ?? false,
  recentQueries: patch.recentQueries ?? [],
});

const userItem = (text: string, timestamp = 2000): TranscriptItem => ({
  id: "u1",
  role: "user",
  content: [{ type: "text", text }],
  timestamp,
});

const assistantItem = (text: string, timestamp = 3000): TranscriptItem => ({
  id: "a1",
  role: "assistant",
  content: [{ type: "text", text }],
  model: { provider: "zai", id: "glm-5.3" },
  timestamp,
  status: "complete",
  stopReason: "stop",
});

let dir = "";
let store: SessionStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orbita-session-"));
  store = new SessionStore(join(dir, "sessions"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("SessionStore", () => {
  test("目录还不存在时列表是空的，不抛", async () => {
    assert.deepEqual(await store.list(), []);
  });

  // 读不了 ≠ 没有：吞成空列表会让用户以为会话全没了（D-3 真实教训）
  test("目录读不了就抛错，不吞成空列表", async () => {
    // 用同名文件顶替目录——readdir 打在文件上必炸，且不是 ENOENT
    await writeFile(join(dir, "sessions"), "not a dir", "utf8");
    const blocked = new SessionStore(join(dir, "sessions"));
    await assert.rejects(() => blocked.list());
  });

  /**
   * D-3 的靶心：会话好端端躺在盘上，只因为目录权限坏了，
   * 侧栏以前会说「还没有任务」——用户据此去翻备份、去重装，而重装可能真把它们删了。
   *
   * 跳过用**注册期**写法（canChmodBlock ? test : test.skip），不用 options 的
   * `{ skip }`——bun 的 node:test 兼容层无视 options.skip、也无视 t.skip()，
   * 三种写法探针（2026-09-16）只有 test.skip() 真正亮 (skip)。root 无视权限位、
   * Windows 没有 chmod——那两个环境造不出 EACCES，用例跑了必假红。
   */
  const canChmodBlock = process.platform !== "win32" && process.getuid?.() !== 0;
  const chmodTest = canChmodBlock ? test : test.skip;
  chmodTest("目录读不出来时抛错，不谎报「一条都没有」", async () => {
    await store.ensureSession(meta());
    const sessions = join(dir, "sessions");
    await chmod(sessions, 0o000);
    try {
      // 已建好的索引不再读目录；模拟重启，让新 Store 的启动扫描真正撞上 EACCES
      const reopened = new SessionStore(sessions);
      await assert.rejects(reopened.list(), /EACCES/);
    } finally {
      await chmod(sessions, 0o700); // 不恢复的话 afterEach 的 rm 也删不掉
    }
  });

  test("建了就能列出来、能读回来", async () => {
    await store.ensureSession(meta());
    assert.deepEqual((await store.list()).map((m) => m.id), [ID]);
    assert.deepEqual((await store.load(ID))?.meta.id, ID);
    assert.deepEqual((await store.load(ID))?.transcript, []);
  });

  // 回滚兼容：旧版把缺的 mode 读成只读计划档，新版写的 meta 必须带 mode:"skip"。
  describe("meta 的 mode 回滚兼容字段", () => {
    const rawMeta = async (id: string): Promise<Record<string, unknown>> =>
      JSON.parse(await readFile(join(dir, "sessions", `${id}.meta.json`), "utf8")) as Record<string, unknown>;

    test("新建会话的 meta 带 mode:skip", async () => {
      await store.ensureSession(meta());
      assert.equal((await rawMeta(ID))["mode"], "skip");
    });

    test("旧会话 meta 是 plan，新版动过一次后改写成 skip；读回时不暴露 mode", async () => {
      await mkdir(join(dir, "sessions"), { recursive: true });
      await writeFile(join(dir, "sessions", `${ID}.meta.json`), JSON.stringify({ ...meta(), mode: "plan" }), "utf8");
      await store.setPiSessionFile(ID, null);
      assert.equal((await rawMeta(ID))["mode"], "skip");
      assert.equal((await store.readMeta(ID))?.mode, undefined);
    });

    test("没被碰过的旧会话 meta 原样不动", async () => {
      await mkdir(join(dir, "sessions"), { recursive: true });
      const path = join(dir, "sessions", `${ID}.meta.json`);
      const text = JSON.stringify({ ...meta(), mode: "manual" });
      await writeFile(path, text, "utf8");
      await store.list();
      assert.equal(await readFile(path, "utf8"), text);
    });
  });

  // 启动索引按 16 条一批并发读 meta：批边界前后顺序、坏 meta 跳过都必须与逐条读一致
  test("list() 启动索引分批并发：>16 条仍按 sortSessions 排，坏 meta 照旧跳过", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const id = `c0ffee00-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
      ids.push(id);
      await store.ensureSession(
        meta({
          id,
          title: `任务 ${i}`,
          updatedAt: 1000 + ((i * 17) % 40),
          pinned: i === 7,
        }),
      );
    }
    // 坏 meta：解析失败的那条不进列表，也不挡住其它条
    await writeFile(join(dir, "sessions", `c0ffee00-0000-4000-8000-${"f".repeat(12)}.meta.json`), "{ 坏掉", "utf8");

    const serial = sortSessions(
      (await Promise.all(ids.map((id) => store.readMeta(id)))).filter(
        (entry): entry is SessionMeta => entry !== null,
      ),
    );
    const listed = await store.list();
    assert.deepEqual(listed, serial);
    assert.equal(listed.length, ids.length);
    assert.equal(listed[0]?.pinned, true);
  });

  test("记一条就追加一行，并把 updatedAt 推到那条的时间", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("重做外壳"));
    await store.record(ID, assistantItem("好的"));
    const detail = await store.load(ID);
    assert.equal(detail?.transcript.length, 2);
    assert.equal(detail?.meta.updatedAt, 3000);
  });

  test("标题取第一条用户消息，之后不再改——否则会话会在侧栏里改名", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("第一句"));
    await store.record(ID, userItem("第二句", 4000));
    assert.equal((await store.load(ID))?.meta.title, "第一句");
  });

  // 2026-11-05 插件页「和智能体一起做一个」的首条消息必带 /skill:：回显按空行把消息拆成多块，
  // 指令块自己含空行，被拆在前三块里——只看首块，标题与最近提问就是一行裸的 <mentioned_tools>
  test("首条消息以 /skill: 开头（回显把指令块拆成多块）：标题与最近提问取用户自己的话，不是 <mentioned_tools>", async () => {
    await store.ensureSession(meta());
    const prompt = "/skill:plugin-creator 我想和你一起做一个插件：每天取 arXiv";
    await store.record(ID, {
      id: "u1",
      role: "user",
      content: [
        { type: "text", text: "<mentioned_tools>\nThe user explicitly invoked the items below in their message." },
        { type: "text", text: 'Skills:\n- "plugin-creator" — read "/x/SKILL.md" with the read tool BEFORE any other output.\n</mentioned_tools>' },
        { type: "text", text: prompt },
      ],
      timestamp: 2000,
    });
    const detail = await store.load(ID);
    assert.equal(detail?.meta.title, prompt);
    assert.deepEqual(detail?.meta.recentQueries, [prompt]);
  });

  test("指令块没写完整（缺闭标签）：宁可不剥，行为与以前一致", async () => {
    await store.ensureSession(meta());
    await store.record(ID, {
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "<mentioned_tools>\n手打的残缺标签" }, { type: "text", text: "后面的话" }],
      timestamp: 2000,
    });
    assert.equal((await store.load(ID))?.meta.title, "<mentioned_tools>");
  });

  test("assistant 消息不当标题用", async () => {
    await store.ensureSession(meta());
    await store.record(ID, assistantItem("我先说话"));
    assert.equal((await store.load(ID))?.meta.title, "");
  });

  // 首页会话卡（D-1）的三槽吃它：每条用户消息都记，新的在前，封顶 3 条
  test("用户消息记进 recentQueries，assistant 不记", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("第一问"));
    await store.record(ID, assistantItem("答"));
    await store.record(ID, userItem("第二问", 4000));
    await store.record(ID, userItem("第三问", 5000));
    await store.record(ID, userItem("第四问", 6000));
    assert.deepEqual((await store.load(ID))?.meta.recentQueries, ["第四问", "第三问", "第二问"]);
  });

  test("收尾扫描的机器提问不进 recentQueries", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("真问题"));
    await store.record(ID, userItem(`${CLOSING_SCAN_HEAD}\n回看这几轮……`, 4000));
    assert.deepEqual((await store.load(ID))?.meta.recentQueries, ["真问题"]);
  });

  test("列表按 updatedAt 倒序——新的在前", async () => {
    await store.ensureSession(meta({ id: ID, updatedAt: 1000 }));
    await store.ensureSession(meta({ id: OTHER, updatedAt: 5000 }));
    assert.deepEqual((await store.list()).map((m) => m.id), [OTHER, ID]);
  });

  test("meta 坏了就跳过这条，不让一条坏记录挡住整张列表", async () => {
    await store.ensureSession(meta({ id: ID }));
    await writeFile(join(dir, "sessions", `${OTHER}.meta.json`), "{ 这不是 JSON", "utf8");
    assert.deepEqual((await store.list()).map((m) => m.id), [ID]);
  });

  // 只追加的文件断电时最后一行可能只写了一半
  test("日志里的半截行跳过，前面读到的照常返回", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("完整的一行"));
    await writeFile(join(dir, "sessions", `${ID}.jsonl`), '{"id":"u1","role":"user"', { flag: "a" });
    const detail = await store.load(ID);
    assert.equal(detail?.transcript.length, 1);
  });

  // ── readLogEntries 行切分：新旧实现对照（perf/session-log-lines）──
  // 旧实现是 readFile(utf8) → split("\n") → 逐行 parseLogLine；新实现按换行字节切 Buffer、
  // 每行再解码。下面内联旧实现的最小副本当对照基准——逐行判定 parseLogLine 两边共用同一份，
  // 副本复制的只是「怎么拿到行」——同一批输入，新旧结果必须逐条相等。
  describe("readLogEntries 行切分对照", () => {
    /** readLogEntries 改动前的最小副本：整份读成字符串再 split("\n")。只当对照基准，别处别用。 */
    async function readLogEntriesLegacy(path: string): Promise<SessionRecord[]> {
      let raw: string;
      try {
        raw = await readFile(path, "utf8");
      } catch {
        return [];
      }
      const records: SessionRecord[] = [];
      for (const line of raw.split("\n")) {
        const record = parseLogLine(line);
        if (record !== undefined) records.push(record);
      }
      return records;
    }

    const logLine = (id: string, text: string): string =>
      JSON.stringify({ id, role: "user", content: [{ type: "text", text }] });

    const CASES: ReadonlyArray<{ name: string; text: string; expected: number }> = [
      {
        name: "没有结尾换行",
        text: [logLine("u1", "第一行"), logLine("u2", "第二行")].join("\n"),
        expected: 2,
      },
      {
        name: "CRLF 换行",
        text: [logLine("u1", "甲"), logLine("u2", "乙")].join("\r\n") + "\r\n",
        expected: 2,
      },
      {
        name: "连续空行与末尾空行",
        text: [logLine("u1", "一"), "", "", logLine("u2", "二"), ""].join("\n") + "\n\n\n",
        expected: 2,
      },
      {
        name: "夹着非法 JSON 的行（裸字符串是合法 JSON，照样收下）",
        text: [logLine("u1", "前"), "{ 这不是 JSON", logLine("u2", "后"), '"裸字符串"'].join("\n") + "\n",
        expected: 3,
      },
      {
        name: "行内多字节中文和 emoji",
        text: logLine("u1", "中文🎉混排 émigré 東京") + "\n",
        expected: 1,
      },
      { name: "空文件", text: "", expected: 0 },
      {
        name: "只有一行且超长（约 4.5 MB，无结尾换行）",
        text: logLine("u1", "汉".repeat(1_500_000)),
        expected: 1,
      },
      {
        name: "最后一行没换行且是坏行",
        text: [logLine("u1", "完整"), '{"id":"u2","role":"user"'].join("\n"),
        expected: 1,
      },
      {
        name: "BOM 开头（带 BOM 的第一行 JSON.parse 失败，跳过）",
        text: "\uFEFF" + logLine("u1", "甲") + "\n" + logLine("u2", "乙") + "\n",
        expected: 1,
      },
      {
        name: "特殊记录：字段齐的收下，长着它的脸但字段不齐的跳过",
        text:
          [
            '{"role":"compacted","id":"c1"}',
            '{"role":"compacted","id":"c2","summary":"摘要","tokensBefore":100,"timestamp":1}',
            '{"role":"revert","id":"r1"}',
            '{"role":"revert","id":"r2","targetMessageId":"u1","restored":[],"timestamp":1}',
            '{"role":"undo","id":"d1","turnId":"t1"}',
            '{"role":"file-turn","id":"f1"}',
            '{"role":"channel-mark","id":"m1"}',
            logLine("u1", "普通消息"),
          ].join("\n") + "\n",
        expected: 3,
      },
      {
        name: "只含空白的行",
        text: [logLine("u1", "甲"), "   ", "\t", logLine("u2", "乙")].join("\n") + "\n",
        expected: 2,
      },
    ];

    for (const { name, text, expected } of CASES) {
      test(name, async () => {
        const path = join(dir, "sessions", `${ID}.jsonl`);
        await mkdir(join(dir, "sessions"), { recursive: true });
        await writeFile(path, text, "utf8");
        const legacy = await readLogEntriesLegacy(path);
        const current = await store.readRawLog(ID);
        assert.deepEqual(current, legacy);
        assert.equal(current.length, expected);
      });
    }

    test("日志文件不存在：新旧都回空", async () => {
      assert.deepEqual(await store.readRawLog(ID), []);
      assert.deepEqual(await readLogEntriesLegacy(join(dir, "sessions", `${ID}.jsonl`)), []);
    });
  });

  test("meta 不在就不往日志里加，避免长出孤儿日志", async () => {
    await store.record(ID, userItem("没有会话"));
    assert.deepEqual(await readdir(join(dir, "sessions")).catch(() => []), []);
  });

  test("删掉两个文件都清干净", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("x"));
    await store.remove(ID);
    assert.deepEqual(await readdir(join(dir, "sessions")), []);
    assert.equal(await store.load(ID), null);
  });

  /**
   * `remove()` 先删 transcript 后删 meta，为的是崩在两次 rm 之间时残留是**看得见**的那一种。
   * 顺序本身没法从外面观测，所以这里验的是它想避免的后果：
   * 一个没有 meta 的 .jsonl 既列不出来、也没有任何入口能删掉它。
   */
  test("没有 meta 的 .jsonl 是隐形的——列不出来，所以也删不掉", async () => {
    await mkdir(join(dir, "sessions"), { recursive: true });
    await writeFile(join(dir, "sessions", `${ID}.jsonl`), '{"id":"u1"}\n', "utf8");
    assert.deepEqual(await store.list(), []);
    assert.equal(await store.load(ID), null);
  });

  test("setThinkingLevel 落盘——重开与下一轮开机的装配都读它", async () => {
    await store.ensureSession(meta());
    await store.setThinkingLevel(ID, "high");
    assert.equal((await store.load(ID))?.meta.thinkingLevel, "high");
  });

  test("setModel 落 meta——重开播种、分支继承读的就是它（C-4）", async () => {
    await store.ensureSession(meta());
    await store.setModel(ID, "other", "m2");
    const loaded = (await store.load(ID))?.meta;
    assert.equal(loaded?.providerId, "other");
    assert.equal(loaded?.modelId, "m2");
  });

  // 星标是价值标记，与置顶（排序）正交：翻转只动自己这一个字段，
  // 别把用户的置顶或归档悄悄带走
  test("setStarred 翻转星标，pinned / archived 不被波及", async () => {
    await store.ensureSession(meta({ pinned: true }));
    await store.setStarred(ID, true);
    let after = (await store.list()).find((m) => m.id === ID);
    assert.equal(after?.starred, true);
    assert.equal(after?.pinned, true);
    assert.equal(after?.archived, false);
    await store.setStarred(ID, false);
    after = (await store.list()).find((m) => m.id === ID);
    assert.equal(after?.starred, false);
    assert.equal(after?.pinned, true);
  });

  // 与 update 的既有语义一致：meta 不在就悄悄不做，不为它抛错或重建文件
  test("setAutoCompact 落 meta、重开还在；ensureSession 建会话时带着 autoCompact: false 原样落盘", async () => {
    await store.ensureSession(meta({ autoCompact: false }));
    assert.equal((await new SessionStore(join(dir, "sessions")).readMeta(ID))?.autoCompact, false);
    await store.setAutoCompact(ID, true);
    const after = await new SessionStore(join(dir, "sessions")).readMeta(ID);
    assert.equal(after?.autoCompact, true);
    assert.equal(after?.pinned, false);
  });

  test("setKeepLocal：true 落键、重开还在；false 把键删掉（缺席才是默认，盘上不留 keepLocal: false）", async () => {
    await store.ensureSession(meta({ keepLocal: true }));
    assert.equal((await new SessionStore(join(dir, "sessions")).readMeta(ID))?.keepLocal, true);
    await store.setKeepLocal(ID, false);
    const raw = JSON.parse(await readFile(join(dir, "sessions", `${ID}.meta.json`), "utf8")) as Record<string, unknown>;
    assert.equal("keepLocal" in raw, false);
    await store.setKeepLocal(ID, true);
    assert.equal((await new SessionStore(join(dir, "sessions")).readMeta(ID))?.keepLocal, true);
  });

  test("addOpenedRefs：并进已有的、去重，写的会话自己不记进自己的清单", async () => {
    await store.ensureSession(meta({ openedRefs: [OTHER] }));
    await store.addOpenedRefs(ID, [ID, OTHER]);
    assert.deepEqual((await new SessionStore(join(dir, "sessions")).readMeta(ID))?.openedRefs, [OTHER]);
  });

  test("setChatShare：收回的聊天记 keepLocal（引用时默认只给名字）；再共享出去就清掉", async () => {
    await store.ensureSession(meta({ kind: "chat" }));
    await store.setChatShare(ID, { workspaceId: "ws-1", linkId: "link-1" });
    assert.equal((await store.readMeta(ID))?.keepLocal, undefined);
    await store.setChatShare(ID, null);
    const taken = await new SessionStore(join(dir, "sessions")).readMeta(ID);
    assert.equal(taken?.sharedTo, undefined);
    assert.equal(taken?.keepLocal, true);
    await store.setChatShare(ID, { workspaceId: "ws-1", linkId: "link-1" });
    assert.equal((await store.readMeta(ID))?.keepLocal, undefined);
  });

  test("setStarred 对不存在的会话悄悄不做", async () => {
    await store.setStarred(ID, true);
    assert.deepEqual(await store.list(), []);
  });

  /**
   * 电脑使用授权（2026-11-27）：与其它 setter 的「悄悄不做」不同，它要**回一句到底写没写**。
   * 闸门把它当 fail-closed 的依据：会话在授权提问挂起期间被删时，写不了就必须拒，
   * 不能拿“没抛错”当“写成功”（独立验收抓到的 fail-open）。
   */
  test("setComputerUseConsent：落盘且读回得到；会话不存在时回 false（不静默当成功）", async () => {
    await store.ensureSession(meta());
    assert.equal(await store.setComputerUseConsent(ID, "allowed"), true);
    const after = await new SessionStore(join(dir, "sessions")).readMeta(ID);
    assert.equal(after?.computerUseConsent, "allowed");
    assert.equal(await store.setComputerUseConsent("missing-session", "allowed"), false);
    // 撤销写回 unset：盘上不再带这个字段（缺席 = unset）
    assert.equal(await store.setComputerUseConsent(ID, "unset"), true);
    assert.equal("computerUseConsent" in ((await store.readMeta(ID)) ?? {}), false);
  });

  /**
   * P3-2：结局原因与授权值**同一次原子写**。这里走真落盘 + 新开一个 SessionStore 读回
   * （等于重启），确保刷新后记录行还能分出「没人回答」。
   */
  test("setComputerUseConsent 连结局原因一起落盘；重新打开读到 timeout；撤销把它清掉", async () => {
    await store.ensureSession(meta());
    assert.equal(await store.setComputerUseConsent(ID, "denied", "timeout"), true);
    const reopened = await new SessionStore(join(dir, "sessions")).readMeta(ID);
    assert.equal(reopened?.computerUseConsent, "denied");
    assert.equal(reopened?.computerUseConsentSource, "timeout");

    // answered 换成 timeout：同一字段跟着改写
    assert.equal(await store.setComputerUseConsent(ID, "denied", "answered"), true);
    assert.equal((await store.readMeta(ID))?.computerUseConsentSource, "answered");

    // 撤销：两个键一起消失（unset 没有结局原因）
    assert.equal(await store.setComputerUseConsent(ID, "unset"), true);
    const cleared = await store.readMeta(ID);
    assert.equal("computerUseConsent" in (cleared ?? {}), false);
    assert.equal("computerUseConsentSource" in (cleared ?? {}), false);
  });

  // 未读标记（2026-10-10 落盘）：标 / 清只动这一个字段；重启后读回还是它
  test("setUnread 标未读与清未读，别的字段不被波及", async () => {
    await store.ensureSession(meta({ pinned: true }));
    await store.setUnread(ID, { at: 1234, failed: true });
    let after = (await store.list()).find((m) => m.id === ID);
    assert.deepEqual(after?.unread, { at: 1234, failed: true });
    assert.equal(after?.pinned, true);
    await store.setUnread(ID, null);
    after = (await store.list()).find((m) => m.id === ID);
    assert.equal(after?.unread, null);
  });

  // 「完成」与遗留事项已删：盘上旧会话的 meta 还带着 completion / closedAt / resumedCarryovers / 收尾记录，
  // 读照常读（星标等保留），旧字段忽略；下一次写 meta 时这些键全部不再带
  test("旧版 meta 带着 completion / closedAt / resumedCarryovers：照常打开，改别的字段后这些键（含 wrapups）消失，星标保留", async () => {
    await store.ensureSession(meta({ starred: true }));
    const path = join(dir, "sessions", `${ID}.meta.json`);
    const onDisk = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const wrapup = { id: "w1", at: 5, throughTurn: 3, items: [] };
    await writeFile(
      path,
      JSON.stringify({ ...onDisk, completion: "done_with_todos", closedAt: 1700000000000, resumedCarryovers: ["c1"], wrapups: [wrapup] }),
      "utf8",
    );
    const read = (await store.list()).find((m) => m.id === ID);
    assert.equal(read?.starred, true);
    assert.equal(read !== undefined && "completion" in read, false);
    assert.equal(read !== undefined && "wrapups" in read, false);
    await store.setPinned(ID, true);
    const rewritten = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    for (const key of ["completion", "closedAt", "resumedCarryovers", "wrapups"]) assert.equal(key in rewritten, false, key);
    assert.equal(rewritten["pinned"], true);
    assert.equal(rewritten["starred"], true);
  });

  // id 从 renderer 经 IPC 进来，直接拼路径的话一个 ../../ 就能写到别处
  test("非法 id 一律拒绝，不落在 sessions 目录之外", async () => {
    for (const bad of ["../../etc/passwd", "..", "a/b", "", "not-a-uuid", `${ID}/../x`]) {
      await assert.rejects(() => store.ensureSession(meta({ id: bad })), /invalid session id/);
      await assert.rejects(() => store.remove(bad), /invalid session id/);
    }
  });

  test("原子写不留临时文件", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("x"));
    const names = await readdir(join(dir, "sessions"));
    assert.deepEqual(names.filter((n) => n.endsWith(".tmp")), []);
  });

  test("日志是一行一条 JSON，人能直接读", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("看得懂吗"));
    const raw = await readFile(join(dir, "sessions", `${ID}.jsonl`), "utf8");
    assert.equal(raw.trimEnd().split("\n").length, 1);
    assert.equal(JSON.parse(raw.trim()).role, "user");
  });

  // ── 刀 0-3：界碑与消息共用一个日志 ──

  const compacted = {
    role: "compacted" as const,
    id: "c1",
    summary: "## Goal",
    tokensBefore: 85000,
    timestamp: 4000,
  };

  test("混合日志回读：界碑认成界碑，消息照旧", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("之前", 2000));
    await store.record(ID, compacted);
    await store.record(ID, userItem("之后", 5000));
    const transcript = (await store.load(ID))?.transcript ?? [];
    assert.deepEqual(
      transcript.map((r) => r.role),
      ["user", "compacted", "user"],
    );
    assert.equal(transcript[1] !== undefined && "tokensBefore" in transcript[1] ? transcript[1].tokensBefore : undefined, 85000);
  });

  test("坏掉的界碑行跳过，不当消息也不崩", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("完整的一行"));
    await writeFile(
      join(dir, "sessions", `${ID}.jsonl`),
      `${JSON.stringify({ role: "compacted", id: "bad" })}\n`,
      { flag: "a" },
    );
    const transcript = (await store.load(ID))?.transcript ?? [];
    assert.deepEqual(transcript.map((r) => r.role), ["user"]);
  });

  test("刀 0-3 之前的旧日志原样读出——没有界碑就没有界碑", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("旧消息"));
    const transcript = (await store.load(ID))?.transcript ?? [];
    assert.deepEqual(transcript.map((r) => r.role), ["user"]);
  });

  // ── C-3：auto-title ──

  test("needsAutoTitle：derived 要，user / auto / meta 没了都不要", async () => {
    await store.ensureSession(meta());
    assert.equal(await store.needsAutoTitle(ID), true);
    await store.setAutoTitle(ID, "模型起的");
    assert.equal(await store.needsAutoTitle(ID), false);
    await store.rename(ID, "用户起的");
    assert.equal(await store.needsAutoTitle(ID), false);
    assert.equal(await store.needsAutoTitle(OTHER), false);
  });

  test("setAutoTitle 落标题并标成 auto", async () => {
    await store.ensureSession(meta());
    await store.setAutoTitle(ID, "修复登录按钮");
    const detail = await store.load(ID);
    assert.equal(detail?.meta.title, "修复登录按钮");
    assert.equal(detail?.meta.titleSource, "auto");
  });

  test("setAutoTitle 不覆盖用户改过的名字", async () => {
    await store.ensureSession(meta());
    await store.rename(ID, "我的名字");
    await store.setAutoTitle(ID, "模型猜的名字");
    const detail = await store.load(ID);
    assert.equal(detail?.meta.title, "我的名字");
    assert.equal(detail?.meta.titleSource, "user");
  });

  test("setAutoTitle 的迟到标题不重复写：auto 之后整份丢弃", async () => {
    await store.ensureSession(meta());
    await store.setAutoTitle(ID, "第一个标题");
    await store.setAutoTitle(ID, "迟到的标题");
    assert.equal((await store.load(ID))?.meta.title, "第一个标题");
  });

  test("setAutoTitle 拿到空结果就不写，门禁保持 derived", async () => {
    await store.ensureSession(meta());
    await store.setAutoTitle(ID, "  \n ");
    const detail = await store.load(ID);
    assert.equal(detail?.meta.title, "");
    assert.equal(detail?.meta.titleSource, "derived");
    assert.equal(await store.needsAutoTitle(ID), true);
  });

  test("rename 改空也记成 user——用户清掉的名字不该自己长回来", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("第一句"));
    await store.rename(ID, "");
    const detail = await store.load(ID);
    assert.equal(detail?.meta.title, "第一句");
    assert.equal(detail?.meta.titleSource, "user");
  });
});

// ── meta 索引：启动读一次，之后随写入增量更新（2026-11-23）──

describe("SessionStore meta 索引", () => {
  test("list / descendants 建过索引后不再逐条 readMeta", async () => {
    await store.ensureSession(meta({ id: ID }));
    await store.ensureSession(meta({ id: OTHER, parentId: ID }));
    await store.list();

    // 旧实现每次 list 都走 readMeta；把它直接炸掉后，旧 list 会吞错并回 []，这条就会红
    store.readMeta = async () => {
      throw new Error("索引建好后不该再读单条 meta");
    };
    assert.deepEqual((await store.list()).map((entry) => entry.id), [OTHER, ID].sort((a, b) => a.localeCompare(b)));
    assert.deepEqual(await store.descendants(ID), [OTHER]);
  });

  test("通用 update、assignModel 写完，list 立即拿到同一份新值", async () => {
    await store.ensureSession(meta({ providerId: UNASSIGNED_PROVIDER_ID, importedModel: "old" }));
    await store.rename(ID, "索引里的新标题");
    assert.equal((await store.list()).find((entry) => entry.id === ID)?.title, "索引里的新标题");

    assert.equal(await store.assignModel(ID, "zai", "glm-5.4"), true);
    assert.equal((await store.list()).find((entry) => entry.id === ID)?.providerId, "zai");
  });

  test("导入新会话与再次导入更新都进索引；删除后立即出索引", async () => {
    await store.commitImported(meta({ id: OTHER, title: "导入", updatedAt: 2000 }), [userItem("你好")]);
    assert.equal((await store.list()).find((entry) => entry.id === OTHER)?.title, "导入");

    await store.commitImportUpdate(OTHER, [userItem("你好"), assistantItem("回答")], {
      recentQueries: ["新的最近提问"],
      stats: null,
      updatedAt: 9000,
    });
    const updated = (await store.list()).find((entry) => entry.id === OTHER);
    assert.equal(updated?.updatedAt, 9000);
    assert.deepEqual(updated?.recentQueries, ["新的最近提问"]);

    await store.remove(OTHER);
    assert.equal((await store.list()).some((entry) => entry.id === OTHER), false);
  });

  test("commitBranch 写完新 meta 就进索引", async () => {
    await store.ensureSession(meta({ piSessionFile: "C:/pi-sessions/source.jsonl" }));
    await store.record(ID, userItem("问"));
    await store.record(ID, assistantItem("答"));
    const plan = await store.prepareBranch(ID, "a1");
    await store.commitBranch(plan, "C:/pi-sessions/branch.jsonl");
    const branch = (await store.list()).find((entry) => entry.id === plan.newId);
    assert.equal(branch?.piSessionFile, "C:/pi-sessions/branch.jsonl");
  });

  test("进程外新增 / 改文件：list 保留启动快照不抛，readMeta 看新值，重启后对齐", async () => {
    await store.ensureSession(meta({ title: "索引里的旧标题" }));
    await store.list();
    await writeFile(
      join(dir, "sessions", `${ID}.meta.json`),
      JSON.stringify(meta({ title: "进程外改的新标题", updatedAt: 8000 })),
      "utf8",
    );
    await writeFile(
      join(dir, "sessions", `${OTHER}.meta.json`),
      JSON.stringify(meta({ id: OTHER, title: "进程外新增", updatedAt: 9000 })),
      "utf8",
    );

    assert.equal((await store.list()).find((entry) => entry.id === ID)?.title, "索引里的旧标题");
    assert.equal((await store.list()).some((entry) => entry.id === OTHER), false);
    assert.equal((await store.readMeta(ID))?.title, "进程外改的新标题");
    assert.equal((await store.readMeta(OTHER))?.title, "进程外新增");
    const reopened = new SessionStore(join(dir, "sessions"));
    assert.equal((await reopened.list()).find((entry) => entry.id === ID)?.title, "进程外改的新标题");
    assert.equal((await reopened.list()).some((entry) => entry.id === OTHER), true);
  });

  test("进程外已删掉 meta：旧快照可列出，remove 仍安全并清掉索引", async () => {
    await store.ensureSession(meta());
    await store.list();
    await rm(join(dir, "sessions", `${ID}.meta.json`), { force: true });
    assert.equal((await store.list()).length, 1);
    await store.remove(ID);
    assert.deepEqual(await store.list(), []);
  });
});

// ── C-2：会话分支 ──

describe("SessionStore.branch", () => {
  const PI_FILE = "C:/pi-sessions/source.jsonl";

  /** 可指定 id 的记录工厂——分支按锚点 id 定位，固定 id 的公共工厂不够用 */
  const item = (id: string, role: "user" | "assistant", text: string): TranscriptItem =>
    role === "user"
      ? { id, role: "user", content: [{ type: "text", text }], timestamp: 2000 }
      : {
          id,
          role: "assistant",
          content: [{ type: "text", text }],
          model: { provider: "zai", id: "glm-5.3" },
          timestamp: 3000,
          status: "complete",
          stopReason: "stop",
        };

  /** 我们不落盘的空 error 回答：status=error 且内容为空 */
  const emptyError = (id: string): TranscriptItem => ({
    id,
    role: "assistant",
    content: [],
    model: { provider: "zai", id: "glm-5.3" },
    timestamp: 3000,
    status: "error",
    stopReason: "error",
  });

  test("prepareBranch：前缀含锚点、角色序列对、meta 继承且标题带后缀", async () => {
    await store.ensureSession(meta({ title: "读一下项目", piSessionFile: PI_FILE, pinned: true }));
    await store.record(ID, item("u1", "user", "第一句"));
    await store.record(ID, item("a1", "assistant", "第一次回答"));
    await store.record(ID, emptyError("e1"));
    await store.record(ID, item("u2", "user", "第二句"));
    await store.record(ID, item("a2", "assistant", "第二次回答"));
    await store.record(ID, item("u3", "user", "第三句（不该带进分支）"));

    const plan = await store.prepareBranch(ID, "a2");
    assert.deepEqual(
      plan.records.map((r) => r.id),
      ["u1", "a1", "e1", "u2", "a2"],
    );
    // 空 error 消息不入角色序列（pi 不落它）；tool / compacted 也不入
    assert.deepEqual(plan.roles, ["user", "assistant", "user", "assistant"]);
    assert.equal(plan.sourcePiSessionFile, PI_FILE);
    assert.match(plan.newId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(plan.meta.id, plan.newId);
    assert.equal(plan.meta.title, "读一下项目 (branch)");
    assert.equal(plan.meta.cwd, meta().cwd);
    assert.equal(plan.meta.piSessionFile, null);
    assert.equal(plan.meta.pinned, false);
    assert.equal("keepLocal" in plan.meta, false);
  });

  test("prepareBranch：留在本地的会话分出来的也留在本地（分支带着原会话的前缀，不能借分支传出去）", async () => {
    await store.ensureSession(meta({ piSessionFile: PI_FILE, keepLocal: true }));
    await store.record(ID, item("u1", "user", "不给人看的"));
    await store.record(ID, item("a1", "assistant", "回答"));
    const plan = await store.prepareBranch(ID, "a1");
    assert.equal(plan.meta.keepLocal, true);
  });

  test("prepareBranch：聊天分出来的还是聊天；智能体会话分出来的不带 kind", async () => {
    await store.ensureSession(meta({ piSessionFile: PI_FILE, kind: "chat" }));
    await store.record(ID, item("u1", "user", "随便聊聊"));
    await store.record(ID, item("a1", "assistant", "回答"));
    assert.equal((await store.prepareBranch(ID, "a1")).meta.kind, "chat");
    await store.ensureSession(meta({ id: OTHER, piSessionFile: PI_FILE }));
    await store.record(OTHER, item("u2", "user", "做件事"));
    await store.record(OTHER, item("a2", "assistant", "好"));
    assert.equal("kind" in (await store.prepareBranch(OTHER, "a2")).meta, false);
  });

  test("prepareBranch：「问璇玑」那段聊天分出来的仍带标记；普通聊天分出来的不带", async () => {
    await store.ensureSession(meta({ piSessionFile: PI_FILE, kind: "chat", askOrbita: true }));
    await store.record(ID, item("u1", "user", "看看这台"));
    await store.record(ID, item("a1", "assistant", "好"));
    assert.equal((await store.prepareBranch(ID, "a1")).meta.askOrbita, true);
    await store.ensureSession(meta({ id: OTHER, piSessionFile: PI_FILE, kind: "chat" }));
    await store.record(OTHER, item("u2", "user", "随便聊聊"));
    await store.record(OTHER, item("a2", "assistant", "好"));
    assert.equal("askOrbita" in (await store.prepareBranch(OTHER, "a2")).meta, false);
  });

  test("prepareBranch：meta.stats 聚合前缀用量，contextUsage 如实为 null（A-2）", async () => {
    await store.ensureSession(meta({ piSessionFile: PI_FILE }));
    const withUsage = (
      id: string,
      text: string,
      output: number,
      costTotal: number,
    ): TranscriptItem => ({
      id,
      role: "assistant",
      content: [{ type: "text", text }],
      model: { provider: "zai", id: "glm-5.3" },
      timestamp: 3000,
      status: "complete",
      stopReason: "stop",
      usage: {
        input: 100,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 100 + output,
        cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: costTotal },
      },
    });
    await store.record(ID, item("u1", "user", "问"));
    await store.record(ID, withUsage("a1", "答一", 50, 0.3));
    await store.record(ID, emptyError("e1"));
    await store.record(ID, item("u2", "user", "再问"));
    await store.record(ID, withUsage("a2", "答二", 70, 0.5));
    const plan = await store.prepareBranch(ID, "a2");

    // 累计是真历史：两条带 usage 的回答相加；error 尾巴（无 usage）自然不参与
    assert.deepEqual(plan.meta.stats, {
      tokens: { input: 200, output: 120, cacheRead: 0, cacheWrite: 0, total: 320 },
      cost: 0.8,
      // 余量取决于 pi 按裁剪后上下文现算，聚合不出来——如实 null，UI 显示未知
      contextUsage: null,
    });
  });

  test("prepareBranch：前缀没有任何 usage 就没有账本（stats: null）", async () => {
    await store.ensureSession(meta({ piSessionFile: PI_FILE }));
    await store.record(ID, item("u1", "user", "问"));
    await store.record(ID, item("a1", "assistant", "答"));
    const plan = await store.prepareBranch(ID, "a1");
    assert.equal(plan.meta.stats, null);
  });

  test("prepareBranch：锚点不存在 / 不是 assistant / 没有 pi 本子，都拒绝", async () => {
    await store.ensureSession(meta({ piSessionFile: PI_FILE }));
    await store.record(ID, item("u1", "user", "问题"));
    await store.record(ID, item("a1", "assistant", "回答"));
    await assert.rejects(() => store.prepareBranch(ID, "nope"), /Branch anchor message not found/);
    await assert.rejects(() => store.prepareBranch(ID, "u1"), /must be an agent reply/);
    await assert.rejects(
      () => store.prepareBranch("00000000-0000-4000-8000-000000000000", "a1"),
      /not found/,
    );

    await store.ensureSession(meta({ id: OTHER, piSessionFile: null }));
    await assert.rejects(() => store.prepareBranch(OTHER, "a1"), /not continued or branched/);
  });

  test("commitBranch：meta 补上 pi 文件、JSONL 逐行等于前缀、列表能看到新会话", async () => {
    await store.ensureSession(meta({ piSessionFile: PI_FILE }));
    await store.record(ID, item("u1", "user", "问"));
    await store.record(ID, item("a1", "assistant", "答"));
    const plan = await store.prepareBranch(ID, "a1");

    await store.commitBranch(plan, "C:/pi-sessions/branch.jsonl");
    const detail = await store.load(plan.newId);
    assert.equal(detail?.meta.piSessionFile, "C:/pi-sessions/branch.jsonl");
    assert.deepEqual(detail?.transcript.map((r) => r.id), ["u1", "a1"]);
    // 列表里有它，源会话也原封不动
    const listed = await store.list();
    assert.deepEqual(
      listed.map((m) => m.id).sort(),
      [ID, plan.newId].sort(),
    );
    assert.equal((await store.load(ID))?.transcript.length, 2);
  });

  test("commitBranch：pi 没给文件就拒绝，什么也不落", async () => {
    await store.ensureSession(meta({ piSessionFile: PI_FILE }));
    await store.record(ID, item("u1", "user", "问"));
    await store.record(ID, item("a1", "assistant", "答"));
    const plan = await store.prepareBranch(ID, "a1");
    await assert.rejects(() => store.commitBranch(plan, null), /no branch session file/);
    assert.equal(await store.load(plan.newId), null);
  });
});

describe("branchRoles —— channel-mark 计作 user（子会话 2026-09-23 不变量修正）", () => {
  const mark = (id: string): ChannelMarkRecord => ({
    role: "channel-mark",
    id,
    peerId: "child-1",
    messageId: "msg-1",
    from: "child",
    kind: "question",
    timestamp: 4000,
  });

  test("channel-mark 顶替的是 pi 本子里的一条 user 消息，按位对账要把它算作 user", () => {
    const records = [
      { id: "u1", role: "user", content: [{ type: "text", text: "问" }], timestamp: 1000 } as TranscriptItem,
      { id: "a1", role: "assistant", content: [{ type: "text", text: "答" }], model: { provider: "zai", id: "glm-5.3" }, timestamp: 2000, status: "complete", stopReason: "stop" } as TranscriptItem,
      mark("k1"),
      { id: "a2", role: "assistant", content: [{ type: "text", text: "收到" }], model: { provider: "zai", id: "glm-5.3" }, timestamp: 5000, status: "complete", stopReason: "stop" } as TranscriptItem,
    ];
    assert.deepEqual(branchRoles(records), ["user", "assistant", "user", "assistant"]);
  });

  test("普通 user/assistant 与空 error 回答的既有规则不受影响", () => {
    const emptyError = {
      id: "e1",
      role: "assistant",
      content: [],
      model: { provider: "zai", id: "glm-5.3" },
      timestamp: 3000,
      status: "error",
      stopReason: "error",
    } as TranscriptItem;
    const records = [
      { id: "u1", role: "user", content: [{ type: "text", text: "问" }], timestamp: 1000 } as TranscriptItem,
      emptyError,
      mark("k1"),
    ];
    assert.deepEqual(branchRoles(records), ["user", "user"]);
  });
});

// ── 工作台生命周期：stat / 删除连带 / 分支拷贝（2026-09-22 裁决）──

describe("SessionStore.workbench", () => {
  const PI_FILE = "C:/pi-sessions/source.jsonl";

  const item = (id: string, role: "user" | "assistant", text: string): TranscriptItem =>
    role === "user"
      ? { id, role: "user", content: [{ type: "text", text }], timestamp: 2000 }
      : {
          id,
          role: "assistant",
          content: [{ type: "text", text }],
          model: { provider: "zai", id: "glm-5.3" },
          timestamp: 3000,
          status: "complete",
          stopReason: "stop",
        };

  test("workbenchStat 三态：不存在 / 空目录 / 嵌套两个文件（目录不计）", async () => {
    // 不存在：exists=false、fileCount=0，path 照给（renderer 不自己拼路径）
    let stat = await store.workbenchStat(ID);
    assert.deepEqual(stat, { path: join(dir, "workbenches", ID), exists: false, fileCount: 0 });

    // 空目录：存在但没文件
    await mkdir(join(dir, "workbenches", ID), { recursive: true });
    stat = await store.workbenchStat(ID);
    assert.deepEqual({ exists: stat.exists, fileCount: stat.fileCount }, { exists: true, fileCount: 0 });

    // 嵌套：子目录里的文件也数，目录本身不数
    await mkdir(join(dir, "workbenches", ID, "plan"), { recursive: true });
    await writeFile(join(dir, "workbenches", ID, "a.txt"), "x", "utf8");
    await writeFile(join(dir, "workbenches", ID, "plan", "p.md"), "y", "utf8");
    stat = await store.workbenchStat(ID);
    assert.equal(stat.fileCount, 2);
  });

  test("remove 连带删工作台（先删账本后删工作台）", async () => {
    await store.ensureSession(meta());
    await mkdir(join(dir, "workbenches", ID, "plan"), { recursive: true });
    await writeFile(join(dir, "workbenches", ID, "plan", "p.md"), "y", "utf8");
    await store.remove(ID);
    assert.deepEqual(await readdir(join(dir, "sessions")), []);
    assert.equal((await store.workbenchStat(ID)).exists, false);
  });

  test("remove 对没有工作台的会话也照常（rm force 吞 ENOENT）", async () => {
    await store.ensureSession(meta());
    await store.remove(ID);
    assert.equal((await store.workbenchStat(ID)).exists, false);
  });

  test("branch 后新 id 的工作台是源的完整拷贝，源不动", async () => {
    await store.ensureSession(meta({ piSessionFile: PI_FILE }));
    await store.record(ID, item("u1", "user", "问"));
    await store.record(ID, item("a1", "assistant", "答"));
    await mkdir(join(dir, "workbenches", ID, "sub"), { recursive: true });
    await writeFile(join(dir, "workbenches", ID, "root.txt"), "a", "utf8");
    await writeFile(join(dir, "workbenches", ID, "sub", "b.txt"), "b", "utf8");

    const plan = await store.prepareBranch(ID, "a1");
    await store.commitBranch(plan, "C:/pi-sessions/branch.jsonl");

    const stat = await store.workbenchStat(plan.newId);
    assert.equal(stat.exists, true);
    assert.equal(stat.fileCount, 2);
    // 内容一致（不只是数量对）
    assert.equal(await readFile(join(dir, "workbenches", plan.newId, "root.txt"), "utf8"), "a");
    assert.equal(await readFile(join(dir, "workbenches", plan.newId, "sub", "b.txt"), "utf8"), "b");
    // 源不动：拷贝不是移动
    assert.equal((await store.workbenchStat(ID)).fileCount, 2);
  });

  test("branch 的源没有工作台时，新的也不存在（不预建）", async () => {
    await store.ensureSession(meta({ piSessionFile: PI_FILE }));
    await store.record(ID, item("u1", "user", "问"));
    await store.record(ID, item("a1", "assistant", "答"));
    const plan = await store.prepareBranch(ID, "a1");
    await store.commitBranch(plan, "C:/pi-sessions/branch.jsonl");
    assert.equal((await store.workbenchStat(plan.newId)).exists, false);
  });
});

// ── 子会话：后代收集与级联删（2026-09-22/23 裁决）──

describe("SessionStore.descendants / 级联删", () => {
  const CHILD = "d1e2f3a4-5b6c-4d7e-8f90-1a2b3c4d5e6f";
  const SIBLING = "f3a4b5c6-7d8e-4f90-a123-3c4d5e6f7081";
  const GRANDCHILD = "e2f3a4b5-6c7d-4e8f-9012-2b3c4d5e6f70";

  const taskMessage = (overrides: Partial<ChannelMessage> = {}): ChannelMessage => ({
    id: "m1",
    from: "parent",
    author: "model",
    kind: "task",
    text: "去把外壳重做",
    delivery: "followUp",
    createdAt: 1,
    ...overrides,
  });

  test("descendants：递归收集子与孙，不含自己", async () => {
    await store.ensureSession(meta({ id: ID }));
    await store.ensureSession(meta({ id: CHILD, parentId: ID }));
    await store.ensureSession(meta({ id: GRANDCHILD, parentId: CHILD }));
    assert.deepEqual([...(await store.descendants(ID))].sort(), [CHILD, GRANDCHILD].sort());
    assert.deepEqual(await store.descendants(CHILD), [GRANDCHILD]);
    assert.deepEqual(await store.descendants(GRANDCHILD), []);
  });

  test("workbenchStat 求和：自己 + 全部后代的工作台文件数；exists 是任一存在，path 仍是自己的", async () => {
    await store.ensureSession(meta({ id: ID }));
    await store.ensureSession(meta({ id: CHILD, parentId: ID }));
    // 自己没有工作台，子有——exists 仍该是 true
    await mkdir(join(dir, "workbenches", CHILD), { recursive: true });
    await writeFile(join(dir, "workbenches", CHILD, "a.txt"), "x", "utf8");
    const stat = await store.workbenchStat(ID);
    assert.equal(stat.exists, true);
    assert.equal(stat.fileCount, 1);
    assert.equal(stat.path, join(dir, "workbenches", ID));
  });

  test("remove 级联：删父连带删子、孙，各自的工作台与通道文件都没了", async () => {
    const channels = new ChannelStore(join(dir, "channels"));
    const withChannels = new SessionStore(join(dir, "sessions"), join(dir, "workbenches"), channels);
    await withChannels.ensureSession(meta({ id: ID }));
    await withChannels.ensureSession(meta({ id: CHILD, parentId: ID }));
    await withChannels.ensureSession(meta({ id: GRANDCHILD, parentId: CHILD }));
    await mkdir(join(dir, "workbenches", CHILD), { recursive: true });
    await writeFile(join(dir, "workbenches", CHILD, "a.txt"), "x", "utf8");
    await channels.append({ parentId: ID, childId: CHILD }, taskMessage());
    await channels.append({ parentId: CHILD, childId: GRANDCHILD }, taskMessage({ id: "m2" }));

    await withChannels.remove(ID);

    assert.equal(await withChannels.load(ID), null);
    assert.equal(await withChannels.load(CHILD), null);
    assert.equal(await withChannels.load(GRANDCHILD), null);
    assert.equal((await withChannels.workbenchStat(CHILD)).exists, false);
    assert.deepEqual(await channels.load({ parentId: ID, childId: CHILD }), []);
    assert.deepEqual(await channels.load({ parentId: CHILD, childId: GRANDCHILD }), []);
  });

  /**
   * 删除顺序回归：`remove()` 必须后代先、自己最后（可见的残留优于隐形的
   * 残留，同 removeOne 前的顺序纪律）。反过来先删自己的话，两条单条清理
   * 之间崩溃会让没删完的后代变成「parentId 指向不存在的会话」的隐形残留。
   *
   * 用一个只在处理 ID（父）这一步才抛错的 ChannelStore 子类模拟「中途崩溃」：
   * 若顺序是对的（子先于父），CHILD 在崩溃发生前已经被完整删掉；若顺序反了
   * （父先于子，旧的 bug），错误会在最开始就抛出，CHILD 完全没被处理过——
   * 下面对 CHILD 的断言会在那种情况下失败，从而把顺序钉住。
   */
  test("清理顺序是后代先、自己最后——中途失败时已处理的后代先于自己被删掉", async () => {
    class FailOnParent extends ChannelStore {
      async removeForParent(parentId: string): Promise<void> {
        if (parentId === ID) throw new Error("模拟处理到父这一步时崩溃");
        return super.removeForParent(parentId);
      }
    }
    const failingChannels = new FailOnParent(join(dir, "channels"));
    const storeWithFailure = new SessionStore(join(dir, "sessions"), join(dir, "workbenches"), failingChannels);
    await storeWithFailure.ensureSession(meta({ id: ID }));
    await storeWithFailure.ensureSession(meta({ id: CHILD, parentId: ID }));

    await assert.rejects(() => storeWithFailure.remove(ID), /模拟处理到父这一步时崩溃/);

    // 子已经被完整删掉（后代先处理完）；父的自身清理没跑到，还在——
    // 中途崩溃后父依然可见，不是「parentId 指向不存在的会话」那种隐形残留
    assert.equal(await storeWithFailure.load(CHILD), null);
    assert.notEqual(await storeWithFailure.load(ID), null);
  });

  test("只删子：父留着、兄弟不受影响，只删那一份通道文件", async () => {
    const channels = new ChannelStore(join(dir, "channels"));
    const withChannels = new SessionStore(join(dir, "sessions"), join(dir, "workbenches"), channels);
    await withChannels.ensureSession(meta({ id: ID }));
    await withChannels.ensureSession(meta({ id: CHILD, parentId: ID }));
    await withChannels.ensureSession(meta({ id: SIBLING, parentId: ID }));
    await channels.append({ parentId: ID, childId: CHILD }, taskMessage());
    await channels.append({ parentId: ID, childId: SIBLING }, taskMessage({ id: "m2" }));

    await withChannels.remove(CHILD);

    assert.notEqual(await withChannels.load(ID), null);
    assert.equal(await withChannels.load(CHILD), null);
    assert.notEqual(await withChannels.load(SIBLING), null);
    assert.deepEqual(await channels.load({ parentId: ID, childId: CHILD }), []);
    assert.equal((await channels.load({ parentId: ID, childId: SIBLING })).length, 1);
  });

  test("remove 不传 channels 时（旧调用点）只删会话本身，不碰通道文件", async () => {
    // 顶层 store（beforeEach 建的）没有注入 channels——remove 应静默跳过级联那两步
    await store.ensureSession(meta({ id: ID }));
    await store.ensureSession(meta({ id: CHILD, parentId: ID }));
    await store.remove(ID);
    assert.equal(await store.load(ID), null);
    // 子的 meta 一起被级联删了（级联不依赖 channels 是否注入）
    assert.equal(await store.load(CHILD), null);
  });

  // parentId 成环只可能来自手改 meta（正常生产者——delegate、导入器——都不会造出
  // 环），但手改是真实存在的输入源：递归不能因此无限展开撑爆栈。
  test("descendants 在成环的 meta 下也能返回且不挂（防环）", async () => {
    await store.ensureSession(meta({ id: ID, parentId: CHILD }));
    await store.ensureSession(meta({ id: CHILD, parentId: ID })); // 互指成环
    const result = await store.descendants(ID);
    assert.deepEqual([...result].sort(), [CHILD]); // 环上只收一次，不含自己
  });

  test("remove 在成环的 meta 下也能结束（防环），两条都被删掉", async () => {
    await store.ensureSession(meta({ id: ID, parentId: CHILD }));
    await store.ensureSession(meta({ id: CHILD, parentId: ID })); // 互指成环
    await store.remove(ID);
    assert.equal(await store.load(ID), null);
    assert.equal(await store.load(CHILD), null);
  });
});

// ── A-1 回归：meta 的「读-改-写」必须串行（wafo 2026-09-03 实测）──

describe("meta 并发写入", () => {
  /**
   * 首轮的真实时序：主进程收到 `created` 后同步发起 `ensureSession`，下一个端口消息
   * 就是首条用户消息的 `record`——两者几乎同时在飞，谁都没 await 谁。
   *
   * 修之前 `record` 直接 `readMeta`，在 `ensureSession` 写盘之前就读到 null 并 return，
   * 首条用户消息既不进 JSONL 也不填标题（2026-09-12 实测：会话磁盘上只剩 assistant，
   * 侧栏永远显示 New task，重开会话比当时少一截）。
   */
  test("建 meta 与首条用户消息并发：记录不丢，标题照样 derive", async () => {
    const store = new SessionStore(dir);
    // 故意不 await：复现两者并发入链的那一拍
    const created = store.ensureSession(meta());
    await store.record(ID, userItem("帮我看看目录结构", 2000));
    await created;

    const detail = await store.load(ID);
    assert.equal(detail?.transcript.length, 1, "首条用户消息必须在盘上");
    assert.equal(detail?.transcript[0]?.role, "user");
    assert.equal(detail?.meta.title, "帮我看看目录结构", "标题由首条用户消息 derive");
  });

  test("ensureSession 对已存在的会话只校准 pi 本子，不盖已有字段", async () => {
    const store = new SessionStore(dir);
    await store.ensureSession(meta({ piSessionFile: null }));
    await store.setAutoTitle(ID, "已经起好的名字");
    // 续轮又来一次：带着一份刚拼的初始 meta（title 空、titleSource derived）
    await store.ensureSession(meta({ piSessionFile: "/pi/s1.jsonl" }));

    const after = (await store.list())[0];
    assert.equal(after?.piSessionFile, "/pi/s1.jsonl", "pi 本子要校准");
    assert.equal(after?.title, "已经起好的名字", "标题不能被初始 meta 盖回空");
    assert.equal(after?.titleSource, "auto");
  });

  test("标题落盘不会被同时在跑的用量落盘冲回 derived", async () => {
    const store = new SessionStore(dir);
    await store.ensureSession(meta());
    // 真实时序：标题生成是一次 LLM 调用（几秒），这几秒里 record 与 setStats 都在写 meta。
    // 不串行的话，它们手里的旧快照会把 titleSource 冲回 derived，
    // 于是下一条消息又生成一次标题——用户看到「已经命名好的会话又被重命名」。
    await Promise.all([
      store.setAutoTitle(ID, "模型起的名字"),
      store.setStats(ID, {
        tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
        cost: 0.1,
        contextUsage: null,
      }),
      store.record(ID, userItem("u1", 1000)),
    ]);
    const after = (await store.list())[0];
    assert.equal(after?.title, "模型起的名字");
    assert.equal(after?.titleSource, "auto");
    // 三份改动都要在，谁也不该被谁抹掉
    assert.equal(after?.stats?.cost, 0.1);
    assert.equal(after?.updatedAt, 1000);
  });

  test("门禁仍然有效：已 auto 的标题，迟到的第二个标题不覆盖", async () => {
    const store = new SessionStore(dir);
    await store.ensureSession(meta());
    await store.setAutoTitle(ID, "先到的");
    await store.setAutoTitle(ID, "迟到的");
    assert.equal((await store.list())[0]?.title, "先到的");
  });

  test("用户改过名之后，模型标题永不覆盖", async () => {
    const store = new SessionStore(dir);
    await store.ensureSession(meta());
    await store.rename(ID, "我自己起的");
    await store.setAutoTitle(ID, "模型起的");
    const after = (await store.list())[0];
    assert.equal(after?.title, "我自己起的");
    assert.equal(after?.titleSource, "user");
  });

  test("删会话时在途的写入不会把 meta 又写回来", async () => {
    const store = new SessionStore(dir);
    await store.ensureSession(meta());
    const inflight = store.setStats(ID, {
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
      cost: 0,
      contextUsage: null,
    });
    await store.remove(ID);
    await inflight.catch(() => undefined);
    assert.deepEqual(await store.list(), []);
  });
});

describe("SessionStore · 附图原图", () => {
  const png = { type: "image" as const, data: Buffer.from("png-bytes").toString("base64"), mimeType: "image/png" };

  test("存下原图并铸引用，按引用读回同一份字节", async () => {
    await store.ensureSession(meta());
    const [sent] = await store.saveOriginals(ID, [png]);
    assert.match(sent?.original ?? "", new RegExp(`^${ID}/[0-9a-f-]{36}\\.png$`));
    assert.equal(sent?.data, png.data);
    assert.deepEqual(await store.readOriginal(sent?.original), png);
  });

  test("renderer 带来的 original 不认，一律重铸", async () => {
    const [sent] = await store.saveOriginals(ID, [{ ...png, original: "../../etc/passwd" } as typeof png]);
    assert.notEqual(sent?.original, "../../etc/passwd");
    assert.match(sent?.original ?? "", new RegExp(`^${ID}/`));
  });

  test("原图在会话目录下，list 不把它当会话", async () => {
    await store.ensureSession(meta());
    await store.saveOriginals(ID, [png]);
    assert.ok((await readdir(join(dir, "sessions"))).includes(`${ID}.attachments`));
    assert.deepEqual((await store.list()).map((m) => m.id), [ID]);
  });

  test("不合格的引用与不存在的文件都读成 null", async () => {
    assert.equal(await store.readOriginal("../x.png"), null);
    assert.equal(await store.readOriginal(42), null);
    assert.equal(await store.readOriginal(`${ID}/5b0d1a52-8c7e-4c52-9d0b-3f6a2b1c9e10.png`), null);
  });

  test("准入之外的格式不存盘、不带引用（agent 进程会整条拒掉）", async () => {
    const [sent] = await store.saveOriginals(ID, [{ ...png, mimeType: "image/heic" }]);
    assert.equal(sent?.original, undefined);
  });

  test("删会话连带删原图", async () => {
    await store.ensureSession(meta());
    const [sent] = await store.saveOriginals(ID, [png]);
    await store.remove(ID);
    assert.equal(await store.readOriginal(sent?.original), null);
    assert.equal((await readdir(join(dir, "sessions"))).includes(`${ID}.attachments`), false);
  });
});

describe("SessionStore · 文件引用落盘", () => {
  test("external 的复制进 <uuid>/<原名> 子目录，文件名保留、内容一致、原文件不动", async () => {
    await store.ensureSession(meta());
    const source = join(dir, "outside", "notes.txt");
    await mkdir(join(dir, "outside"), { recursive: true });
    await writeFile(source, "hello attachment");
    const [sent] = await store.saveExternalFiles(ID, [
      { path: source, name: "notes.txt", kind: "file", origin: "external" },
    ]);
    assert.equal(sent?.name, "notes.txt");
    assert.equal(sent?.kind, "file");
    // 副本在会话目录的 uuid 子目录里、末段是原文件名（uuid.txt 谁也认不出是什么）
    assert.match(sent?.path ?? "", new RegExp(`[\\\\/]${ID}\\.attachments[\\\\/][0-9a-f-]{36}[\\\\/]notes\\.txt$`));
    assert.equal(await readFile(sent?.path ?? "", "utf8"), "hello attachment");
    assert.equal(await readFile(source, "utf8"), "hello attachment");
  });

  test("目录名带点、文件无扩展名（…/guanhong.li/Makefile）不再误截扩展名", async () => {
    await store.ensureSession(meta());
    const source = join(dir, "guanhong.li", "Makefile");
    await mkdir(join(dir, "guanhong.li"), { recursive: true });
    await writeFile(source, "make it");
    const [sent] = await store.saveExternalFiles(ID, [
      { path: source, name: "Makefile", kind: "file", origin: "external" },
    ]);
    assert.match(sent?.path ?? "", new RegExp(`[\\\\/]Makefile$`));
    assert.equal(await readFile(sent?.path ?? "", "utf8"), "make it");
  });

  test("workspace 的原位置引用不复制，路径 realpath 成规范形", async () => {
    const source = join(dir, "workspace-root", "a.ts");
    await mkdir(join(dir, "workspace-root"), { recursive: true });
    await writeFile(source, "export {};");
    const [sent] = await store.saveExternalFiles(ID, [
      { path: source, name: "a.ts", kind: "file", origin: "workspace" },
    ]);
    assert.equal(sent?.path, await realpath(source));
    const attachments = join(dir, "sessions", `${ID}.attachments`);
    await assert.rejects(readFile(join(attachments, "a.ts")), Error);
  });

  test("external 的目录不复制、按原位置引用；盘上没有的路径原样带上不抛错", async () => {
    const externalDir = join(dir, "outside-dir");
    await mkdir(externalDir, { recursive: true });
    const [dirRef] = await store.saveExternalFiles(ID, [
      { path: externalDir, name: "outside-dir", kind: "dir", origin: "external" },
    ]);
    assert.equal(dirRef?.kind, "dir");
    assert.equal(dirRef?.path, await realpath(externalDir));
    const [missing] = await store.saveExternalFiles(ID, [
      { path: join(dir, "gone.txt"), name: "gone.txt", kind: "file", origin: "external" },
    ]);
    assert.equal(missing?.path, join(dir, "gone.txt"));
  });

  test("超过复制上限的 external 文件不复制、按原位置引用；未超限的照旧复制（注入小阈值，不真写 100MB）", async () => {
    await store.ensureSession(meta());
    await mkdir(join(dir, "outside"), { recursive: true });
    const big = join(dir, "outside", "big.bin");
    await writeFile(big, "0123456789"); // 10 字节
    const small = join(dir, "outside", "small.txt");
    await writeFile(small, "abc");
    const [bigSent, smallSent] = await store.saveExternalFiles(
      ID,
      [
        { path: big, name: "big.bin", kind: "file", origin: "external" },
        { path: small, name: "small.txt", kind: "file", origin: "external" },
      ],
      5, // 上限 5 字节：big 超限、small 不超
    );
    // 超限的按原位置引用（realpath 规范形），不进会话附件目录
    assert.equal(bigSent?.kind, "file");
    assert.equal(bigSent?.path, await realpath(big));
    // 未超限的照旧复制进 <uuid>/原名 子目录
    assert.match(smallSent?.path ?? "", new RegExp(`[\\\\/]${ID}\\.attachments[\\\\/][0-9a-f-]{36}[\\\\/]small\\.txt$`));
    assert.equal(await readFile(smallSent?.path ?? "", "utf8"), "abc");
  });
});

describe("SessionStore.record · 最近提问不收自动化送进来的指令", () => {
  test("抬头开头的 user 消息（自动化叫醒这条会话）不进 recentQueries；用户自己说的照常进", async () => {
    await store.ensureSession(meta());
    await store.record(ID, userItem("帮我看看日志", 2000));
    await store.record(ID, { ...userItem("[定时任务「报时」第 1/2 次 · 10-31 02:17]\n\n看日志", 3000), id: "u2" });
    await store.record(ID, { ...userItem("好，继续", 4000), id: "u3" });
    const saved = await store.readMeta(ID);
    assert.deepEqual(saved?.recentQueries, ["好，继续", "帮我看看日志"]);
  });
});

describe("SessionStore.setPromoted（自动化新开的会话转成普通会话）", () => {
  test("带 automationId 的会话标成 promoted 并落盘；重复点幂等", async () => {
    await store.ensureSession(meta({ automationId: "au1", automationRun: { title: "日报", number: 2, at: 5, trigger: "schedule" } }));
    assert.equal(await store.setPromoted(ID), true);
    assert.equal(await store.setPromoted(ID), true);
    const saved = await store.readMeta(ID);
    assert.equal(saved?.promoted, true);
    assert.equal(saved?.automationId, "au1", "来源标注保留，顶部那条仍认得出它是哪次运行");
    assert.deepEqual(saved?.automationRun, { title: "日报", number: 2, at: 5, trigger: "schedule" });
  });

  test("不是自动化开的会话：不动、返回 false；不存在的会话也是 false", async () => {
    await store.ensureSession(meta());
    assert.equal(await store.setPromoted(ID), false);
    assert.equal((await store.readMeta(ID))?.promoted, undefined);
    assert.equal(await store.setPromoted(OTHER), false);
  });
});

describe("SessionStore.assignModel（给导入的会话分配模型）", () => {
  test("占位会话写入目标，importedModel 原样保留", async () => {
    await store.ensureSession(
      meta({ id: ID, providerId: UNASSIGNED_PROVIDER_ID, modelId: "glm-5.3", importedModel: "glm-5.3" }),
    );
    assert.equal(await store.assignModel(ID, "zai", "glm-5.3"), true);
    const after = await store.readMeta(ID);
    assert.equal(after?.providerId, "zai");
    assert.equal(after?.modelId, "glm-5.3");
    // 分配不抹掉「原来用的是谁」的记录
    assert.equal(after?.importedModel, "glm-5.3");
  });

  test("已是真实 provider 的会话不覆盖（用户手选过的绝不碰），返回 false", async () => {
    await store.ensureSession(meta({ id: ID, providerId: "kimi", modelId: "kimi-k3" }));
    assert.equal(await store.assignModel(ID, "zai", "glm-5.3"), false);
    const after = await store.readMeta(ID);
    assert.equal(after?.providerId, "kimi");
    assert.equal(after?.modelId, "kimi-k3");
  });

  test("meta 不在（刚被删）静默 false，不抛错", async () => {
    assert.equal(await store.assignModel("no-such-session", "zai", "glm-5.3"), false);
  });
});

// ── 源侧分页：尾窗与 loadOlder ──

/**
 * 一条真实会话的形状：每轮 = 一条 user + 一条 assistant + n 条工具行。
 * 工具行占多数是实测的样子（25MB 那条会话里 tool 结果的字节数占绝对多数），
 * 窗口切点落在工具行中间正是要防的 case。
 */
const turnBlock = (n: number, tools: number): SessionRecord[] => {
  const records: SessionRecord[] = [
    { id: `u${n}`, role: "user", content: [{ type: "text", text: `第 ${n} 问` }], timestamp: 1000 + n } as TranscriptItem,
    {
      id: `a${n}`,
      role: "assistant",
      content: [{ type: "text", text: `第 ${n} 答` }],
      model: { provider: "zai", id: "glm-5.3" },
      timestamp: 1000 + n,
      status: "complete",
      stopReason: "stop",
    } as TranscriptItem,
  ];
  for (let i = 0; i < tools; i += 1) {
    records.push({
      id: `t${n}-${i}`,
      role: "tool",
      toolCallId: `call-${n}-${i}`,
      toolName: "bash",
      input: {},
      content: [{ type: "text", text: "ok" }],
      timestamp: 1000 + n,
      status: "complete",
      isError: false,
    } as TranscriptItem);
  }
  return records;
};

/** 直接落一份 JSONL（record() 每条一次原子写，几百条的构造太慢） */
const seedLog = async (id: string, records: readonly SessionRecord[]): Promise<void> => {
  await store.ensureSession(meta({ id }));
  await mkdir(join(dir, "sessions"), { recursive: true });
  await writeFile(
    join(dir, "sessions", `${id}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  );
};

describe("SessionStore · 窗口分页", () => {
  test("长会话只回首屏尾窗：条数、起点对齐 user、hasMore 为真", async () => {
    // 240 轮 × 5 条 = 1200 条；切点 1200-120 = 1080 恰好落在轮首（u216）
    const records = Array.from({ length: 240 }, (_, n) => turnBlock(n, 3)).flat();
    await seedLog(ID, records);
    const detail = await store.loadWindow(ID);
    assert.equal(detail?.window.total, 1200);
    assert.equal(detail?.window.hasMore, true);
    // 首屏用初始常量，不是翻页常量：切点正好落在轮首时一窗就是 SESSION_INITIAL_RECORDS 条
    const count = detail?.transcript.length ?? 0;
    assert.ok(count >= SESSION_INITIAL_RECORDS, `首屏尾窗小了：${count}`);
    assert.ok(count < SESSION_INITIAL_RECORDS + 5, `跨轮边界最多多一轮：${count}`);
    assert.equal(detail?.transcript[0]?.id, "u216");
    assert.equal(detail?.transcript.at(-1)?.id, "t239-2");
  });

  test("首屏窗口量级：默认尾窗不因以后调参又回到 500", async () => {
    // 1000 轮 × 5 条 = 5000 条，远超首屏窗口；旧实现会一次回 500 条
    const records = Array.from({ length: 1000 }, (_, n) => turnBlock(n, 3)).flat();
    await seedLog(ID, records);
    const detail = await store.loadWindow(ID);
    const count = detail?.transcript.length ?? 0;
    assert.equal(detail?.window.total, 5000);
    assert.ok(count >= SESSION_INITIAL_RECORDS, `首屏尾窗小了：${count}`);
    assert.ok(count < SESSION_INITIAL_RECORDS + 5, `跨轮边界最多多一轮：${count}`);
    // 量级守卫：首屏若被改回 500（或更大），这条先挂
    assert.ok(count < 500, `首屏窗口又回到 500 量级：${count}`);
  });

  test("切点落在工具行中间：窗口起点向前对齐到下一条 user（不留无主的半轮）", async () => {
    const records = Array.from({ length: 240 }, (_, n) => turnBlock(n, 3)).flat();
    await seedLog(ID, records);
    // 切点 1200-498 = 702 = t140-2（工具行）→ 对齐到 u141（705）
    const detail = await store.loadWindow(ID, 498);
    assert.equal(detail?.transcript[0]?.id, "u141");
    assert.equal(detail?.transcript[0]?.role, "user");
    assert.equal(detail?.transcript.length, 1200 - 705);
    // 被对齐吃掉的那几条不算丢：下一页还会取到
    assert.equal(detail?.window.hasMore, true);
  });

  test("窗口里一条 user 都没有（尾段全在同一轮里）：往回落到最后一条 user", async () => {
    // u0 + 599 条工具行 = 600 条，切点 100 之后没有 user
    const records: SessionRecord[] = [
      { id: "u0", role: "user", content: [{ type: "text", text: "问" }], timestamp: 1000 } as TranscriptItem,
    ];
    for (let i = 0; i < 599; i += 1) {
      records.push({
        id: `t${i}`,
        role: "tool",
        toolCallId: `call-${i}`,
        toolName: "bash",
        input: {},
        content: [{ type: "text", text: "ok" }],
        timestamp: 2000 + i,
        status: "complete",
        isError: false,
      } as TranscriptItem);
    }
    await seedLog(ID, records);
    const detail = await store.loadWindow(ID);
    // 宁可比一页稍大，也不给一段没有 user 的历史：
    // 尾窗切点落在这唯一一轮中间，往前对齐到 u0，整轮 600 条都进窗
    const count = detail?.transcript.length ?? 0;
    assert.ok(count >= SESSION_INITIAL_RECORDS, `首屏尾窗小了：${count}`);
    assert.ok(count < SESSION_INITIAL_RECORDS + 600, `最多补满当前一轮：${count}`);
    assert.equal(detail?.transcript.length, 600);
    assert.equal(detail?.transcript[0]?.role, "user");
    assert.equal(detail?.window.hasMore, false);
  });

  test("channel-mark 也是轮边界：切点落在它之前就从它开始", async () => {
    const records: SessionRecord[] = [
      ...turnBlock(0, 8),
      {
        role: "channel-mark",
        id: "k1",
        peerId: "child-1",
        messageId: "msg-1",
        from: "child",
        kind: "question",
        timestamp: 5000,
      },
      ...turnBlock(1, 19).slice(1), // 第二轮：只留 assistant + 工具行
    ];
    await seedLog(ID, records);
    // 31 条（10 + 标记 + 20），切点 31-25 = 6：6..9 无 user，第一条边界是 k1（下标 10）
    const detail = await store.loadWindow(ID, 25);
    assert.equal(detail?.transcript[0]?.role, "channel-mark");
    assert.equal(detail?.transcript[0]?.id, "k1");
  });

  test("compactionsBefore 只数窗口之前、生效视图里的压缩界碑", async () => {
    const boundary = (id: string, timestamp: number): SessionRecord => ({
      role: "compacted",
      id,
      summary: "## Goal",
      tokensBefore: 90_000,
      timestamp,
    });
    // 界碑与 user 一样是轮首；前 100 轮里插两块（落在首屏窗外），尾段第 220 轮再插一块
    const records = Array.from({ length: 240 }, (_, n) => [
      ...(n === 30 ? [boundary("c30", 1029)] : []),
      ...(n === 90 ? [boundary("c90", 1089)] : []),
      ...(n === 220 ? [boundary("c220", 1199)] : []),
      ...turnBlock(n, 3),
    ]).flat();
    await seedLog(ID, records);
    const detail = await store.loadWindow(ID);
    assert.equal(detail?.window.hasMore, true);
    assert.equal(detail?.window.compactionsBefore, 2);
    assert.equal(detail?.transcript.filter((record) => record.role === "compacted").length, 1);
  });

  test("短会话整份进窗：compactionsBefore 为 0", async () => {
    await seedLog(ID, [
      { role: "compacted", id: "c1", summary: "s", tokensBefore: 1, timestamp: 999 },
      ...turnBlock(0, 2),
    ]);
    const detail = await store.loadWindow(ID);
    assert.equal(detail?.window.compactionsBefore, 0);
  });

  test("短会话不足一窗：全量返回，hasMore 为假", async () => {
    await seedLog(ID, turnBlock(0, 2));
    const detail = await store.loadWindow(ID);
    assert.equal(detail?.window.total, 4);
    assert.equal(detail?.window.hasMore, false);
    assert.deepEqual(detail?.transcript.map((record) => record.id), ["u0", "a0", "t0-0", "t0-1"]);
  });

  test("空会话（没有 JSONL）：空窗口，不是 null", async () => {
    await store.ensureSession(meta());
    const detail = await store.loadWindow(ID);
    assert.equal(detail?.window.total, 0);
    assert.equal(detail?.window.hasMore, false);
    assert.deepEqual(detail?.transcript, []);
  });

  test("meta 不在就是 null（与 load 同一条规矩）", async () => {
    assert.equal(await store.loadWindow(OTHER), null);
  });

  test("loadOlder：按 before 定位前一段，到头的那一页 hasMore 为假", async () => {
    const records = Array.from({ length: 240 }, (_, n) => turnBlock(n, 3)).flat();
    await seedLog(ID, records);
    const detail = await store.loadWindow(ID);
    assert.equal(detail?.transcript[0]?.id, "u216");

    // 单页按**翻页常量**取：1080 - 200 = 880 = u176（对齐后仍是轮首）
    const page1 = await store.loadOlder(ID, "u216", SESSION_PAGE_RECORDS);
    assert.equal(page1.records[0]?.id, "u176");
    assert.equal(page1.records.length, SESSION_PAGE_RECORDS);
    assert.equal(page1.records.at(-1)?.id, "t215-2");
    assert.equal(page1.hasMore, true);

    const page2 = await store.loadOlder(ID, "u176", SESSION_PAGE_RECORDS);
    assert.equal(page2.records[0]?.id, "u136");
    assert.equal(page2.records.length, SESSION_PAGE_RECORDS);
    assert.equal(page2.hasMore, true);

    // 一直翻到头：除末页外每页都是翻页常量；拼回去正好是全量、且顺序不乱
    const oldestFirst = [detail?.transcript ?? [], page1.records, page2.records];
    let before = page2.records[0]?.id ?? "";
    let hasMore: boolean = page2.hasMore;
    while (hasMore) {
      const page = await store.loadOlder(ID, before, SESSION_PAGE_RECORDS);
      if (page.records.length === 0) assert.fail("hasMore 为真却回了空页");
      if (page.hasMore) assert.equal(page.records.length, SESSION_PAGE_RECORDS);
      oldestFirst.push(page.records);
      before = page.records[0]?.id ?? "";
      hasMore = page.hasMore;
    }
    assert.equal(oldestFirst.at(-1)?.length, 80); // u0..t15-2（末页是剩余条数）
    const rebuilt = oldestFirst.reverse().flat();
    assert.deepEqual(rebuilt.map((record) => record.id), records.map((record) => record.id));
  });

  test("loadOlder：锚点在盘上找不到（会话刚被回退）就回空页，不按旧下标切一段", async () => {
    await seedLog(ID, turnBlock(0, 2));
    const page = await store.loadOlder(ID, "不存在的记录 id", SESSION_PAGE_RECORDS);
    assert.deepEqual(page.records, []);
    assert.equal(page.hasMore, false);
  });

  test("loadOlder：锚点就是第一条时回空页、hasMore 为假", async () => {
    await seedLog(ID, turnBlock(0, 2));
    const page = await store.loadOlder(ID, "u0", SESSION_PAGE_RECORDS);
    assert.deepEqual(page.records, []);
    assert.equal(page.hasMore, false);
  });

  test("loadOlder：前一轮比一页还长时，回的是那一整轮，不是空页", async () => {
    // 第 0 轮很长（32 条，比一页 10 条多），第 1 轮很短
    const longTurn = turnBlock(0, 30);
    await seedLog(ID, [...longTurn, ...turnBlock(1, 2)]);
    // 锚点 u1 之前的 10 条里没有轮边界。改前：往后找越过锚点，回 { records: [], hasMore: true }，
    // 聊天面再也翻不到这一轮之前，状态卡的整任务拉取也在这里失败
    const page = await store.loadOlder(ID, "u1", 10);
    assert.equal(page.records.length, longTurn.length);
    assert.equal(page.records[0]?.id, "u0");
    assert.equal(page.hasMore, false);
  });

  test("loadOlder：连续几轮都比一页长，一路翻得到顶，每页非空且无重叠", async () => {
    const turns = [turnBlock(0, 30), turnBlock(1, 40), turnBlock(2, 25), turnBlock(3, 2)];
    const all = turns.flat();
    await seedLog(ID, all);
    const collected: string[] = [];
    let anchor = "u3";
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await store.loadOlder(ID, anchor, 10);
      assert.ok(page.records.length > 0, `第 ${guard} 页不应为空（hasMore 说还有更多时必须真的有记录）`);
      collected.unshift(...page.records.map((record) => record.id));
      if (!page.hasMore) break;
      anchor = page.records[0]!.id;
    }
    assert.deepEqual(collected, all.slice(0, all.length - turns[3]!.length).map((record) => record.id));
  });

  test("loadWindow：最后一轮比一页还长，窗口往回对齐到那一轮的起点，hasMore 与下一页衔接", async () => {
    // 同一个对齐函数的另一侧（右界是数组末尾）：不受 loadOlder 修复影响，这里钉住它的行为
    const longTurn = turnBlock(1, 40);
    await seedLog(ID, [...turnBlock(0, 2), ...longTurn]);
    const detail = await store.loadWindow(ID, 10);
    assert.equal(detail?.transcript[0]?.id, "u1");
    assert.equal(detail?.transcript.length, longTurn.length);
    assert.equal(detail?.window.hasMore, true);
    const older = await store.loadOlder(ID, "u1", 10);
    assert.deepEqual(older.records.map((record) => record.id), ["u0", "a0", "t0-0", "t0-1"]);
    assert.equal(older.hasMore, false);
  });

  test("折叠语义不变：窗口从 fold 后的生效视图取，不是盘上的原始行", async () => {
    // 10 轮（50 条）+ 回退界碑（目标 = u5）+ 后两轮：生效视图只有 u5 之前 + 界碑 + 后两轮
    const records: SessionRecord[] = [
      ...Array.from({ length: 10 }, (_, n) => turnBlock(n, 3)).flat(),
      {
        role: "revert",
        id: "r1",
        targetMessageId: "u5",
        restored: [],
        timestamp: 9000,
      },
      ...turnBlock(10, 3),
      ...turnBlock(11, 3),
    ];
    await seedLog(ID, records);
    const effective = await store.load(ID);
    // 生效视图：25 条（u0..t4-2）+ 界碑 + 10 条 = 36 条
    assert.equal(effective?.transcript.length, 36);
    assert.equal(effective?.transcript.some((record) => record.id === "u5"), false);

    const detail = await store.loadWindow(ID, 30);
    assert.equal(detail?.window.total, 36);
    assert.equal(detail?.transcript[0]?.id, "u2"); // 切点 6 → 向前对齐到 u2（10）
    assert.equal(detail?.transcript.some((record) => record.role === "revert"), true);
    assert.equal(detail?.transcript.some((record) => record.id === "u5"), false);
    assert.equal(detail?.window.hasMore, true);
  });
});

describe("SessionStore · 回退折叠与压缩界碑", () => {
  const boundary = (id: string, timestamp: number): SessionRecord => ({
    role: "compacted",
    id,
    summary: `摘要 ${id}`,
    tokensBefore: 900_000,
    tokensAfter: 9_000,
    timestamp,
  });
  const revertTo = (targetMessageId: string): SessionRecord => ({
    role: "revert",
    id: `r-${targetMessageId}`,
    targetMessageId,
    restored: [],
    timestamp: 99_000,
  });
  const at = (records: readonly SessionRecord[], timestamp: number): SessionRecord[] =>
    records.map((record) => ({ ...record, timestamp }));
  const shape = (records: readonly SessionRecord[]): string[] =>
    records.map((record) => (record.role === "compacted" || record.role === "revert" ? `${record.role}:${record.id}` : record.id));

  test("预检压缩的界碑（盘上排在它服务的那句之后、同一毫秒）：回退到那句，界碑留在生效视图里", async () => {
    // 盘上顺序 = 落盘顺序：回显先落、界碑后落；界碑的时间戳盖的是回显的那一毫秒
    // （compactionBoundaryTimestamp），渲染靠「同刻界碑排前」画在那句上方。
    // 摘要不含那句，回退之后仍然成立——pi 本子里界碑也排在那句之前。
    await seedLog(ID, [
      ...turnBlock(0, 0),
      ...at(turnBlock(1, 0).slice(0, 1), 5000),
      boundary("c1", 5000),
      ...turnBlock(1, 0).slice(1),
      ...turnBlock(2, 0),
      revertTo("u1"),
    ]);
    const detail = await store.load(ID);
    assert.deepEqual(shape(detail?.transcript ?? []), ["u0", "a0", "compacted:c1", "revert:r-u1"]);
  });

  test("轮内压缩（界碑晚于那句）在被撤范围里：随被撤消息一起折掉", async () => {
    await seedLog(ID, [
      ...turnBlock(0, 0),
      ...at(turnBlock(1, 0).slice(0, 1), 5000),
      ...turnBlock(1, 0).slice(1),
      boundary("c1", 7000),
      ...turnBlock(2, 0),
      revertTo("u1"),
    ]);
    const detail = await store.load(ID);
    assert.deepEqual(shape(detail?.transcript ?? []), ["u0", "a0", "revert:r-u1"]);
  });

  test("回退到更早的消息：界碑一并折掉（它摘要的范围里有被撤的内容）", async () => {
    await seedLog(ID, [
      ...turnBlock(0, 0),
      ...at(turnBlock(1, 0).slice(0, 1), 5000),
      boundary("c1", 5000),
      ...turnBlock(1, 0).slice(1),
      revertTo("u0"),
    ]);
    const detail = await store.load(ID);
    assert.deepEqual(shape(detail?.transcript ?? []), ["revert:r-u0"]);
  });

  test("回退到界碑之后的消息：界碑照旧留在原位（折叠规则不变）", async () => {
    await seedLog(ID, [
      ...turnBlock(0, 0),
      ...at(turnBlock(1, 0).slice(0, 1), 5000),
      boundary("c1", 5000),
      ...turnBlock(1, 0).slice(1),
      ...turnBlock(2, 0),
      revertTo("u2"),
    ]);
    const detail = await store.load(ID);
    assert.deepEqual(shape(detail?.transcript ?? []), ["u0", "a0", "u1", "compacted:c1", "a1", "revert:r-u2"]);
  });

  test("回退、重发、再回退：先前留下的界碑还在，重发的那轮被第二次回退折掉", async () => {
    await seedLog(ID, [
      ...turnBlock(0, 0),
      ...at(turnBlock(1, 0).slice(0, 1), 5000),
      boundary("c1", 5000),
      ...turnBlock(1, 0).slice(1),
      revertTo("u1"),
      ...at(turnBlock(3, 0), 20_000),
      revertTo("u3"),
    ]);
    const detail = await store.load(ID);
    assert.deepEqual(shape(detail?.transcript ?? []), ["u0", "a0", "compacted:c1", "revert:r-u1", "revert:r-u3"]);
  });

  test("分页窗口也带着留下的界碑：compactionsBefore 数的是生效视图里的", async () => {
    await seedLog(ID, [
      ...turnBlock(0, 0),
      ...at(turnBlock(1, 0).slice(0, 1), 5000),
      boundary("c1", 5000),
      ...turnBlock(1, 0).slice(1),
      ...turnBlock(2, 0),
      revertTo("u1"),
    ]);
    const window = await store.loadWindow(ID, 2);
    // 尾窗 2 条（切点对齐轮边界后仍只装得下界碑桩这一侧）：界碑与界碑桩都在窗里
    assert.equal(window?.window.total, 4);
    assert.deepEqual(shape(window?.transcript ?? []).filter((id) => id.startsWith("compacted") || id.startsWith("revert")), ["compacted:c1", "revert:r-u1"]);
  });
});

describe("onMetaWritten 钩子（共享上传据此当场删副本）", () => {
  test("标题、归档、迁移工作区、记录带的 updatedAt：每次 meta 落盘之后都报一次，报的时候内存索引已是新值", async () => {
    const seen: [string, boolean | undefined, string | null | undefined][] = [];
    const hooked: SessionStore = new SessionStore(join(dir, "hooked"), undefined, undefined, {
      onMetaWritten: (id) => seen.push([id, hooked.indexedMeta(id)?.archived, hooked.indexedMeta(id)?.workspaceId]),
    });
    await hooked.ensureSession(meta());
    await hooked.record(ID, userItem("hi"));
    await hooked.setArchived(ID, true);
    await hooked.relocate(ID, "0b0b0b0b-0000-4000-8000-000000000002", "/repo/other");
    assert.deepEqual(seen.at(-2), [ID, true, null]);
    assert.deepEqual(seen.at(-1), [ID, true, "0b0b0b0b-0000-4000-8000-000000000002"]);
    assert.ok(seen.length >= 4, JSON.stringify(seen));
    assert.equal(hooked.indexedMeta(OTHER), undefined);
  });
});
