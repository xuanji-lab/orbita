import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { composeQuotedMessage, parseQuotedMessage, QUOTE_MAX_CHARS, type TextQuote } from "../../../../shared/quote.ts";
import {
  admitQuotes,
  BASKET_MAX,
  cardsAt,
  composerQuoteOf,
  composerQuotesSent,
  createQuoteBasket,
  destinationFor,
  enterOnCard,
  keyCarrier,
  localSource,
  noteComposerQuote,
  originFields,
  ownDestination,
  placeWaiting,
  readBasket,
  removeComposerQuote,
  touchQuote,
  waitingQuotes,
  type BasketStorage,
  type PendingQuote,
  type QuoteDestination,
  type QuoteTouches,
} from "./quote-basket.ts";

function memoryStorage(): BasketStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

function counter(): () => string {
  let n = 0;
  return () => `pq_${(n += 1)}`;
}

const MINE = localSource("s-mine");
const OTHER = localSource("s-other");
const TEAMMATE = "cloud:gpubox/ws-0123456789ab/0f8fad5b-d9cb-469f-a165-70867728950e";
const sam = { ref: TEAMMATE, owner: "Sam Lee", title: "确认最近邻" };

const quote = (text: string, extra: Partial<TextQuote> = {}): TextQuote => ({
  text,
  messageId: `m-${text}`,
  role: "assistant",
  turn: 2,
  context: { before: "前文", after: "后文" },
  ...extra,
});

/** 一个能收引用的输入框：把收下的记下来，按 admitQuotes 准入 */
function composer(sessionId: string | null, title = "主区的对话"): { destination: QuoteDestination; quotes: TextQuote[] } {
  const box: { destination: QuoteDestination; quotes: TextQuote[] } = { destination: { kind: "refused", why: "" }, quotes: [] };
  box.destination = {
    kind: "ready",
    key: `view:${sessionId ?? "home"}`,
    sessionId,
    title,
    add: (incoming) => {
      const { added } = admitQuotes(box.quotes, incoming);
      box.quotes = [...box.quotes, ...added];
      return added.flatMap((item) => (item.pending === undefined ? [] : [item.pending]));
    },
  };
  return box;
}

describe("待用的引用卡：攒、写一句、删", () => {
  test("跨会话攒好几张；同一出处同一段不重复加；每张一个 id，挂在它划选的那一格", () => {
    const basket = createQuoteBasket(memoryStorage(), counter());
    assert.equal(basket.add({ source: MINE, sourceTitle: "我的", entryKey: "m-a:0", quote: quote("a") }), "pq_1");
    assert.equal(basket.add({ source: TEAMMATE, sourceTitle: sam.title, entryKey: "m-b:0", quote: quote("b", { session: sam }) }), "pq_2");
    assert.equal(basket.add({ source: MINE, sourceTitle: "我的", entryKey: "m-a:0", quote: quote("a") }), null);
    assert.equal(basket.add({ source: OTHER, sourceTitle: "另一条", entryKey: "m-a:0", quote: quote("a") }), "pq_3");
    assert.equal(basket.get().length, 3);
    assert.deepEqual(cardsAt(basket.get(), MINE, "m-a:0").map((item) => item.id), ["pq_1"]);
    assert.deepEqual(cardsAt(basket.get(), MINE, "m-b:0"), []);
    assert.deepEqual(cardsAt(basket.get(), null, "m-a:0"), []);
  });

  test("一张一张删；写的那一行截到上限", () => {
    const basket = createQuoteBasket(memoryStorage(), counter());
    basket.add({ source: MINE, sourceTitle: "我的", entryKey: "k", quote: quote("a") });
    basket.add({ source: MINE, sourceTitle: "我的", entryKey: "k", quote: quote("b") });
    basket.setNote("pq_1", "问".repeat(800));
    assert.equal(Array.from(basket.get()[0]?.note ?? "").length, 500);
    basket.remove("pq_1");
    assert.deepEqual(basket.get().map((item) => item.id), ["pq_2"]);
  });

  test(`攒到 ${BASKET_MAX} 张就不再收`, () => {
    const basket = createQuoteBasket(memoryStorage(), counter());
    for (let i = 0; i < BASKET_MAX; i += 1) basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote(`q${i}`) });
    assert.equal(basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("one-more") }), null);
  });

  test("只存在这台电脑的存储里，重启后还在；坏数据当没有", () => {
    const storage = memoryStorage();
    const first = createQuoteBasket(storage, counter());
    first.add({ source: TEAMMATE, sourceTitle: sam.title, entryKey: "k", quote: quote("b", { session: sam }) });
    first.setNote("pq_1", "这个阈值合适吗");
    const again = createQuoteBasket(storage, counter());
    assert.equal(again.get().length, 1);
    assert.equal(again.get()[0]?.note, "这个阈值合适吗");
    assert.deepEqual(again.get()[0]?.quote.session, sam);
    storage.data.set([...storage.data.keys()][0] as string, "{坏的");
    assert.deepEqual(readBasket(storage), []);
    storage.data.set([...storage.data.keys()][0] as string, JSON.stringify([{ id: 1 }, null, "x"]));
    assert.deepEqual(readBasket(storage), []);
  });

  test("放进输入框之后卡还在（标着放进了哪里）；重启时一律退回待用——输入框不落盘", () => {
    const storage = memoryStorage();
    const basket = createQuoteBasket(storage, counter());
    basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("a") });
    basket.place(["pq_1"], { key: "view:s-mine", title: "我的" });
    assert.deepEqual(basket.get()[0]?.placedIn, { key: "view:s-mine", title: "我的" });
    assert.equal(waitingQuotes(basket.get()).length, 0);
    assert.equal(createQuoteBasket(storage, counter()).get()[0]?.placedIn, null);
  });

  test("存下的卡从不带「放进了哪里」：存储里的 placedIn 一律是 null", () => {
    const storage = memoryStorage();
    const basket = createQuoteBasket(storage, counter());
    basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("a") });
    basket.place(["pq_1"], { key: "view:s-mine", title: "我的" });
    basket.setNote("pq_1", "改了一句，又存了一次");
    const stored: unknown = JSON.parse([...storage.data.values()][0] ?? "null");
    assert.ok(Array.isArray(stored));
    assert.deepEqual(stored.map((item: unknown) => Reflect.get(item as object, "placedIn")), [null]);
  });

  test("读回时存储里带着 placedIn 的卡也是待用", () => {
    const storage = memoryStorage();
    createQuoteBasket(storage, counter()).add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("a") });
    const key = [...storage.data.keys()][0] as string;
    const stored = JSON.parse(storage.data.get(key) ?? "[]") as Record<string, unknown>[];
    storage.data.set(key, JSON.stringify(stored.map((item) => ({ ...item, placedIn: { key: "view:s-mine", title: "我的" } }))));
    assert.equal(readBasket(storage)[0]?.placedIn, null);
    assert.equal(waitingQuotes(createQuoteBasket(storage, counter()).get()).length, 1);
  });

  test("形状不对的卡（quote 不是引用、note 不是字符串、at 不是数字）丢掉，其余照常读回", () => {
    const storage = memoryStorage();
    createQuoteBasket(storage, counter()).add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("a") });
    const key = [...storage.data.keys()][0] as string;
    const good = (JSON.parse(storage.data.get(key) ?? "[]") as Record<string, unknown>[])[0] as Record<string, unknown>;
    const broken = [
      { ...good, id: "bad-quote", quote: { text: "", messageId: "m", role: "assistant" } },
      { ...good, id: "bad-role", quote: { text: "x", messageId: "m", role: "system" } },
      { ...good, id: "bad-note", note: 3 },
      { ...good, id: "bad-at", at: "昨天" },
    ];
    storage.data.set(key, JSON.stringify([...broken, good]));
    assert.deepEqual(readBasket(storage).map((item) => item.id), ["pq_1"]);
  });

  test("订阅者在每次变动时被叫到", () => {
    const basket = createQuoteBasket(memoryStorage(), counter());
    let calls = 0;
    const off = basket.subscribe(() => (calls += 1));
    basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("a") });
    basket.setNote("pq_1", "x");
    off();
    basket.remove("pq_1");
    assert.equal(calls, 2);
  });
});

describe("放进哪个输入框", () => {
  const why = { remote: (host: string | null) => (host === null ? "在互联电脑上" : `在 ${host} 上`), noModel: "没模型" };
  const add = () => [];
  const view = { remote: null, hideComposer: false, readOnly: false, hasModel: true, sessionId: "s-mine", title: "我的" };
  const main: QuoteDestination = { kind: "ready", key: "main:s-main", sessionId: "s-main", title: "主区", add };

  test("看的是我自己能写的会话：就是它", () => {
    const own = ownDestination(view, add, why);
    assert.equal(own?.kind, "ready");
    const chosen = destinationFor(own, main, "无");
    assert.equal(chosen.kind === "ready" ? chosen.title : null, "我的");
  });

  test("看的是只读的（队友会话的阅读视图、旧的只读会话）：放进主区的对话", () => {
    for (const readOnlyView of [{ ...view, hideComposer: true }, { ...view, readOnly: true }, { ...view, remote: { host: "gpubox" }, hideComposer: true }]) {
      const chosen = destinationFor(ownDestination(readOnlyView, add, why), main, "无");
      assert.equal(chosen.kind === "ready" ? chosen.title : null, "主区");
    }
    const refused: QuoteDestination = { kind: "refused", why: "主区开着 gpubox 上的会话" };
    assert.deepEqual(destinationFor(ownDestination({ ...view, hideComposer: true }, add, why), refused, "无"), refused);
    assert.deepEqual(destinationFor(null, null, "主区没有可以写的对话"), { kind: "refused", why: "主区没有可以写的对话" });
  });

  test("看的是我在互联电脑上的会话：那里的输入框还收不了，说为什么；没配模型也说", () => {
    assert.deepEqual(ownDestination({ ...view, remote: { host: "gpubox" } }, add, why), { kind: "refused", why: "在 gpubox 上" });
    assert.deepEqual(ownDestination({ ...view, remote: { host: null } }, add, why), { kind: "refused", why: "在互联电脑上" });
    assert.deepEqual(ownDestination({ ...view, hasModel: false }, add, why), { kind: "refused", why: "没模型" });
  });
});

describe("按下那一键：所有待用的卡放到输入框上方，什么都不发", () => {
  function filled() {
    const basket = createQuoteBasket(memoryStorage(), counter());
    basket.add({ source: MINE, sourceTitle: "我的", entryKey: "k", quote: quote("自己的") });
    basket.add({ source: OTHER, sourceTitle: "数据清洗", entryKey: "k", quote: quote("另一条的", { role: "user", turn: 1 }) });
    basket.add({ source: TEAMMATE, sourceTitle: sam.title, entryKey: "k", quote: quote("队友的", { turn: 3, session: sam }) });
    basket.setNote("pq_3", "  这个阈值合适吗  ");
    return basket;
  }

  test("三张都进输入框，带着各自的出处与那一行；卡标成已放进", () => {
    const basket = filled();
    const box = composer("s-mine");
    assert.equal(placeWaiting(basket, box.destination), 3);
    assert.equal(box.quotes.length, 3);
    assert.deepEqual(box.quotes.map((item) => item.pending), ["pq_1", "pq_2", "pq_3"]);
    assert.equal(waitingQuotes(basket.get()).length, 0);
    assert.ok(basket.get().every((item) => item.placedIn?.key === "view:s-mine" && item.placedIn.title === "主区的对话"));
    // 再按一次：没有待用的了，不重复放
    assert.equal(placeWaiting(basket, box.destination), 0);
    assert.equal(box.quotes.length, 3);
  });

  test("输入框没收下的卡（已经在里面的同一段）留在待用，不标成已放进", () => {
    const basket = filled();
    const box = composer("s-mine");
    box.quotes = [composerQuoteOf(basket.get()[1] as PendingQuote, "s-mine")];
    assert.equal(placeWaiting(basket, box.destination), 2);
    assert.deepEqual(box.quotes.slice(1).map((item) => item.pending), ["pq_1", "pq_3"]);
    assert.deepEqual(waitingQuotes(basket.get()).map((item) => item.id), ["pq_2"]);
    assert.equal(basket.get()[1]?.placedIn, null);
  });

  test("放不进去的目的地：一张也不动", () => {
    const basket = filled();
    assert.equal(placeWaiting(basket, { kind: "refused", why: "x" }), 0);
    assert.equal(waitingQuotes(basket.get()).length, 3);
  });

  test("出自这条对话本身的是平常的引用（还能跳回原文）；出自我别的对话的带 task；队友的带 session", () => {
    const basket = filled();
    const [own, other, theirs] = basket.get().map((item) => composerQuoteOf(item, "s-mine"));
    assert.equal(own?.messageId, "m-自己的");
    assert.equal(own?.task, undefined);
    assert.deepEqual(other?.task, { id: "s-other", title: "数据清洗" });
    assert.equal(other?.messageId, "");
    assert.deepEqual(theirs?.session, sam);
    assert.equal(theirs?.task, undefined);
    assert.equal(theirs?.note, "这个阈值合适吗");
    assert.equal(own?.note, undefined, "空的那一行不带");
    assert.equal(own?.context, undefined, "前后文只给卡定位用，不进输入框");
  });

  test("首页（还没有会话）也能收：本机的卡都按「另一条对话」带上 task", () => {
    const basket = filled();
    const quoteOf = composerQuoteOf(basket.get()[0] as PendingQuote, null);
    assert.deepEqual(quoteOf.task, { id: "s-mine", title: "我的" });
  });

  test("只有一张待用时，在它那一行按 Enter 直接放进去；两张以上 Enter 不动", () => {
    const one = createQuoteBasket(memoryStorage(), counter());
    one.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("a") });
    const box = composer("s-mine");
    assert.equal(enterOnCard(one, box.destination), true);
    assert.equal(box.quotes.length, 1);
    const two = filled();
    const other = composer("s-mine");
    assert.equal(enterOnCard(two, other.destination), false);
    assert.equal(other.quotes.length, 0);
    assert.equal(enterOnCard(one, box.destination), false, "那一张已经放进去了");
  });

  test("准入逐条算上前面已收下的：重复的跳过，超总字数的不收并报出来", () => {
    const long = (n: string): TextQuote => ({ text: n.repeat(QUOTE_MAX_CHARS), messageId: n, role: "user" });
    const result = admitQuotes([], [long("a"), long("a"), ...["b", "c", "d", "e", "f", "g", "h", "i", "j", "k"].map(long)]);
    assert.equal(result.added.length, 10);
    assert.equal(result.tooLong, true);
  });
});

describe("输入框里：拿掉一条、改一句、发出去", () => {
  test("拿掉从卡来的那条：卡回到待用；改那一行只改那一条；清空就不带 note", () => {
    const basket = createQuoteBasket(memoryStorage(), counter());
    basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("a") });
    basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("b") });
    const box = composer("s-mine");
    placeWaiting(basket, box.destination);
    const noted = noteComposerQuote(basket, box.quotes, 1, "为什么");
    assert.equal(noted[1]?.note, "为什么");
    assert.equal(noted[0]?.note, undefined);
    assert.equal("note" in (noteComposerQuote(basket, noted, 1, "")[1] ?? {}), false);
    const left = removeComposerQuote(basket, noteComposerQuote(basket, noted, 0, "改过的"), 0);
    assert.deepEqual(left.map((item) => item.pending), ["pq_2"]);
    assert.deepEqual(waitingQuotes(basket.get()).map((item) => item.id), ["pq_1"]);
    assert.equal(basket.get()[0]?.note, "改过的", "在输入框里改过的那一行跟着回到卡上");
  });

  test("在输入框那一行改的话当刻写回它的卡：重启后卡回到待用，带着改过的那句", () => {
    const storage = memoryStorage();
    const basket = createQuoteBasket(storage, counter());
    for (const text of ["a", "b", "c"]) basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote(text) });
    const box = composer("s-mine");
    placeWaiting(basket, box.destination);
    box.quotes = noteComposerQuote(basket, box.quotes, 2, "这句话的依据在哪？");
    assert.equal(basket.get()[2]?.note, "这句话的依据在哪？");
    assert.equal(basket.get()[2]?.placedIn?.key, "view:s-mine", "写回不改它已放进的状态");
    const again = createQuoteBasket(storage, counter());
    assert.deepEqual(waitingQuotes(again.get()).map((item) => [item.id, item.note]), [
      ["pq_1", ""],
      ["pq_2", ""],
      ["pq_3", "这句话的依据在哪？"],
    ]);
    const removed = removeComposerQuote(basket, box.quotes, 2);
    assert.equal(removed.length, 2);
    assert.equal(basket.get()[2]?.note, "这句话的依据在哪？");
    assert.equal(basket.get()[2]?.placedIn, null);
  });

  test("不是从卡来的引用：改那一行不动任何卡", () => {
    const basket = createQuoteBasket(memoryStorage(), counter());
    basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("a") });
    const edited = noteComposerQuote(basket, [quote("手放的")], 0, "x");
    assert.equal(edited[0]?.note, "x");
    assert.equal(basket.get()[0]?.note, "");
  });

  test("发出去之后那几张卡用完，别的卡还在", () => {
    const basket = createQuoteBasket(memoryStorage(), counter());
    basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("a") });
    const box = composer("s-mine");
    placeWaiting(basket, box.destination);
    basket.add({ source: MINE, sourceTitle: "", entryKey: "k", quote: quote("later") });
    composerQuotesSent(basket, [...box.quotes, quote("没来自卡的")]);
    assert.deepEqual(basket.get().map((item) => item.id), ["pq_2"]);
  });
});

describe("智能体收到的：每条引用带原文、我写的那一行、出处", () => {
  test("队友会话里的一段：谁的、哪条、第几轮、谁说的，与已有的队友引用块同形，外加 note", () => {
    const basket = createQuoteBasket(memoryStorage(), counter());
    basket.add({
      source: TEAMMATE,
      sourceTitle: sam.title,
      entryKey: "r-7:0",
      quote: { text: "建议用 1% 分位作阈值", messageId: "r-7", role: "assistant", turn: 3, ...originFields({ ...sam, mine: false }) },
    });
    basket.setNote("pq_1", "这个阈值在我们的数据上合适吗");
    basket.add({ source: localSource("s-main"), sourceTitle: "主区", entryKey: "u-1", quote: { text: "先跑小样本", messageId: "u-1", role: "user", turn: 1 } });
    const box = composer("s-main");
    placeWaiting(basket, box.destination);
    const message = composeQuotedMessage(box.quotes, "两段一起看看");
    assert.equal(
      message,
      `<quoted_context index="1" role="assistant" turn="3" session="${TEAMMATE}" owner="Sam Lee" title="确认最近邻" note="这个阈值在我们的数据上合适吗">\n` +
        "建议用 1% 分位作阈值\n</quoted_context>\n\n" +
        '<quoted_context index="2" role="user" turn="1">\n先跑小样本\n</quoted_context>\n\n两段一起看看',
    );
    const parsed = parseQuotedMessage(message);
    assert.equal(parsed.quotes[0]?.note, "这个阈值在我们的数据上合适吗");
    assert.equal(parsed.quotes[0]?.session?.owner, "Sam Lee");
    assert.equal(parsed.text, "两段一起看看");
  });

  test("我自己在互联电脑上的会话写成 task（read_task 读得到），不写成队友的 session", () => {
    assert.deepEqual(originFields({ ...sam, owner: "我", mine: true }), { task: { id: TEAMMATE, title: "确认最近邻" } });
    assert.deepEqual(originFields(null), {});
  });
});

describe("送进输入框的键只挂在正在写的那张引用卡上", () => {
  const card = (id: string, at: number, source = MINE, placed = false): PendingQuote => ({
    id,
    source,
    sourceTitle: "",
    entryKey: "k",
    quote: quote(id),
    note: "",
    at,
    placedIn: placed ? { key: "view:s-mine", title: "我的" } : null,
  });
  const none: QuoteTouches = new Map();
  const five = [card("pq_1", 10), card("pq_2", 20), card("pq_3", 30), card("pq_4", 40), card("pq_5", 50)];

  test("焦点挪到哪张，键就跟到哪张；一次只有一张", () => {
    let touches = touchQuote(none, MINE, "pq_3");
    assert.equal(keyCarrier(touches, MINE, five), "pq_3");
    touches = touchQuote(touches, MINE, "pq_5");
    assert.equal(keyCarrier(touches, MINE, five), "pq_5");
    touches = touchQuote(touches, MINE, "pq_1");
    assert.equal(keyCarrier(touches, MINE, five), "pq_1");
    touches = touchQuote(touches, MINE, "pq_3");
    assert.equal(keyCarrier(touches, MINE, five), "pq_3");
  });

  test("还没有哪张拿到过焦点：挂在最后加进来的那张，不按传进来的顺序", () => {
    assert.equal(keyCarrier(none, MINE, five), "pq_5");
    assert.equal(keyCarrier(none, MINE, [card("pq_9", 90), card("pq_2", 20), card("pq_4", 40)]), "pq_9");
  });

  test("挂着键的那张删掉：落到之前碰过的上一张；碰过的都删了就落到最后加进来的那张", () => {
    const touches = touchQuote(touchQuote(none, MINE, "pq_3"), MINE, "pq_5");
    const withoutFifth = five.filter((item) => item.id !== "pq_5");
    assert.equal(keyCarrier(touches, MINE, withoutFifth), "pq_3");
    const withoutBoth = withoutFifth.filter((item) => item.id !== "pq_3");
    assert.equal(keyCarrier(touches, MINE, withoutBoth), "pq_4");
  });

  test("放进过输入框的卡不挂键：挂到还待用的那张上", () => {
    const touches = touchQuote(none, MINE, "pq_2");
    const cards = [card("pq_1", 10), card("pq_2", 20, MINE, true), card("pq_3", 30, MINE, true)];
    assert.equal(keyCarrier(touches, MINE, cards), "pq_1");
    assert.equal(keyCarrier(touches, MINE, [card("pq_2", 20, MINE, true)]), null);
  });

  test("只有一张：就挂在它上面；一张都没有：谁也不挂", () => {
    assert.equal(keyCarrier(none, MINE, [card("pq_7", 70)]), "pq_7");
    assert.equal(keyCarrier(touchQuote(none, MINE, "pq_gone"), MINE, [card("pq_7", 70)]), "pq_7");
    assert.equal(keyCarrier(none, MINE, []), null);
  });

  test("两栏各挂各的：这一栏的焦点不动另一栏挂键的那张", () => {
    const mine = [card("pq_1", 10), card("pq_2", 30)];
    const theirs = [card("pq_a", 15, TEAMMATE), card("pq_b", 25, TEAMMATE), card("pq_c", 5, TEAMMATE)];
    const all = [...mine, ...theirs];
    let touches = touchQuote(none, MINE, "pq_1");
    touches = touchQuote(touches, TEAMMATE, "pq_c");
    assert.equal(keyCarrier(touches, MINE, all), "pq_1");
    assert.equal(keyCarrier(touches, TEAMMATE, all), "pq_c");
    touches = touchQuote(touches, MINE, "pq_2");
    assert.equal(keyCarrier(touches, MINE, all), "pq_2");
    assert.equal(keyCarrier(touches, TEAMMATE, all), "pq_c");
    assert.equal(keyCarrier(none, TEAMMATE, all), "pq_b");
  });
});
