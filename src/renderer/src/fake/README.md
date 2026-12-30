# 浏览器假后端

真 renderer 跑在普通 Chrome 里，`window.orbita` 换成按录像回放、按剧本演的假后端。
用来看界面、截图、对拍，不用起 Electron、不连任何模型。生产构建（`electron-vite build`）不含这里的任何代码。

## 跑起来（Mac）

```sh
bun run dev:fake
```

打开 <http://localhost:5390/fake.html?scenario=kettu>。

URL 参数：

| 参数       | 取值                                           | 缺省       |
| ---------- | ---------------------------------------------- | ---------- |
| `scenario` | `scenarios/` 下的文件名                         | `kettu`    |
| `lang`     | `zh` / `en`                                    | 跟录像设置 |
| `theme`    | `light` / `graphite` / `black` / `system`，`dark` = `graphite` | 跟录像设置 |
| `clock`    | `now`：时间平移到「刚刚」；`recorded`：原样     | `now`      |
| `platform` | `darwin` / `win32` / `linux`                   | 录像里的   |

### 书架场景

打开 <http://localhost:5390/fake.html?scenario=shelf&count=12&lang=zh&theme=light&platform=darwin>。

`count` 取 `4` / `8` / `12` / `30` / `35`，是同一份录像里挑出来的会话数：12 条覆盖等你、出错、在跑、未读、普通，
三个工作区各一种颜色；30 / 35 再加历史会话，看三档书脊宽度和「+N」。不带 `count` 就是全部 35 条。
点开一条会话就是一张卡，书架在窗口最右边：点书脊翻页，Shift + 滚轮一本本往后翻，指着书脊停一下看小卡。
书架顺序只在这次页面里记，刷新就回到最近使用的顺序。

静态包：`bun run build:fake`，产物在 `out-fake/`，任意静态服务器打开 `out-fake/fake.html`。

控制台里 `__fakeBridge.unimplemented` 是这次会话里碰到的没实现的方法（每个只警告一次，调用 reject，
界面照真实例出错时的样子走），`__fakeBridge.unmatched` 是有录像但参数没录到的调用。

## 文件

- `install.ts`：按 URL 选场景、平移时间、装 `window.orbita`。必须在 `../api.ts` 之前执行，`main.ts` 先引它再引 `../main.tsx`。
- `bridge.ts`：假 `window.orbita`。手写的：agent、session、settings、工作区、服务商、右栏记忆、窗口；其余按录像回放，都没有就走兜底。
- `live.ts`：发一句话后的罐头回复编成 agent 事件流（流式思考 / 正文 / 工具调用 / 计划等确认）。
- `scenario.ts`：场景类型、URL 参数、录像 → 场景、时间平移、按参数配调用。
- `recordings/*.json`：从真实例录下转出来的数据，可以手改；`common.json` 是与场景无关的服务商目录、插件清单。
- `scenarios/*.ts`：一个文件一个场景。

## 加一个场景

在 `scenarios/` 放一个 `<id>.ts`，默认导出一个 `FakeScenario`（类型在 `scenario.ts`），打开 `?scenario=<id>`。
有录像就 `scenarioFromRecording("<id>", recording("<id>"), recording("common"), { reply })`，照 `kettu.ts`；
手写数据就直接按类型写，工作区可以带 `color`。

## 重录夹具

1. 起一个有数据的开发实例（例如种子层），带 `--remote-debugging-port`。
2. 录：`node scripts/fake-bridge-record.mjs --cdp <CDP 端口> --dev <dev 端口> --out rec.jsonl`。它会强制刷新页面一次，从头录。
3. 在实例里把要的状态点出来（在跑的一轮、等确认的计划……），到了就插书签：
   `node scripts/fake-bridge-record.mjs --cdp … --dev … --mark state:<名字>`。第一个 `state:` 书签就是场景的「此刻」。
4. 再刷新一次页面，把每条会话点开一遍（让 `session.load` 等都录到），Ctrl+C 停录。
   点开会清掉「未读」；要保住书签那一刻的未读 / 等你，转的时候加 `--meta-at-snapshot`（会话 meta 取书签之后第一次 `session.list`）。
   分几趟点的录像可以直接首尾拼成一个文件再转。
5. 转：

   ```sh
   node scripts/fake-bridge-fixtures.mjs rec.jsonl src/renderer/src/fake/recordings/<id>.json \
     --common src/renderer/src/fake/recordings/common.json \
     --rewrite "<实例数据目录>=/Users/alex/Library/Application Support/Orbita" \
     --rewrite "<实例 HOME>=/Users/alex"
   ```

   `--rewrite` 把本机路径、本地 mock 地址换成看着正常的值；转完 grep 一下没有本机路径再提交。

## 和真实例不一样的地方

- 没有：窗口按钮的真实行为、托盘、终端、内置浏览器、文件拖进来的本地路径、docx 导出、更新、通知声音。点到这些会走兜底（报错或空）。
- 思考档位条的对齐，真实例里也只存在于亲历过那一轮的窗口；假后端打开时等于一个新窗口，和真实例新开的窗口一样。
- 「等你」：真实例新开的窗口要点开那条会话才知道它在等你；假后端开机时把等你的会话最后一轮回放一遍，
  所以侧栏、首页、书架一打开就是对的（出错、未读本来就在会话 meta 里）。
