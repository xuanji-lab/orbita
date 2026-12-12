/**
 * 界面文字（中文），逐条照安卓端 `mobile/src/copy.ts`——那份是设计稿里用户认可的那一版。
 * 改文案先改那边，这里跟；不要在这边另编说法。
 *
 * 规矩同桌面：全角标点；中文与数字 / 拉丁字母之间留一个空格。
 */
export class Copy {
  // —————————————————— 配对 ——————————————————
  static readonly pairTitle: string = '连上你的电脑';
  static readonly pairLead: string =
    '这块屏幕只用来看和回：智能体、任务记录和密钥都留在电脑上。它和电脑要在同一个局域网里，或者都连到同一个远程通道。';
  static readonly hostLabel: string = '主机地址';
  static readonly hostPlaceholder: string = '例如 100.64.0.12，或 wss://xxx.example.com';
  static readonly codeLabel: string = '配对码';
  static readonly codePlaceholder: string = '000 000';
  static readonly codeWhere: string = '地址和配对码都在电脑的 设置 › 手机 里，配对码 3 分钟内有效。';
  static readonly connect: string = '配对';
  static readonly connecting: string = '正在配对…';
  static readonly expired: string = '配对码已过期。';
  static readonly expiredHint: string = '在电脑的 设置 › 手机 里再生成一组，再输一次。';
  static readonly wrongCode: string = '配对码不对。';
  static readonly wrongCodeHint: string = '对一下电脑上 设置 › 手机 里的 6 位数字。';
  static readonly offlineHint: string = '电脑可能睡着了，或者不在同一个网络里。';
  static readonly hijacked: string = '没连上你的电脑，地址可能被劫持。';
  static readonly hijackedHint: string = '这次配对没有保存。确认地址是你自己的电脑，再生成一组配对码。';
  static readonly busy: string = '配对试得太频繁了。';
  static readonly busyHint: string = '等一分钟再试。';
  static readonly protocol: string = '对面不像是璇玑。';
  static readonly protocolHint: string = '确认地址和端口是电脑 设置 › 手机 里写的那一个。';
  static readonly badAddress: string = '地址的写法不对。';
  static readonly badAddressHint: string = '写 IP 或主机名，端口不是默认的 47620 时写成 地址:端口；远程通道写 wss://域名。';
  static readonly retry: string = '重试';

  static deriving(percent: number): string {
    return `正在核对配对码… ${percent}%`;
  }

  static offline(host: string): string {
    return `连不上 ${host}。`;
  }

  // —————————————————— 主机条 ——————————————————
  static readonly online: string = '在线';
  static readonly viaTailscale: string = '经 Tailscale';
  static readonly viaLan: string = '经局域网';
  static readonly viaLoopback: string = '经本机回环';
  static readonly viaHostname: string = '经主机名';
  static readonly reconnecting: string = '正在重连…';
  static readonly hostStopped: string = '电脑没开，点一下再连';
  static readonly rejected: string = '电脑认不出这台手机了。';
  static readonly rejectedHint: string = '它可能在电脑上被忘掉了。重新配对一次就好。';
  static readonly rePair: string = '重新配对';

  static lastSync(clock: string): string {
    return `最后同步 ${clock}`;
  }

  // —————————————————— 设置（清单右上齿轮） ——————————————————
  static readonly settings: string = '设置';
  static readonly settingsComputer: string = '电脑';
  static readonly settingsNoHost: string = '未配对';
  static readonly settingsAddressUnknown: string = '地址未知';
  static readonly settingsLinkOff: string = '未连接';
  static readonly settingsLinkRejected: string = '需要重新配对';
  static readonly settingsNotify: string = '通知';
  static readonly settingsNotifyPermission: string = '通知权限';
  static readonly settingsNotifyDesc: string = '跑完、出错或等你确认时提醒你。';
  static readonly settingsNotifyOn: string = '已开启';
  static readonly settingsNotifyOff: string = '未开启';
  static readonly settingsNotifyUnknown: string = '未知';
  /** 对话缓存：统计与清理（只甩手机内存里缓存的尾部，不动凭据 / 已读 / 草稿） */
  static readonly settingsCache: string = '对话缓存';
  static readonly settingsCacheDesc: string = '清理不影响配对凭据、已读记录与草稿。';
  static readonly settingsCacheEmpty: string = '没有缓存的对话';
  static readonly settingsClear: string = '清理';
  static readonly settingsCleared: string = '已清理';
  static readonly settingsVersion: string = '应用版本';
  static readonly settingsStorage: string = '存储';
  static readonly settingsVersionUnknown: string = '未知';
  static readonly settingsPairing: string = '配对';
  static readonly settingsUnpair: string = '解除配对';
  static readonly settingsUnpairDesc: string =
    '只清这台手机上的配对凭据，回到配对页。电脑上的设备记录仍需在电脑 设置 › 手机 里撤销。';
  static readonly settingsUnpairConfirm: string = '清掉这台手机上的配对凭据？';
  static readonly settingsUnpairKeep: string = '取消';

  static settingsCacheStats(sessions: number, entries: number): string {
    return `${sessions} 条会话 · ${entries} 条消息`;
  }

  // —————————————————— 清单 ——————————————————
  static readonly workspaces: string = '工作区';
  static readonly tasks: string = '任务';
  static readonly less: string = '收起';
  static readonly olderOnHost: string = '更早的任务在电脑上。';
  static readonly listEmpty: string = '这台电脑上还没有任务。';
  static readonly listEmptyHint: string = '在电脑上开一个，或点上面的「新建任务」。';
  static readonly listLoading: string = '正在读任务清单…';
  static readonly listFailed: string = '没读到任务清单。';
  /** 本地搜索：占位、清除 / 收起、没有结果 */
  static readonly search: string = '搜索';
  static readonly searchPlaceholder: string = '搜任务、工作区';
  static readonly searchClear: string = '清除搜索';
  static readonly searchClose: string = '收起搜索';
  static readonly listNoMatch: string = '没有匹配的任务';
  /** 进全局搜索页的常驻入口（空输入也进；不要求先有本地查询词） */
  static readonly searchAllEntry: string = '搜索全部消息';
  /** 下拉刷新清单：断线 / 失败 / 刚刷过各一句，不假装成功 */
  static readonly listRefreshOffline: string = '未连接，刷新不了清单；重连后再试。';
  static readonly listRefreshFailed: string = '没刷新成，稍后再试。';
  static readonly listRefreshBusy: string = '正在刷新，稍等一下。';
  /** 未读点（读屏用：视觉上只是一枚小圆点） */
  static readonly unread: string = '未读';
  /** 平板双栏：右栏还没选中会话的一句话 */
  static readonly splitEmpty: string = '从左边挑一条任务。';

  static groupLabel(id: string): string {
    if (id === 'waiting') {
      return '等你';
    }
    if (id === 'running') {
      return '在跑';
    }
    if (id === 'done') {
      return '跑完没看';
    }
    return '出错';
  }

  static more(count: number): string {
    return `还有 ${count} 件`;
  }

  static older(count: number): string {
    return `更早的 ${count} 条`;
  }

  static subRunning(count: number): string {
    return `${count} 个子会话在跑`;
  }

  static above(count: number): string {
    return `另有 ${count} 件在上面`;
  }

  // —————————————————— 新建任务 ——————————————————
  /** 清单顶部 / 空态的入口（能力位 `sessions.start` 在时才出现） */
  static readonly newTask: string = '新建任务';
  static readonly newTaskPlaceholder: string = '让这台电脑做点什么…';
  static readonly newTaskStart: string = '开始';
  static readonly newTaskCancel: string = '取消';
  /** 工作区选择器：默认项 = 不传 workspaceId（电脑用最近一条根会话 / Home） */
  static readonly newTaskWorkspace: string = '工作区';
  static readonly newTaskDefaultWorkspace: string = '最近使用 / Home';
  static readonly newTaskDefaultHint: string = '在最近用过的工作区里开；都没有就走 Home。';
  static readonly newTaskWorkspacesLoading: string = '正在读工作区…';
  static readonly newTaskWorkspacesFailed: string = '没读到工作区清单。';
  static readonly newTaskWorkspacesOffline: string = '未连接电脑，读不到工作区；先按默认开也行。';
  static readonly newTaskWorkspacesRetry: string = '重试';
  /** 正文为空时的提示（开始键同时是禁用的） */
  static readonly newTaskEmptyHint: string = '先写一句要它做什么。';
  /** 输入框右下角的字数（只写当前字数 / 上限，不拦输入） */
  static newTaskCount(length: number): string {
    return `${length} / 4000`;
  }
  /** 超时（电脑建了、清单还没推到）：回清单后在此多留一句，不重复建 */
  static readonly newTaskPending: string = '任务已在电脑上建好，清单刷新后就会出现。';
  /**
   * 失败原因（与 `StartResult.error` 一一对应）。不拼电脑的原话：错误码是契约，
   * 在界面上给用户一句能做下一步的交代。
   */
  static newTaskError(code: string): string {
    if (code === 'offline') {
      return '未连接电脑，建不了任务；重连后再试。';
    }
    if (code === 'oldHost') {
      return '这台电脑还不支持从手机新建任务。';
    }
    if (code === 'empty') {
      return Copy.newTaskEmptyHint;
    }
    if (code === 'random') {
      return '手机这边取不到随机数，建不了任务。';
    }
    if (code === 'busy') {
      return '建得太勤了，等一分钟再试。';
    }
    if (code === 'tooLarge') {
      return '这句话太长了。';
    }
    if (code === 'notFound') {
      return '这个工作区在电脑上已经不在了，重新选一个。';
    }
    if (code === 'unavailable') {
      return '电脑上这会儿开不了任务（可能还没有可用模型）：在电脑上发一句或选好模型再试。';
    }
    return '没建起来，稍后再试。';
  }

  // —————— 新建任务的附件（能力位 `attachments.upload`） ——————
  /** 附件区的标题（只有电脑支持上传时才出现） */
  static readonly newTaskAttach: string = '附件';
  static readonly newTaskAddImage: string = '添加图片';
  static readonly newTaskAddFile: string = '添加文件';
  static readonly newTaskRemoveAttach: string = '移除';
  /** 数量上限（契约 `MOBILE_UPLOAD.maxIdsPerStart`：一次最多 10 个） */
  static readonly newTaskAttachLimit: string = '最多 10 个附件，先去掉几个再加。';
  /** 单文件 100 MB / 图片 10 MB（契约 `MOBILE_UPLOAD.maxBytes` / `imageMaxBytes`） */
  static readonly newTaskFileTooLarge: string = '这个文件超过 100 MB，传不了。';
  static readonly newTaskImageTooLarge: string = '这张图片超过 10 MB，换一张小一点的。';
  static readonly newTaskPickFailed: string = '没读到选中的文件，换一个再试。';
  /** 已上传过的附件被增删：旧的 uploadId 作废，点开始会重新上传 */
  static readonly newTaskUploadStale: string = '附件改过了，点开始会重新上传。';

  /** 上传进度：第几个附件 + 这一个的百分比 */
  static newTaskUploading(index: number, total: number, percent: number): string {
    return `正在上传第 ${index} / ${total} 个 · ${percent}%`;
  }

  /** 附件大小：B / KB / MB（只到一位小数，不编精度） */
  static fileSize(bytes: number): string {
    if (bytes < 1024) {
      return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  /**
   * 上传失败原因（与 `CreatedUpload.error` / `UploadedChunk.error` 一一对应）。
   * 不拼电脑原话：能给下一步就给一句能做的事。
   */
  static uploadError(code: string): string {
    if (code === 'offline') {
      return '未连接电脑，附件传不上去；重连后再试。';
    }
    if (code === 'oldHost') {
      return '这台电脑还不支持从手机传附件。';
    }
    if (code === 'tooLarge') {
      return '这个附件超过电脑的上限，换一个小一点的。';
    }
    if (code === 'busy') {
      return '电脑正忙，稍等一下再试。';
    }
    if (code === 'read') {
      return '没读到手机上的这个文件，换一个再试。';
    }
    if (code === 'unavailable') {
      return '传到一半和电脑断开了；点开始重试。';
    }
    return '附件没传完，点开始重试。';
  }

  // —————————————————— 对话 ——————————————————
  static readonly back: string = '返回';
  static readonly loadEarlier: string = '载入更早的';
  static readonly chatLoading: string = '正在读最近的消息…';
  static readonly chatLoadFailed: string = '没读到这条任务的消息。';
  static readonly chatEmpty: string = '这条任务还没有消息。';
  static readonly chatReconnecting: string = '和电脑断开了，正在重连…';
  static readonly chatReconnectingHint: string = '你写的话先留在手机上，连上后再发。';
  static readonly placeholder: string = '回一句';
  static readonly placeholderRunning: string = '回一句，这一轮跑完后发出';
  static readonly placeholderOffline: string = '回一句，连上后再发';
  static readonly send: string = '发送';
  /** 外接键盘的发送键：只在输入框里有字时露一行小字 */
  static readonly sendShortcut: string = 'Ctrl + Enter 发送';
  static readonly stop: string = '停止';
  static readonly queued: string = '这一轮跑完后发出';
  static readonly sending: string = '正在发…';
  /** 排队条的撤回（只在电脑支持 `reply.cancel` 时出现） */
  static readonly cancelReply: string = '撤回';
  static readonly cancellingReply: string = '正在撤回…';
  static readonly cancelledReply: string = '已撤回';
  /** 撤回后把那句原文放回输入框（输入框有字时追加到末尾） */
  static readonly restoreDraft: string = '放回输入框';
  static readonly cancelAppended: string = '已追加到草稿';
  static readonly cancelStarted: string = '已经在发出去了，撤不回；要停按停止';
  static readonly cancelOffline: string = '未连接，撤回不了';
  static readonly cancelBusy: string = '撤回太频繁了，稍后再试';
  static readonly cancelFailed: string = '没撤回来，稍后再试';
  static readonly dismiss: string = '知道了';
  static readonly beforeDisconnect: string = '断线前';
  static readonly planWaiting: string = '计划写好了，等你确认。回一句「开工」，或者说要改哪里。';
  /** 计划里某一项正在等的短语（host 给什么写什么，不另编一句） */
  static planWaitingFor(text: string): string {
    return text;
  }

  /** 计划项状态词（done / in_progress / waiting / pending；不认识的按待办） */
  static planStatus(status: string): string {
    if (status === 'done') {
      return '完成';
    }
    if (status === 'in_progress') {
      return '进行中';
    }
    if (status === 'waiting') {
      return '等你';
    }
    return '待办';
  }

  /** 工具摘要的状态词（done / failed / running） */
  static toolStatus(status: string): string {
    if (status === 'done') {
      return '完成';
    }
    if (status === 'failed') {
      return '出错';
    }
    if (status === 'running') {
      return '在跑';
    }
    return '';
  }

  /** 工具清单展开 / 收起（也当无障碍文案） */
  static readonly toolsShow: string = '展开工具';
  static readonly toolsHide: string = '收起工具';
  /** 流式回答上方的轻提示 */
  static readonly liveAnswer: string = '正在写…';
  /** 计划等你时输入台下的两个文字动作：只插进草稿，不替用户按发送 */
  static readonly planGo: string = '开工';
  static readonly planGoText: string = '开工';
  static readonly planRevise: string = '要改';
  static readonly planReviseText: string = '要改：';
  static readonly stopFailed: string = '没停下来，再按一次试试。';
  /** 发送没交出去：断线时先提示重连，不再静默丢掉那句草稿 */
  static readonly sendOffline: string = '未连接，先重连';
  /** 发送没交出去（其余原因）：输入台上方一条红字 + 重试 */
  static readonly sendFailed: string = '发送失败';
  /** 本地通知：一条会话一个槽 */
  static readonly notifyDone: string = '跑完了';
  static readonly notifyFailed: string = '这轮出错了';
  static readonly notifyWaiting: string = '计划等你确认';
  static readonly notifyNoLine: string = '打开看看。';
  /** 通知没开：清单底部一条安静提示（告诉人为什么跑完没提醒，并给一个出口） */
  static readonly notifyOff: string = '通知没开，跑完不会提醒';
  static readonly notifyEnable: string = '开启通知';
  static readonly tailCount: number = 60;
  // 正文里的代码块右上角那颗复制键
  static readonly codeCopy: string = '复制';
  static readonly codeCopied: string = '已复制';
  /** 长按整条回答复制后的轻提示（正文右下角的小药丸，几秒后自己收） */
  static readonly replyCopied: string = '已复制';
  /** 同一枚药丸上的第二个动作：把这条回答引到草稿里（`> ` 开头的引用块） */
  static readonly quote: string = '引用';
  static readonly quoteInserted: string = '已插入草稿';
  /** 输入台左侧那颗书签：提示词收藏 */
  static readonly promptsTitle: string = '提示词收藏';
  static readonly promptsSave: string = '收藏当前草稿';
  static readonly promptsSaved: string = '已收藏';
  static readonly promptsDuplicate: string = '已经收藏过了';
  static readonly promptsEmptyDraft: string = '先写一句，再收藏';
  static readonly promptsEmpty: string = '还没有收藏的提示词。';
  static readonly promptsEmptyHint: string = '在输入框里写一句，点上面「收藏当前草稿」。';
  static readonly promptsDelete: string = '删除';
  static readonly promptsClear: string = '清空';
  static readonly promptsClearConfirm: string = '再点一次清空';
  static readonly promptsCleared: string = '已清空收藏';
  /** 导出 / 分享当前已加载的对谈（Markdown） */
  static readonly share: string = '分享';
  static readonly exportTitle: string = '导出这段对话';
  static readonly exportUntitled: string = '未命名任务';
  static readonly exportWorkspace: string = '工作区：';
  static readonly exportRoleUser: string = '你';
  static readonly exportRoleAssistant: string = '助手';
  static readonly exportSystem: string = '系统分享';
  static readonly exportCopy: string = '复制 Markdown';
  static readonly exportCopied: string = '已复制 Markdown';
  static readonly exportCopyFailed: string = '没复制成，再试一次';
  static readonly exportFallbackCopied: string = '系统分享没拉起来，已复制 Markdown';
  static readonly exportFallbackFailed: string = '系统分享没拉起来，也没复制成';
  static readonly exportEmpty: string = '还没有载入消息，没什么可导出的。';
  static readonly exportClose: string = '收起';
  static readonly exportTruncated: string = '…（已按长度截断）';
  /** 往上翻之后那颗圆形按钮（读屏用；视觉上只有一枚向下箭头） */
  static readonly backToBottom: string = '回到底部';

  // —————————————————— 会话内查找 ——————————————————
  static readonly findInChat: string = '查找';
  static readonly findPlaceholder: string = '在已载入的消息里查找';
  static readonly findPrev: string = '上一个';
  static readonly findNext: string = '下一个';
  static readonly findClose: string = '关闭查找';

  static findNoHit(query: string): string {
    return `没有找到「${query}」`;
  }

  /** 第几条 / 共几处（读屏用；屏幕上只写 `2 / 5`） */
  static findCount(current: number, total: number): string {
    return `第 ${current} 条，共 ${total} 处`;
  }

  // —————————————————— 全部消息里的搜索（`sessions.search`） ——————————————————
  static readonly searchAllHint: string = '搜索任务标题与全部消息';
  static readonly searchNeedMore: string = '至少 2 个字';
  static readonly searchLoading: string = '正在搜全部消息…';
  static readonly searchFailed: string = '搜索没成。';
  static readonly searchMore: string = '载入更多';
  static readonly searchStale: string = '有新变化，结果可能已过时';
  static readonly searchRefresh: string = '刷新';
  /** 结果分组上：「这条会话只扫了最近约 2MB」 */
  static readonly searchPartial: string = '只搜了最近的消息';
  static readonly searchOffline: string = '未连接，搜不了全部消息。重连后再试。';
  static readonly searchOldHost: string = '这台电脑不支持搜全部消息。';
  static readonly searchFromHit: string = '来自搜索结果';
  static readonly searchAnchorMiss: string = '这条消息不在最近可读范围里，已回到最新。';
  static readonly newMessages: string = '有新消息';
  /** 最近搜索（preferences 里 LRU 5；点词即搜，可清空） */
  static readonly recentSearches: string = '最近搜索';
  static readonly recentClear: string = '清空';

  /** 清单搜索结果末尾那一行：「在全部消息里搜「…」」 */
  static searchAll(query: string): string {
    return `在全部消息里搜「${query}」`;
  }

  static searchNoResult(query: string): string {
    return `没有找到包含「${query}」的任务`;
  }

  /** 某条会话还有几条命中没列出来（99 = 「99+」） */
  static searchMoreMatches(count: number): string {
    return `另有 ${count >= 99 ? '99+' : String(count)} 条命中`;
  }

  /** 结果底部汇总：有几条任务只扫了最近的消息 */
  static searchPartialSummary(count: number): string {
    return `有 ${count} 条任务只搜了最近的消息`;
  }

  /** 清单窗口被截断：更早的任务没搜 */
  static readonly searchTruncated: string = '更早的任务不在搜索范围（30 天 / 200 条）';

  static stateWord(state: string): string {
    if (state === 'running') {
      return '在跑';
    }
    if (state === 'waiting') {
      return '等你';
    }
    if (state === 'done') {
      return '跑完了';
    }
    if (state === 'failed') {
      return '出错';
    }
    return '空闲';
  }

  static tail(count: number): string {
    return `只显示最近 ${count} 条。`;
  }

  static replyFailed(message: string): string {
    return `没发出去：${message}`;
  }

  static images(count: number): string {
    return `带了 ${count} 张图`;
  }

  /** 用户消息只有文件附件、没有正文：至少给一行可读的说明，不留空气泡 */
  static attachmentOnly(): string {
    return '附件';
  }

  static steps(count: number): string {
    return `做了 ${count} 步`;
  }

  /** 导出范围：只说已加载的这一段，不假装是全量 */
  static exportScope(count: number): string {
    return `仅导出已加载的 ${count} 条消息，更早的在电脑上。`;
  }

  static exportProcess(count: number): string {
    return `[过程 ${count} 步]`;
  }

  static exportImages(count: number): string {
    return `[图片 ${count} 张]`;
  }

  static stepsFailed(count: number): string {
    return `${count} 步没成`;
  }

  /**
   * 回前台的一句补报：离开期间有几件跑完 / 出错 / 等人（0 项不写；全 0 回空串 = 不显示）。
   * 不要逐条列任务名——后台已经发过逐条通知，这句只说「总共错过了什么」。
   */
  static returnSummary(done: number, failed: number, waiting: number): string {
    const parts: string[] = [];
    if (done > 0) {
      parts.push(`${done} 件跑完`);
    }
    if (failed > 0) {
      parts.push(`${failed} 件出错`);
    }
    if (waiting > 0) {
      parts.push(`${waiting} 件等你`);
    }
    if (parts.length === 0) {
      return '';
    }
    return `离开期间：${parts.join('、')}`;
  }

  // —————————————————— 会话附件（只读） ——————————————————
  static readonly attachmentsTitle: string = '附件';
  static readonly attachmentsLoading: string = '正在读附件…';
  static readonly attachmentsEmpty: string = '这条任务还没有附件。';
  static readonly attachmentsEmptyHint: string = '在电脑上发给它的图片与文件会出现在这里。';
  static readonly attachmentsRetry: string = '重试';
  /** 失败的一句话（原因词 → 文案；不认识的按「没读到」） */
  static attachmentsProblem(problem: string): string {
    if (problem === 'offline') {
      return '未连接，读不到附件。';
    }
    if (problem === 'busy') {
      return '读得太勤了，歇一下再试。';
    }
    if (problem === 'oldHost') {
      return '这台电脑不支持看附件。';
    }
    return '没读到附件。';
  }

  /** 列表被截断（host 只列前 200 个 / 三层目录） */
  static readonly attachmentsTruncated: string = '只显示前 200 个';
  /** 图片行读屏文案（行上视觉只有名字与大小） */
  static attachmentOpen(name: string): string {
    return `查看图片 ${name}`;
  }

  static readonly attachmentFileSoon: string = '文件下载下个版本';

  /** 大小：B / KB / MB，一位小数（0 B 就是 0 B） */
  static attachmentSize(bytes: number): string {
    if (bytes < 1024) {
      return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  /** 查看器进度：「正在读取 3/12 片」（片数按 64 KiB 估） */
  static attachmentProgress(done: number, total: number): string {
    return `正在读取 ${done}/${total} 片`;
  }

  static readonly attachmentViewerLoading: string = '正在读取图片…';
  static readonly attachmentViewerClose: string = '关闭';

  /** 查看器失败的一句话（原因词 → 文案） */
  static attachmentViewerProblem(problem: string): string {
    if (problem === 'offline') {
      return '未连接，读不到这张图。';
    }
    if (problem === 'tooLarge') {
      return '图片超过 10MB，这版看不了。';
    }
    if (problem === 'unavailable') {
      return '这张图这版看不了。';
    }
    if (problem === 'notFound') {
      return '这张图在电脑上已经不在了。';
    }
    if (problem === 'busy') {
      return '读得太勤了，稍后再试。';
    }
    if (problem === 'oldHost') {
      return '这台电脑不支持看图片。';
    }
    return '没读到这张图。';
  }

  // —————————————————— 会话产物（只读，能力位 `session.artifacts`） ——————————————————
  static readonly artifactsTitle: string = '产物';
  static readonly artifactsLoading: string = '正在读产物…';
  static readonly artifactsEmpty: string = '这条任务还没有产物。';
  static readonly artifactsEmptyHint: string = '它在会话工作台里写出的报告与文件会出现在这里。';
  /** 失败的一句话（原因词 → 文案；不认识的按「没读到」） */
  static artifactsProblem(problem: string): string {
    if (problem === 'offline') {
      return '未连接，读不到产物。';
    }
    if (problem === 'busy') {
      return '读得太勤了，歇一下再试。';
    }
    if (problem === 'oldHost') {
      return '这台电脑不支持看产物。';
    }
    return '没读到产物。';
  }

  /** 列表被截断（host 只列前 200 个 / 四层目录） */
  static readonly artifactsTruncated: string = '只显示前 200 个';

  /** 产物类型的一字词（行上的副标题） */
  static artifactKind(kind: string): string {
    if (kind === 'text') {
      return '文本';
    }
    if (kind === 'image') {
      return '图片';
    }
    return '文件';
  }

  /** 行读屏文案 */
  static artifactOpen(name: string): string {
    return `查看 ${name}`;
  }

  static readonly artifactSave: string = '保存';
  static readonly artifactSaved: string = '已保存到手机';
  /** 还没拿到片数（选择器刚关掉、还没读到第一片） */
  static readonly artifactSavingStart: string = '正在保存…';
  /** 保存进度：「正在保存 3/12 片」 */
  static artifactSaving(done: number, total: number): string {
    return `正在保存 ${done}/${total} 片`;
  }

  /** 保存失败的一句话（原因词 → 文案，'' = 没有） */
  static artifactSaveProblem(problem: string): string {
    if (problem === 'offline') {
      return '未连接，没保存成。';
    }
    if (problem === 'tooLarge') {
      return '文件超过 50MB，这版不保存。';
    }
    if (problem === 'notFound') {
      return '这个文件在电脑上已经不在了。';
    }
    if (problem === 'busy') {
      return '读得太勤了，稍后再试。';
    }
    if (problem === 'writeFailed') {
      return '写不进选好的位置，换个位置再试。';
    }
    if (problem === 'noPicker') {
      return '没选成保存位置，再试一次。';
    }
    if (problem === 'oldHost') {
      return '这台电脑不支持看产物。';
    }
    return '没保存成。';
  }

  // —————————————————— 产物预览（文本） ——————————————————
  static readonly artifactViewerLoading: string = '正在读取文本…';
  static readonly artifactViewerTooLarge: string = '超过 2MB，这版不预览；保存到手机后查看。';
  static readonly artifactViewerBinary: string = '这个文件不是 UTF-8 文本，存到手机上看。';

  /** 文本预览失败的一句话（原因词 → 文案） */
  static artifactViewerProblem(problem: string): string {
    if (problem === 'offline') {
      return '未连接，读不到这个文件。';
    }
    if (problem === 'tooLarge') {
      return '超过 2MB，这版不预览。';
    }
    if (problem === 'notFound') {
      return '这个文件在电脑上已经不在了。';
    }
    if (problem === 'busy') {
      return '读得太勤了，稍后再试。';
    }
    if (problem === 'oldHost') {
      return '这台电脑不支持看产物。';
    }
    return '没读到这个文件。';
  }

  // —————————————————— 时间 ——————————————————
  static readonly timeNow: string = '刚刚';
  static readonly yesterday: string = '昨天';

  static minutes(n: number): string {
    return `${n} 分钟`;
  }

  static hours(n: number): string {
    return `${n} 小时`;
  }

  static days(n: number): string {
    return `${n} 天`;
  }
}
