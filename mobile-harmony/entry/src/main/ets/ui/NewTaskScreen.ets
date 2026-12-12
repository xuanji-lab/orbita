/**
 * 新建任务（手机整屏 / 平板右栏）：一句话 + 可选工作区 + 可选附件，交给 `Controller.startTask`。
 *
 * 入口只在电脑支持 `sessions.start` 能力位时出现（清单顶部的「新建任务」）。
 * 工作区选择器只在电脑支持 `workspaces.list` 时出现；没有能力位就只走默认
 * （不传 `workspaceId`，电脑按最近一条根会话 / Home 开）。
 *
 * 附件（能力位 `attachments.upload`）：
 * - 入口：图片走 `photoAccessHelper.PhotoViewPicker`，文件走 `picker.DocumentViewPicker`；
 *   旧 host 不画入口、不发 `uploads.create` / `uploads.chunk`。
 * - 提交：先顺序上传（每个 `uploads.create`，再按 32 KiB 一片 `uploads.chunk`，读盘按片走，
 *   不把整个文件读进内存），全部传完才 `sessions.start`；任何一片失败就停下、保留选中项。
 * - 正文可以为空，只要附件非空；两者都空 / 上传中 / 断线时「开始」禁用。
 * - 已上传过的附件被增删：旧 uploadId 作废，重传一次（host 暂存不删，进程退出自清）。
 *
 * 提交口径：
 * - 成功（新会话已到）→ 清空选择、关掉本页，`Controller` 已经 `openSession`；
 * - 超时（电脑建好了、清单还没推到）→ 交给父页面关页并留一句提示；不重发 `sessions.start`；
 * - 开轮失败 → uploadIds 保留，再点开始直接重试 start（不重新上传）；
 * - 失败原因就地显示（`Copy.newTaskError` / `Copy.uploadError`），输入的字与选中项留着。
 *
 * 返回 / Esc 只关页、不提交（外壳负责）。
 */
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { fileIo, picker } from '@kit.CoreFileKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { Copy, CreatedUpload, MONO, Metrics, StartResult, TOUCH, UploadedChunk, WorkspaceOption, lineHeight, paletteOf } from 'common';
import { Icon } from './Icon';
import { PanelEmpty } from './PanelEmpty';

/** 正文上限（码点，与契约 `MOBILE_LIMITS.replyText` 一致） */
const TEXT_MAX: number = 4000;
/** 输入框的焦点 id（进页时把焦点交过去） */
const TEXT_ID: string = 'new-task-text';
/** 一次最多几个附件（契约 `MOBILE_UPLOAD.maxIdsPerStart`） */
const ATTACH_MAX: number = 10;
/** 一片的原始字节数（契约 `MOBILE_UPLOAD.chunkBytes`）：64 KiB 会超出 64KB 入站帧 */
const CHUNK_BYTES: number = 32 * 1024;
/** 单个上传的上限（契约 `MOBILE_UPLOAD.maxBytes`） */
const FILE_MAX: number = 100 * 1024 * 1024;
/** 图片上限（契约 `MOBILE_UPLOAD.imageMaxBytes`）：超过就不当图片传 */
const IMAGE_MAX: number = 10 * 1024 * 1024;
/** 认不出的扩展名都按这个 MIME 传（契约只把 png/jpeg/gif/webp 当图片） */
const MIME_FILE: string = 'application/octet-stream';

/** base64 编码器（标准带 padding，与 `uploads.chunk` 的要求一致） */
const BASE64 = new util.Base64Helper();

/** 一个选中的附件（本地路径 + 元数据；`complete` = 所有分片都已被电脑收下） */
class PickedAttachment {
  uri: string = '';
  name: string = '';
  mime: string = '';
  size: number = 0;
  isImage: boolean = false;
  uploadId: string = '';
  /** 已经确认收下的字节数（重试从这儿接着传，不重传前面的片） */
  sent: number = 0;
  /** 全部片都传完了；只有 complete 的 uploadId 才能交给 sessions.start */
  complete: boolean = false;
}

/** 码点数（代理对算一个，与 Controller 的 trimToChars 同一口径） */
function codePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      i += 1;
    }
    count += 1;
  }
  return count;
}

@Component
export struct NewTaskScreen {
  @Prop dark: boolean = false;
  /** open | connecting | waiting | stopped | rejected（断线时开始键禁用并说明） */
  @Prop linkKind: string = 'open';
  /** 电脑支持 `workspaces.list`：不支持就不画选择器，只走默认 */
  @Prop canPickWorkspace: boolean = false;
  @Prop workspaces: WorkspaceOption[] = [];
  /** idle | loading | ready | failed */
  @Prop workspacesState: string = 'idle';
  /** '' = 没有；其余是 `offline | busy | failed | oldHost` */
  @Prop workspacesError: string = '';
  /** 正文宽上限（vp；0 = 不限）：双栏右栏很宽时居中 */
  @Prop contentMaxWidth: number = 0;
  /** 电脑支持 `attachments.upload`：不画添加附件入口、不发上传方法 */
  @Prop canAttach: boolean = false;
  /** 提交：返回 `StartResult`（started / pending / error），不在这里拼文案 */
  onSubmit: (text: string, workspaceId: string, uploadIds: string[]) => Promise<StartResult> = (
    text: string, workspaceId: string, uploadIds: string[]): Promise<StartResult> => {
    return Promise.resolve(StartResult.fail('failed'));
  };
  /** `uploads.create`（断线 / 旧 host / 限速映射由 Controller 负责） */
  onCreateUpload: (name: string, mime: string, size: number) => Promise<CreatedUpload> =
    (name: string, mime: string, size: number): Promise<CreatedUpload> => {
      return Promise.resolve(CreatedUpload.fail('failed'));
    };
  /** `uploads.chunk`：bytes 是标准 base64，解码后 ≤ 32 KiB */
  onUploadChunk: (uploadId: string, offset: number, bytes: string) => Promise<UploadedChunk> =
    (uploadId: string, offset: number, bytes: string): Promise<UploadedChunk> => {
      return Promise.resolve(UploadedChunk.fail('failed'));
    };
  /** 关页（不提交） */
  onClose: () => void = () => {
  };
  /** 超时（已建好）：父页面回清单并留一句提示 */
  onPending: () => void = () => {
  };
  /** 重读工作区清单 */
  onRetryWorkspaces: () => void = () => {
  };

  @State text: string = '';
  /** 选中的工作区 id；'' = 默认（最近使用 / Home，不传 workspaceId） */
  @State picked: string = '';
  /** 选中的附件（顺序就是上传顺序） */
  @State items: PickedAttachment[] = [];
  /** 上传进度一行（'' = 没在传） */
  @State progress: string = '';
  /** 正在传附件（这一阶段不发 sessions.start） */
  @State uploading: boolean = false;
  /** 正在发 sessions.start（含等新会话到货） */
  @State starting: boolean = false;
  /** 已上传过的附件被增删：旧 uploadId 作废，点开始要重传 */
  @State staleNote: boolean = false;
  /** '' = 没有；其余是 `StartResult.error` 的原因码 */
  @State error: string = '';
  /** 本地可直接显示的一句（选文件 / 上传失败），不用再经 `Copy.newTaskError` */
  @State hint: string = '';

  aboutToAppear(): void {
    // 打开时读一次工作区（缓存新鲜就不发；晚一拍交给父页面，避免在首帧构建里改状态）
    setTimeout((): void => {
      if (this.canPickWorkspace) {
        this.onRetryWorkspaces();
      }
    }, 0);
    // 首帧可能还没挂上节点：两次尝试（第二次给慢一点的设备留余量）
    setTimeout((): void => {
      this.focusText();
    }, 60);
    setTimeout((): void => {
      this.focusText();
    }, 260);
  }

  private focusText(): void {
    try {
      this.getUIContext().getFocusController().requestFocus(TEXT_ID);
    } catch (e) {
      // 拿不到焦点就让用户自己点一下输入框，不影响其余功能
    }
  }

  private capWidth(): string {
    return this.contentMaxWidth > 0 ? `${this.contentMaxWidth}vp` : '100%';
  }

  private canStart(): boolean {
    if (this.linkKind !== 'open' || this.uploading || this.starting) {
      return false;
    }
    return this.text.trim() !== '' || this.items.length > 0;
  }

  private isBusy(): boolean {
    return this.uploading || this.starting;
  }

  private async submit(): Promise<void> {
    if (!this.canStart()) {
      return;
    }
    this.error = '';
    this.hint = '';
    if (this.items.length > 0 && this.hasMissingUpload()) {
      this.uploading = true;
      this.progress = '';
      const code = await this.uploadAll();
      this.uploading = false;
      this.progress = '';
      if (code !== '') {
        // 任何一片失败就停下：保留选中项与已拿到的 uploadId，不调用 sessions.start
        this.hint = Copy.uploadError(code);
        return;
      }
      this.staleNote = false;
    }
    this.starting = true;
    let result: StartResult = StartResult.fail('failed');
    try {
      result = await this.onSubmit(this.text, this.picked, this.uploadedIds());
    } catch (e) {
      result = StartResult.fail('failed');
    }
    this.starting = false;
    if (result.status === 'started') {
      this.clearItems();
      this.onClose();
      return;
    }
    if (result.status === 'pending') {
      this.clearItems();
      this.onPending();
      return;
    }
    // 开轮失败：选中项与 uploadId 都留着，再点开始直接重试 start
    this.hint = '';
    this.error = result.error === '' ? 'failed' : result.error;
  }

  // ———————————————————— 附件：选择 ————————————————————

  /** 图片：系统相册选择器（不需要额外权限，选中的 URI 临时授权可读） */
  private async pickImages(): Promise<void> {
    if (!this.canAttach || this.isBusy()) {
      return;
    }
    const remaining = ATTACH_MAX - this.items.length;
    if (remaining <= 0) {
      this.hint = Copy.newTaskAttachLimit;
      return;
    }
    let uris: string[] = [];
    try {
      const options = new photoAccessHelper.PhotoSelectOptions();
      options.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
      options.maxSelectNumber = remaining;
      const result = await new photoAccessHelper.PhotoViewPicker().select(options);
      uris = result.photoUris;
    } catch (e) {
      // 取消 / 选择器没起来：不报错（用户什么都没选）
      return;
    }
    this.addFiles(uris, true);
  }

  /** 文件：系统文件选择器 */
  private async pickDocuments(): Promise<void> {
    if (!this.canAttach || this.isBusy()) {
      return;
    }
    const remaining = ATTACH_MAX - this.items.length;
    if (remaining <= 0) {
      this.hint = Copy.newTaskAttachLimit;
      return;
    }
    let uris: string[] = [];
    try {
      const options = new picker.DocumentSelectOptions();
      options.maxSelectNumber = remaining;
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      uris = await new picker.DocumentViewPicker(context).select(options);
    } catch (e) {
      return;
    }
    this.addFiles(uris, false);
  }

  /** 把选中的 URI 变成附件行；读不到大小 / 超限 / 超个数都给一句原因，不崩 */
  private addFiles(uris: string[], fromPhotos: boolean): void {
    const next: PickedAttachment[] = this.items.slice();
    let added = 0;
    for (let i = 0; i < uris.length; i += 1) {
      if (next.length >= ATTACH_MAX) {
        this.hint = Copy.newTaskAttachLimit;
        break;
      }
      const uri = uris[i];
      if (uri === '' || this.hasUri(next, uri)) {
        continue;
      }
      const item = this.buildItem(uri, fromPhotos);
      if (item === null) {
        this.hint = Copy.newTaskPickFailed;
        continue;
      }
      if (item.size <= 0) {
        this.hint = Copy.newTaskPickFailed;
        continue;
      }
      if (item.mime.startsWith('image/') && item.size > IMAGE_MAX) {
        this.hint = Copy.newTaskImageTooLarge;
        continue;
      }
      if (item.size > FILE_MAX) {
        this.hint = Copy.newTaskFileTooLarge;
        continue;
      }
      next.push(item);
      added += 1;
    }
    if (added === 0) {
      return;
    }
    this.invalidateUploads(next);
    this.items = next;
  }

  private buildItem(uri: string, fromPhotos: boolean): PickedAttachment | null {
    let size = 0;
    try {
      size = fileIo.statSync(uri).size;
    } catch (e) {
      return null;
    }
    const name = this.nameOf(uri);
    if (name === '') {
      return null;
    }
    const mime = this.mimeOf(name);
    const item = new PickedAttachment();
    item.uri = uri;
    item.name = name;
    item.mime = mime;
    item.size = size;
    item.isImage = fromPhotos || mime.startsWith('image/');
    item.uploadId = '';
    return item;
  }

  /** URI 末段当文件名（去掉 query / fragment，再 decodeURIComponent） */
  private nameOf(uri: string): string {
    let path = uri;
    const query = path.indexOf('?');
    if (query >= 0) {
      path = path.substring(0, query);
    }
    const fragment = path.indexOf('#');
    if (fragment >= 0) {
      path = path.substring(0, fragment);
    }
    const parts = path.split('/');
    const last = parts.length === 0 ? '' : parts[parts.length - 1];
    if (last === '') {
      return '';
    }
    try {
      return decodeURIComponent(last);
    } catch (e) {
      return last;
    }
  }

  /** 按扩展名给 MIME：只有 png / jpeg / gif / webp 算图片，其余按文件 */
  private mimeOf(name: string): string {
    const dot = name.lastIndexOf('.');
    if (dot < 0 || dot === name.length - 1) {
      return MIME_FILE;
    }
    const ext = name.substring(dot + 1).toLowerCase();
    if (ext === 'png') {
      return 'image/png';
    }
    if (ext === 'jpg' || ext === 'jpeg') {
      return 'image/jpeg';
    }
    if (ext === 'gif') {
      return 'image/gif';
    }
    if (ext === 'webp') {
      return 'image/webp';
    }
    return MIME_FILE;
  }

  private hasUri(items: PickedAttachment[], uri: string): boolean {
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].uri === uri) {
        return true;
      }
    }
    return false;
  }

  /** 列表变了：已经占到的暂存全部作废（host 不删，进程退出自清），重新按文件传 */
  private invalidateUploads(items: PickedAttachment[]): void {
    let had = false;
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].uploadId !== '') {
        had = true;
      }
      items[i].uploadId = '';
      items[i].sent = 0;
      items[i].complete = false;
    }
    if (had) {
      this.staleNote = true;
    }
  }

  private removeItem(uri: string): void {
    if (this.isBusy()) {
      return;
    }
    const next: PickedAttachment[] = [];
    let had = false;
    for (let i = 0; i < this.items.length; i += 1) {
      const item = this.items[i];
      if (item.uploadId !== '') {
        had = true;
      }
      if (item.uri === uri) {
        continue;
      }
      next.push(item);
    }
    if (had) {
      this.staleNote = true;
    }
    for (let i = 0; i < next.length; i += 1) {
      next[i].uploadId = '';
      next[i].sent = 0;
      next[i].complete = false;
    }
    this.items = next;
  }

  private clearItems(): void {
    this.items = [];
    this.progress = '';
    this.staleNote = false;
  }

  // ———————————————————— 附件：上传 ————————————————————

  private hasMissingUpload(): boolean {
    for (let i = 0; i < this.items.length; i += 1) {
      if (!this.items[i].complete) {
        return true;
      }
    }
    return false;
  }

  private uploadedIds(): string[] {
    const ids: string[] = [];
    for (let i = 0; i < this.items.length; i += 1) {
      const item = this.items[i];
      if (item.complete && item.uploadId !== '') {
        ids.push(item.uploadId);
      }
    }
    return ids;
  }

  /** 顺序上传还没传完的附件；返回 '' = 全传完，其余是失败原因码 */
  private async uploadAll(): Promise<string> {
    const total = this.items.length;
    for (let i = 0; i < total; i += 1) {
      if (this.items[i].complete) {
        continue;
      }
      const code = await this.uploadOne(i, total);
      if (code !== '') {
        return code;
      }
    }
    return '';
  }

  private async uploadOne(index: number, total: number): Promise<string> {
    const item = this.items[index];
    let uploadId = item.uploadId;
    if (uploadId === '') {
      const created = await this.onCreateUpload(item.name, item.mime, item.size);
      if (created.error !== '') {
        return created.error;
      }
      uploadId = created.uploadId;
      item.uploadId = uploadId;
      item.sent = 0;
      this.items = this.items.slice();
      this.reportProgress(index, total, 0, item.size);
    }
    while (item.sent < item.size) {
      const length = Math.min(CHUNK_BYTES, item.size - item.sent);
      const bytes = this.readAt(item.uri, item.sent, length);
      if (bytes === null || bytes.length === 0) {
        return 'read';
      }
      let encoded = '';
      try {
        encoded = BASE64.encodeToStringSync(bytes);
      } catch (e) {
        return 'read';
      }
      const sent = await this.onUploadChunk(uploadId, item.sent, encoded);
      if (sent.error !== '') {
        return sent.error;
      }
      // 只前进真正发出去的长度；失败时 item.sent 停在最后一个被确认的位置，重试接着传
      item.sent += bytes.length;
      this.reportProgress(index, total, item.sent, item.size);
    }
    item.complete = true;
    this.items = this.items.slice();
    return '';
  }

  /**
   * 从 `offset` 读 `length` 字节。每次单独 open，文件指针从 0 起，
   * 所以 `offset` 一定是绝对位置——续传时不会因为上一个分片推进过指针而读错位置。
   */
  private readAt(uri: string, offset: number, length: number): Uint8Array | null {
    let file: fileIo.File | null = null;
    try {
      file = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
      const buffer = new ArrayBuffer(length);
      const read = fileIo.readSync(file.fd, buffer, { offset: offset, length: length });
      if (read <= 0) {
        return null;
      }
      return new Uint8Array(buffer.slice(0, read));
    } catch (e) {
      return null;
    } finally {
      if (file !== null) {
        try {
          fileIo.closeSync(file);
        } catch (e) {
          // 读完 / 读失败都：关不掉不改结论
        }
      }
    }
  }

  private reportProgress(index: number, total: number, offset: number, size: number): void {
    const percent = size <= 0 ? 100 : Math.min(100, Math.floor((offset * 100) / size));
    this.progress = Copy.newTaskUploading(index + 1, total, percent);
  }

  /** 工作区的一行（默认项与用户工作区同一配方；选中的行尾钉一枚 check） */
  @Builder
  workspaceRow(id: string, name: string, hint: string) {
    Row({ space: Metrics.s2 }) {
      Column({ space: Metrics.s0_5 }) {
        Text(name)
          .fontSize(Metrics.fontSizeBase)
          .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
          .fontWeight(this.picked === id ? Metrics.weightSemibold : Metrics.weightRegular)
          .fontColor(paletteOf(this.dark).textPrimary)
          .width('100%')
          .textAlign(TextAlign.Start)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        if (hint !== '') {
          Text(hint)
            .fontSize(Metrics.fontSizeSm)
            .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
            .fontColor(paletteOf(this.dark).textTertiary)
            .width('100%')
            .textAlign(TextAlign.Start)
        }
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
      if (this.picked === id) {
        Icon({ name: 'check', side: Metrics.iconBase, color: paletteOf(this.dark).accent })
      }
    }
    .width('100%')
    .constraintSize({ minHeight: TOUCH })
    .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s1, bottom: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
    .backgroundColor(this.picked === id ? paletteOf(this.dark).bgHover : Color.Transparent)
    .onClick(() => {
      this.picked = id;
    })
    .accessibilityText(name)
  }

  @Builder
  sectionHead(label: string) {
    Text(label)
      .fontSize(Metrics.fontSizeSm)
      .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
      .fontWeight(Metrics.weightSemibold)
      .fontColor(paletteOf(this.dark).textSecondary)
      .width('100%')
      .textAlign(TextAlign.Start)
      .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s4, bottom: Metrics.s1 })
  }

  /** 工作区读失败时的一行：一句原因 + 行尾「重试」 */
  @Builder
  workspacesFailedRow() {
    Row({ space: Metrics.s2 }) {
      Icon({ name: 'triangle-alert', side: Metrics.iconSm, color: paletteOf(this.dark).textTertiary })
      Text(this.workspacesError === 'offline' ? Copy.newTaskWorkspacesOffline : Copy.newTaskWorkspacesFailed)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .fontColor(paletteOf(this.dark).textSecondary)
        .layoutWeight(1)
        .textAlign(TextAlign.Start)
      Text(Copy.newTaskWorkspacesRetry)
        .fontSize(Metrics.fontSizeSm)
        .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
        .fontWeight(Metrics.weightSemibold)
        .fontColor(paletteOf(this.dark).textPrimary)
        .height(TOUCH)
        .padding({ left: Metrics.s1_5, right: Metrics.s1 })
        .textAlign(TextAlign.Center)
        .onClick(() => {
          this.onRetryWorkspaces();
        })
        .accessibilityText(Copy.newTaskWorkspacesRetry)
    }
    .width('100%')
    .padding({ left: Metrics.s4, right: Metrics.s1, top: Metrics.s1, bottom: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
  }

  /** 附件入口（胶囊）：图标 + 一句话；上传中 / 开轮中禁用 */
  @Builder
  attachEntry(iconName: string, label: string) {
    Row({ space: Metrics.s1_5 }) {
      Icon({ name: iconName, side: Metrics.iconBase, color: paletteOf(this.dark).textPrimary })
      Text(label)
        .fontSize(Metrics.fontSizeBase)
        .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
        .fontColor(paletteOf(this.dark).textPrimary)
    }
    .height(TOUCH)
    .padding({ left: Metrics.s3, right: Metrics.s4 })
    .borderRadius(Metrics.radiusPill)
    .backgroundColor(paletteOf(this.dark).bgMuted)
    .alignItems(VerticalAlign.Center)
    .enabled(!this.isBusy())
    .onClick(() => {
      if (iconName === 'image') {
        this.pickImages();
      } else {
        this.pickDocuments();
      }
    })
    .accessibilityText(label)
  }

  /** 一条附件：缩略图 / 文件图标 · 名字与大小 · 行尾移除（触控 ≥ TOUCH） */
  @Builder
  attachRow(item: PickedAttachment) {
    Row({ space: Metrics.s2 }) {
      if (item.isImage) {
        Image(item.uri)
          .width(36)
          .height(36)
          .objectFit(ImageFit.Cover)
          .borderRadius(Metrics.radiusSm)
          .backgroundColor(paletteOf(this.dark).bgMuted)
      } else {
        Row() {
          Icon({ name: 'file', side: Metrics.iconBase, color: paletteOf(this.dark).textSecondary })
        }
        .width(36)
        .height(36)
        .justifyContent(FlexAlign.Center)
      }
      Column({ space: Metrics.s0_5 }) {
        Text(item.name)
          .fontSize(Metrics.fontSizeBase)
          .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
          .fontColor(paletteOf(this.dark).textPrimary)
          .width('100%')
          .textAlign(TextAlign.Start)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(Copy.fileSize(item.size))
          .fontFamily(MONO)
          .fontSize(Metrics.fontSizeXs)
          .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
          .fontColor(paletteOf(this.dark).textTertiary)
          .width('100%')
          .textAlign(TextAlign.Start)
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
      Row() {
        Icon({ name: 'x', side: Metrics.iconBase, color: paletteOf(this.dark).textSecondary })
      }
      .width(TOUCH)
      .height(TOUCH)
      .justifyContent(FlexAlign.Center)
      .enabled(!this.isBusy())
      .onClick(() => {
        this.removeItem(item.uri);
      })
      .accessibilityText(Copy.newTaskRemoveAttach)
    }
    .width('100%')
    .constraintSize({ minHeight: TOUCH })
    .padding({ left: Metrics.s4, right: Metrics.s2, top: Metrics.s1, bottom: Metrics.s1 })
    .alignItems(VerticalAlign.Center)
  }

  build() {
    Column() {
      // 顶栏：返回 · 标题
      Row({ space: Metrics.s2 }) {
        Row() {
          Icon({ name: 'chevron-left', side: Metrics.iconLg, color: paletteOf(this.dark).textSecondary })
        }
        .width(TOUCH)
        .height(TOUCH)
        .justifyContent(FlexAlign.Center)
        .onClick(() => {
          this.onClose();
        })
        .accessibilityText(Copy.back)

        Text(Copy.newTask)
          .fontSize(Metrics.fontSizeXl)
          .lineHeight(lineHeight(Metrics.fontSizeXl, 'tight'))
          .fontWeight(Metrics.weightSemibold)
          .fontColor(paletteOf(this.dark).textPrimary)
          .layoutWeight(1)
          .textAlign(TextAlign.Start)
      }
      .width('100%')
      .constraintSize({ minHeight: TOUCH + Metrics.s3 })
      .padding({ left: Metrics.s1, right: Metrics.s2 })
      .alignItems(VerticalAlign.Center)
      .backgroundColor(paletteOf(this.dark).bgApp)

      // 纸面井（顶部圆角），与设置 / 对话页同一层
      Column() {
        Scroll() {
          Column() {
            // ———————— 正文 ————————
            Row() {
              TextArea({ text: this.text, placeholder: Copy.newTaskPlaceholder })
                .id(TEXT_ID)
                .maxLength(TEXT_MAX)
                .fontSize(Metrics.fontSizeBase)
                .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
                .fontColor(paletteOf(this.dark).textPrimary)
                .placeholderColor(paletteOf(this.dark).textTertiary)
                .backgroundColor(Color.Transparent)
                .border({ width: 0 })
                .padding({ left: 0, right: 0, top: 0, bottom: 0 })
                .layoutWeight(1)
                .constraintSize({ minHeight: 7 * lineHeight(Metrics.fontSizeBase, 'ui') })
                .onChange((value: string) => {
                  this.text = value;
                  if (this.error !== '') {
                    this.error = '';
                  }
                  if (this.hint !== '') {
                    this.hint = '';
                  }
                })
            }
            .width('100%')
            .padding({ left: Metrics.s3, right: Metrics.s3, top: Metrics.s2, bottom: Metrics.s2 })
            .backgroundColor(paletteOf(this.dark).bgMuted)
            .borderRadius(Metrics.radiusXl)
            .alignItems(VerticalAlign.Top)
            .margin({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3 })

            // 字数钉右内缘（只显示，不拦输入）
            Text(Copy.newTaskCount(codePoints(this.text)))
              .fontFamily(MONO)
              .fontSize(Metrics.fontSizeXs)
              .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
              .fontColor(paletteOf(this.dark).textTertiary)
              .width('100%')
              .textAlign(TextAlign.End)
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s1 })

            // ———————— 附件（只在电脑支持 `attachments.upload` 时出现） ————————
            if (this.canAttach) {
              this.sectionHead(Copy.newTaskAttach)
              Row({ space: Metrics.s2 }) {
                this.attachEntry('image', Copy.newTaskAddImage)
                this.attachEntry('file', Copy.newTaskAddFile)
              }
              .width('100%')
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s1, bottom: Metrics.s1 })
              ForEach(this.items, (item: PickedAttachment) => {
                this.attachRow(item)
              }, (item: PickedAttachment) => item.uri)
              if (this.progress !== '') {
                Row({ space: Metrics.s2 }) {
                  LoadingProgress()
                    .width(16)
                    .height(16)
                    .color(paletteOf(this.dark).accent)
                  Text(this.progress)
                    .fontSize(Metrics.fontSizeSm)
                    .lineHeight(lineHeight(Metrics.fontSizeSm, 'ui'))
                    .fontColor(paletteOf(this.dark).textSecondary)
                    .layoutWeight(1)
                    .textAlign(TextAlign.Start)
                }
                .width('100%')
                .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s1, bottom: Metrics.s1 })
                .alignItems(VerticalAlign.Center)
              }
              if (this.staleNote) {
                Text(Copy.newTaskUploadStale)
                  .fontSize(Metrics.fontSizeXs)
                  .lineHeight(lineHeight(Metrics.fontSizeXs, 'ui'))
                  .fontColor(paletteOf(this.dark).textTertiary)
                  .width('100%')
                  .textAlign(TextAlign.Start)
                  .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s0_5, bottom: Metrics.s1 })
              }
            }

            // ———————— 工作区（只在电脑支持 `workspaces.list` 时出现） ————————
            if (this.canPickWorkspace) {
              this.sectionHead(Copy.newTaskWorkspace)
              this.workspaceRow('', Copy.newTaskDefaultWorkspace, Copy.newTaskDefaultHint)
              if (this.workspacesState === 'loading' && this.workspaces.length === 0) {
                Column() {
                  PanelEmpty({ dark: this.dark, text: Copy.newTaskWorkspacesLoading, busy: true })
                }
                .width('100%')
                .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s2 })
              } else if (this.workspacesState === 'failed' && this.workspaces.length === 0) {
                this.workspacesFailedRow()
              } else {
                ForEach(this.workspaces, (ws: WorkspaceOption) => {
                  this.workspaceRow(ws.id, ws.name, '')
                }, (ws: WorkspaceOption) => ws.id)
                if (this.workspacesState === 'failed') {
                  this.workspacesFailedRow()
                }
              }
            }

            // ———————— 附件一句实话（选文件 / 上传失败；already human-readable） ————————
            if (this.hint !== '') {
              Column() {
                PanelEmpty({
                  dark: this.dark,
                  text: this.hint,
                  icon: 'triangle-alert',
                  iconSize: Metrics.iconBase,
                })
              }
              .width('100%')
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s2 })
            }

            // ———————— 失败原因（就地显示，输入的字留着） ————————
            if (this.error !== '') {
              Column() {
                PanelEmpty({
                  dark: this.dark,
                  text: Copy.newTaskError(this.error),
                  tone: 'danger',
                  icon: 'triangle-alert',
                  iconSize: Metrics.iconBase,
                })
              }
              .width('100%')
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s2 })
            }

            // 断线：说清现在建不了（开始键同时禁用）
            if (this.linkKind !== 'open' && this.error === '') {
              Column() {
                PanelEmpty({
                  dark: this.dark,
                  text: Copy.newTaskError('offline'),
                  icon: 'wifi-off',
                  iconSize: Metrics.iconBase,
                })
              }
              .width('100%')
              .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s3, bottom: Metrics.s2 })
            }
          }
          .width('100%')
          .constraintSize({ maxWidth: this.capWidth() })
          .alignItems(HorizontalAlign.Start)
          .padding({ bottom: Metrics.s6 })
        }
        .width('100%')
        .layoutWeight(1)
        .align(Alignment.Top)
        .scrollBar(BarState.Off)

        // ———————— 底部：「开始」钉右内缘（accent 只给这一个主操作） ————————
        Row() {
          Blank()
          Row({ space: Metrics.s2 }) {
            if (this.isBusy()) {
              LoadingProgress()
                .width(14)
                .height(14)
                .color(paletteOf(this.dark).accentFg)
            }
            Text(Copy.newTaskStart)
              .fontSize(Metrics.fontSizeBase)
              .lineHeight(lineHeight(Metrics.fontSizeBase, 'ui'))
              .fontWeight(Metrics.weightSemibold)
              .fontColor(this.canStart() ? paletteOf(this.dark).accentFg : paletteOf(this.dark).textTertiary)
          }
          .height(TOUCH)
          .padding({ left: Metrics.s5, right: Metrics.s5 })
          .borderRadius(Metrics.radiusPill)
          .backgroundColor(this.canStart() ? paletteOf(this.dark).accent : paletteOf(this.dark).bgMuted)
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .enabled(this.canStart())
          .onClick(() => {
            this.submit();
          })
          .accessibilityText(Copy.newTaskStart)
        }
        .width('100%')
        .constraintSize({ maxWidth: this.capWidth() })
        .padding({ left: Metrics.s4, right: Metrics.s4, top: Metrics.s2, bottom: Metrics.s3 })
        .alignItems(VerticalAlign.Center)
        .backgroundColor(paletteOf(this.dark).bgPanel)
        .border({ width: { top: 1 }, color: paletteOf(this.dark).borderSubtle })
      }
      .layoutWeight(1)
      .width('100%')
      .backgroundColor(paletteOf(this.dark).bgPanel)
      .borderRadius({ topLeft: Metrics.radiusXl, topRight: Metrics.radiusXl })
      .clip(true)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(paletteOf(this.dark).bgApp)
  }
}
