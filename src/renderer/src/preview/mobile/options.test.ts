import assert from "node:assert/strict";
import test from "node:test";
import { allSessions, mobileChat, mobileList, MOBILE_PAGE } from "./fixture.ts";
import {
  MOBILE_DEVICES,
  isFoldable,
  isInnerScreen,
  parseMobileOptions,
  screensOf,
} from "./options.ts";

test("没有 surface=mobile 就不是手机设计稿；写错的参数退回确定的画面", () => {
  assert.equal(parseMobileOptions("?scene=full"), null);
  const fallback = parseMobileOptions("?surface=mobile&screen=nope&scene=nope&device=nope&theme=graphite&lang=nope");
  assert.deepEqual(fallback, {
    screen: "list",
    sheetOf: "list",
    scene: "typical",
    pairState: "empty",
    chatState: "typical",
    device: "android",
    fold: "both",
    theme: "light",
    language: "zh",
    compare: false,
    tall: false,
    offline: false,
    open: null,
  });
  const chat = parseMobileOptions("?surface=mobile&screen=chat&state=reply-running&device=ipad&theme=black&compare=desktop");
  assert.equal(chat?.chatState, "reply-running");
  assert.equal(chat?.device, "ipad");
  assert.equal(chat?.theme, "black");
  assert.equal(chat?.compare, true);
  assert.equal(parseMobileOptions("?surface=mobile&screen=pair&state=expired")?.pairState, "expired");
});

test("折叠屏：外屏、内屏各自一块，fold 决定画哪一块；直板与 iPad 不受 fold 影响", () => {
  // 解析：写错的 fold 退回 both
  assert.equal(parseMobileOptions("?surface=mobile&device=wide&fold=in")?.fold, "in");
  assert.equal(parseMobileOptions("?surface=mobile&device=wide&fold=nope")?.fold, "both");

  const [wideOut, wideIn] = screensOf("wide", "both");
  const [foldOut, foldIn] = screensOf("fold", "both");
  const android = screensOf("android", "both")[0];
  const ipad = screensOf("ipad", "both")[0];
  assert.ok(wideOut !== undefined && wideIn !== undefined && foldOut !== undefined && foldIn !== undefined);
  assert.ok(android !== undefined && ipad !== undefined);
  // 华为官方开发者文档给的 vp（向下取整）：折叠态 459×672、展开态 939×664
  assert.deepEqual(wideOut, { width: 459, height: 672 });
  assert.deepEqual(wideIn, { width: 939, height: 664 });
  // 阔折叠外屏比直板宽、矮；内屏是横窗
  assert.ok(wideOut.width > android.width && wideOut.height < android.height);
  assert.ok(wideIn.width > wideIn.height);
  // 大折叠：外屏是窄长条（比 412 的安卓还窄）；内屏近方、竖向持握时略高于宽（官方比例 4:3.69）
  assert.ok(foldOut.width < android.width && foldOut.height > foldOut.width);
  assert.ok(Math.abs(foldIn.width / foldIn.height - 1) < 0.15 && foldIn.height > foldIn.width);

  assert.deepEqual(screensOf("wide", "both"), [wideOut, wideIn]);
  assert.deepEqual(screensOf("wide", "out"), [wideOut]);
  assert.deepEqual(screensOf("wide", "in"), [wideIn]);
  assert.deepEqual(screensOf("fold", "in"), [foldIn]);
  assert.deepEqual(screensOf("android", "in"), [android]);
  assert.deepEqual(screensOf("ipad", "out"), [ipad]);
  assert.deepEqual(isInnerScreen("wide", 1), true);
  assert.deepEqual(isInnerScreen("wide", 0), false);
  assert.deepEqual(isInnerScreen("ipad", 0), false);

  // 唯一的横窗是阔折叠内屏；大折叠内屏近方（略高于宽），其余全是纵向
  for (const device of MOBILE_DEVICES) {
    for (const [index, size] of screensOf(device, "both").entries()) {
      assert.equal(size.width > size.height, device === "wide" && index === 1, `${device}#${index}`);
    }
  }
  // 只有两台折叠屏有内外屏
  for (const device of MOBILE_DEVICES) assert.equal(isFoldable(device), device === "fold" || device === "wide");
  // 分栏线（宽 ≥ 720，与 mobile.css 的容器查询同一条）：命中的只有 iPad 与两块内屏，外屏与直板都是单栏
  const split = MOBILE_DEVICES.flatMap((device) =>
    screensOf(device, "both").map((size, index) => (size.width >= 720 ? `${device}#${index}` : null)).filter((id) => id !== null),
  );
  assert.deepEqual(split.sort(), ["fold#1", "ipad#0", "wide#1"].sort());
  // 横窗线（宽高比 ≥ 1.25，与 mobile.css 同一条）：只有阔折叠内屏
  const landscape = MOBILE_DEVICES.flatMap((device) =>
    screensOf(device, "both").map((size, index) => (size.width / size.height >= 1.25 ? `${device}#${index}` : null)).filter((id) => id !== null),
  );
  assert.deepEqual(landscape, ["wide#1"]);
  // 矮屏线（高 < 720）：阔折叠的两块屏都命中——外屏（672）因此顶栏收紧；内屏（664）本来就走横窗规则，
  // 两条叠在一起取值一致（顶栏都是触控高度本身），不会互相打架
  const short = MOBILE_DEVICES.flatMap((device) =>
    screensOf(device, "both").map((size, index) => (size.height < 720 ? `${device}#${index}` : null)).filter((id) => id !== null),
  );
  assert.deepEqual(short.sort(), ["wide#0", "wide#1"].sort());
});

test("满载按真实量级：12 个工作区、1973 条根会话、orbita 一晚十几件在跑", () => {
  const full = mobileList("full");
  assert.equal(full.workspaces.length, 12);
  const total = full.workspaces.reduce((sum, ws) => sum + ws.total, 0) + full.looseTotal;
  assert.equal(total, 1973);
  const orbita = full.workspaces.find((ws) => ws.id === "ws-orbita");
  assert.ok((orbita?.sessions.filter((item) => item.state === "running").length ?? 0) >= 12);
  assert.ok(allSessions(full).some((item) => item.subRunning >= 40));
  // 每个工作区第一页至少一页，更早的靠「更早的 N 条」
  for (const ws of full.workspaces) assert.ok(ws.sessions.length >= MOBILE_PAGE && ws.total > ws.sessions.length);
  assert.deepEqual(mobileList("empty").workspaces, []);
});

test("对话稿：满载在跑、读尾部（总条数多于拉到的）；计划稿在等你", () => {
  const full = mobileChat("full");
  assert.equal(full.session.state, "running");
  assert.ok(full.total > full.entries.length);
  assert.equal(full.entries.at(-1)?.kind, "live");
  assert.equal(mobileChat("waiting").session.state, "waiting");
});
