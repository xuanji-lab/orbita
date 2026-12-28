# ORBITA

本地优先的 AI 桌面 Agent。单智能体与编排（Beta）共用一套内核和一个窗口，会话与配置都以普通文件存在你自己的电脑上。

![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)

## ORBITA 是什么

ORBITA 是一个开源的桌面端 AI Agent（Electron，macOS / Windows）。agent 内核使用
[pi](https://github.com/earendil-works/pi)（`@earendil-works/pi-coding-agent`，精确锁版本），不自写 agent 循环。

- **本地优先**：会话是 JSONL，配置是 JSON，API key 经系统钥匙串加密。没有 Orbita 账号、没有云端同步，应用数据保存在你的电脑上；用互联时，你共享的内容经 ssh 传到团队自己的互联电脑（见「数据放在哪」）。
- **一套内核、一个窗口**：默认是智能体任务；切到编排（Beta）后，由工作区主智能体协调子智能体与会话。
- **代码即真源**：读到什么就是什么，没有「声明了但没接上」的能力。

## 功能

**对话与智能体**

- agent 跑在独立的 utility 进程里：工具输出再大也不卡界面，内核崩溃不带走窗口和没存下的会话
- 工具默认直接运行，不再按三档审批；计划确认、受保护路径、插件安装和电脑使用授权仍保留
- **子会话**：把独立的子任务派给子会话并行处理；子会话有问题、完成或失败时回报给你，也可以先「不打岔」
- **计划、目标与状态卡**：长任务有计划与长期目标；可选状态卡把进度、子会话、运行状态、产物和记忆放在一起
- **会话回退**：回退到某一问，对话和这期间的文件改动一起退回
- **改动审查**：每轮结束有文件卡片，可以看 diff、逐文件撤销
- 回答可带图片、文件产物、插件看板和可交互的 HTML 图；过程收成一行，交付物集中在结尾
- 上下文超长时自动压缩，也可以手动 `/compact`
- **聊天探索**：不属于工作区的聊天，模型只读你给它的文件、用内置浏览器、写进这条聊天自己的文件夹；聊清楚了可以转交给智能体开成任务

**编排（Beta）**

- 侧栏顶部在「聊天探索 / 智能体任务 / 编排」间切换；每个工作区有一位主智能体，可以创建有固定职能的子智能体并指名派活
- 新任务可开独立会话，也可进入主智能体的常驻对话；右栏用树状图、星系图或协作图查看运行状态
- 星系可拖动、缩放与设计；主星、行星形象、元素构成、质量与轨道保存在工作区 `planet/`
- 编排对话支持语音通话：流式听写、逐句合成、打断与静音；需配置听写服务和 ElevenLabs

**互联**

- 团队共用一台互联电脑（能用 ssh 登上、装有 python3 的 Linux 电脑，macOS 还没在真机上验证）：在 设置 › 互联 添加，用一次性邀请码请队友加入；管理员管成员与团队名
- 会话在互联电脑上跑，队友都看得到；可以用那台电脑上的 Claude Code，或你自己的模型服务（目前只支持 Linux 互联电脑，订阅登录的服务用不了）
- 本机工作区或单条会话可以共享成只读副本；队友的会话只能读，不能接着聊；不想传的会话标成「仅本机」
- 评论排在对话旁的页边，可以回复、标完成；文件面板和审查改动能看互联电脑上的文件
- 本机智能体能读队友的会话、在互联电脑上跑命令和读写文件，或把一件活交给那边去跑

**会话与工作区**

- 工作区就是一个项目文件夹；不属于任何项目的会话放在「任务」里
- 每个会话有自己的工作台目录，agent 的草稿、截图和通话录音都放在那里
- 后台会话跑完会响一声，侧栏亮起状态条，右下角铃铛汇总所有未读
- 切回会话会恢复阅读位置；文件、插件、自动化等右栏面板也记得各自的位置
- 任务可批量搬到其他工作区，工作目录跟着换；左下角是近 7 天的 token 用量

**插件、自动化与记忆**

- **插件**：把技能、脚本、工作流与看板卡片装进一个可持续调整的插件；可以和智能体边聊边做，结果看板钉在对话里
- **自动化**：定时或一次性唤醒智能体，结果送回原来的会话或开新会话，运行记录留在自动化详情里
- **记忆**：记住对话里定下的偏好与决定，也能从历史聊天回填；设置 › 记忆库可以查看、修改和删除

**右栏工具**

- **文件**：浏览工作区，文本、图片、PDF、音频和视频直接预览，多标签；也能打开 Word、Excel、PowerPoint 与 LaTeX 项目；「整个工作区」一档按修改时间列出全部文件和出自哪条会话
- **终端**：真正的终端，agent 也能开终端跑命令，你看得见、随时接手
- **内置浏览器**：agent 能打开网页、阅读、点按、截图；与你共享登录状态
- **Skills 与 MCP**：在右栏和设置里管理，按工作区启用
- **辅助对话**：在旁边开另一个会话，主对话不动

**文档、演示与论文**

- **Markdown 文档**：阅读、编辑、源码三种视图，支持 Obsidian 常用语法；可导出 Word、PDF 或 Markdown
- **演示文稿**：智能体可直接做幻灯片、配图与演讲备注，在右栏编辑；可导出 PDF、HTML、PNG 或 PPTX
- **Word / Excel / PowerPoint**：Word 可编辑、加批注与审阅修订；Excel 可改值和公式并撤回；PowerPoint 有大纲预览
- **LaTeX 论文工作台**：源码与 PDF 并排，支持编译、问题定位、双向 SyncTeX、引用补全与核验、文献检索、PDF 批注和改动对照
- **Word 导出**：Markdown / LaTeX 可按内置、项目或学校模板导出 Word

LaTeX 编译需要本机 TeX 环境；Word 导出需要 pandoc 3.10.2 或更新版本。设置 › LaTeX 论文可以检查这些依赖。

**输入框**

- 拖入或粘贴截图、文件、文件夹；图片太大时提示放进文件夹再附加
- 附图在光标处插入「图 N」小签；文件、图片和任务引用落在松手的位置
- 划选对话里的任何一段点「引用」，先在页边攒成卡、写一句想问的话，再一起放进输入框，作为编号引用发出去
- 大段粘贴自动收成胶囊；`/ ` 加空格选用插件、skill / MCP
- 语音听写（StepFun、豆包）

**模型接入**

- 内置 DeepSeek、智谱、Z.AI、Kimi、StepFun、OpenCode Go 等厂商目录，也能填任意 Anthropic / OpenAI 兼容端点
- ChatGPT（Codex）、GitHub Copilot、xAI 等订阅可通过浏览器登录；不用的服务商可以关闭
- 服务商卡片可查询 DeepSeek 余额及智谱 / Z.AI / Kimi / OpenCode Go / StepFun / Claude 订阅额度，并显示重置时间
- API key 经系统钥匙串加密保存，不明文落盘

**迁移（设置 › 迁移）**：把其他 agent 的会话、skills 和 MCP 配置搬过来。

| 来源 | 会话 | Skills | MCP |
|---|---|---|---|
| Proma | 有（含子会话，再次导入会追加新消息） | 有 | 有 |
| Claude Code | 有 | 有 | 有 |
| Kimi Code | 有 | —（用共用目录） | 有 |
| opencode | 有 | — | 有 |
| Codex | 有 | — | 有 |
| 共用 skills 目录 `~/.agents/skills` | — | 有 | — |

只读：勾选来源并点扫描之前什么都不读；页面会列出要读的全部路径；其他应用的文件一律不改。
找不到的数据目录可以手动添加。导进来的 MCP server 默认停用。

**界面**：中英双语；主题有跟随系统、浅色、黛、玄四种。

**设置 › 功能** 可以逐项关掉记忆、自动化、子会话、论文工具、终端、浏览器、互联等，关掉的不占界面、也不进提示词；**设置 › 偏好** 写下回答该怎样呈现，可以按工作区另写一段；智能体任务的每一轮都会把它交给智能体，聊天探索和子会话不带。

## 实验功能

还在打磨、可能会变的功能放在 **设置 › 实验功能**，每个功能单独开关，**默认全部关闭**，每个都附更新日志。

| 功能 | 是什么 |
|---|---|
| 意图系统 | 发消息前召回相关旧对话，右栏可看每一问的入选图谱；需要自行启动本机 intent-lab 服务 |
| 电脑使用 | 仅 Windows：经会话授权后，让智能体在隔离沙箱里操作网页与桌面，支持密码框遮罩与急停 |

## 截图

**单智能体：目标、计划、上下文与对话过程放在同一个工作面里。**

![单智能体工作区：复现 UrbanGPT 的任务、三步计划与右侧进度面板](./resources/screenshots/agent-workspace.webp)

**编排（Beta）：每个工作区有主智能体、固定职能的子智能体，以及随任务生长的会话星系。**

![编排工作区：城市感知课题的主星、三颗子智能体行星与会话轨道](./resources/screenshots/orchestration.webp)

**LaTeX 论文工作台：源码与 PDF 并排，编译状态、问题定位和对话保持在同一屏。**

![LaTeX 论文工作台：左侧源码、右侧编译后的 PDF，对话收在右栏](./resources/screenshots/latex-workbench.webp)

**演示文稿：从一句需求生成可编辑的幻灯片，在右栏排版、预览并导出。**

![演示文稿工作面：左侧对话，右侧五页学术主题幻灯片编辑器](./resources/screenshots/slides.webp)

## 快速开始

### 下载安装包

到 [Releases](../../releases) 下载对应平台的安装包。

**macOS**（只有 Apple Silicon）：安装包是 ad-hoc 签名、未公证。第一次打开被系统拦下时，到「系统设置 › 隐私与安全性」点「仍要打开」，
或者执行：

```bash
xattr -dr com.apple.quarantine /Applications/orbita.app
```

**Windows**（只有 x64）：NSIS 安装器，可以选「仅为我安装」（不需要管理员）或「为所有用户安装」。安装器没有代码签名，
第一次运行会被 SmartScreen 拦一次，点「更多信息 › 仍要运行」。

### 从源码运行

前置：[Bun](https://bun.sh)（仓库锁定 `bun@1.3.6`）。

```bash
git clone https://github.com/xuanji-lab/orbita.git && cd orbita
bun install          # 安装依赖，同时应用 patches/ 里对 pi 的补丁
bun run dev          # 开发模式
```

启动后到 **设置 › 模型服务** 填一家模型厂商的 API key，就可以开始了。

## 数据放在哪

应用自身的状态主要放在系统的应用数据目录：macOS 是 `~/Library/Application Support/orbita/`，Windows 是 `%APPDATA%\orbita\`。

| 路径 | 内容 |
|---|---|
| `sessions/` | 会话元数据、对话记录（JSONL）与附件副本 |
| `pi-sessions/` | pi 的会话记录（续聊时模型读到的上下文） |
| `workbenches/` | 每个会话的工作台目录、通话录音与附件 |
| `settings.json`、`workspaces.json`、`providers.json` | 设置、工作区、模型厂商 |
| `secrets.json` | API key（经系统钥匙串加密） |
| `skills/`、`mcp.json` | skills 目录与 MCP 配置 |
| `automations.json` | 自动化任务与运行记录 |
| `plugins.json`、`plugins/`、`plugin-data/` | 已装插件、工作流与插件数据 |
| `usage-tasks.json` | 近 7 天用量与价格 · 能力图使用的任务账本 |
| `office-backups/`、`docx-backups/` | Office 编辑与回退使用的备份 |
| `remote.json` 与 `remote-` 开头的文件和目录 | 互联：互联电脑、团队、线路的配置，以及从互联电脑同步来的缓存 |
| `local-comments.json`、`kept-comments.json` | 只有你看得到的会话上的评论；你共享出去的会话上的评论在本机另存的一份 |

开发版用隔壁的 `orbita-dev/`，和安装版互不干扰，可以同时开。

工作区里的文档、Office 文件和 `planet/` 星系设计稿留在原工作区；浏览器下载文件放在你设置的下载目录。

ORBITA 自身不做云端同步，也没有 ORBITA 的服务器。对话会发给你配置的模型服务；主动使用网页、文献检索、额度查询、语音或 MCP 时，相应内容会访问对应的第三方服务。

打开互联并添加了互联电脑之后，下面这些内容经 ssh 传到团队自己选定的那台互联电脑上，不经过任何 ORBITA 服务器；能读那台电脑上这些文件的人（包括队友）都读得到：

- 共享出去的工作区和会话：对话记录（含工具调用与结果；图片、读别的会话得到的内容、聊天探索读你附上的文件得到的内容不传），以及这些会话的产出文件（演示、文档、导出的 Word / PDF / PPTX、写出的图片等，单个 20 MB 以内，更大的只传文件名和大小）。归档的照传；标成「仅本机」的会话不传。
- 你写的评论与留言；共享一条会话时，你在它上面写过的私人评论随它一起上传。
- 你在互联电脑上的会话里发的话；拖进这些会话当引用的本机会话（标成「仅本机」的也一样）会传一份对话文字副本，不带图片和附件。
- 本机智能体用互联工具时跑的命令、写进去的文件，以及交给互联电脑去做的任务说明。
- 在互联电脑上用自己的模型服务时，那家服务的 API key 随每一轮发过去，那边的会话由那台电脑直接请求这家模型服务。
- 你的名字、头像和 SSH 公钥，以及你这台设备连那台电脑走的线路与延迟。

在 设置 › 功能 里关掉互联，或者从没添加过互联电脑，Orbita 不连任何互联电脑，上面这些都不会发生；关掉时配置原样留在本机。

## 架构速览

```
src/main/       主进程：窗口、IPC、持久化（agent 不在这里跑）
src/agent/      agent 进程：pi 跑在独立的 utility 进程里
src/renderer/   React 界面
src/shared/     跨进程契约：IPC 通道、请求与响应类型、设置 schema
patches/        对 pi 的补丁（bun patchedDependencies，安装时自动应用）
design-system/  设计 token、字体、图标
```

- 会话由 ORBITA 自己存（JSONL），pi 只当无状态循环，每轮把历史喂进去
- 内部消息协议是块数组，界面状态从块数组派生
- 持久化全部是可移植文件，原子写（临时文件 + rename），不用数据库

## 开发

```bash
bun run dev          # 开发（界面固定在 127.0.0.1:5273，端口被占当场失败）
bun run typecheck    # 类型检查
bun run test         # 测试（node --test）
bun run build        # 编译到 out/
bun run dist         # 打包 macOS arm64：dist/ 下出 dmg 与 zip
bun run dist:win     # 打包 Windows x64：dist/orbita-<version>-win-x64-setup.exe
```

构建机连 GitHub 慢、Electron 下载超时（`ETIMEDOUT`）时换镜像：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
bun run dist:win
```

开发规范见 [AGENTS.md](./AGENTS.md)，界面设计规范见 [design-system/readme.md](./design-system/readme.md)。

## 贡献

欢迎提 Issue：bug 请写复现步骤和期望的行为，功能建议请先说场景再说诉求。

提 Pull Request 前请先读 [AGENTS.md](./AGENTS.md)：一个功能一个 PR，附最小可执行测试，`bun run typecheck` 与 `bun run test` 全过。
提交 Pull Request 即表示你同意将贡献按 AGPL-3.0 及未来的商业授权条款授权给维护者。

## License

ORBITA 采用 [GNU Affero General Public License v3.0（AGPL-3.0）](./LICENSE) 开源。

**商用授权**：如果你想把 ORBITA 集成进闭源产品、以不开源衍生代码的方式提供网络服务，或有其他无法满足 AGPL-3.0
要求的商业用途，请联系我们获取商用授权：[wafo210715@gmail.com](mailto:wafo210715@gmail.com)、[x1254211587@gmail.com](mailto:x1254211587@gmail.com)。
