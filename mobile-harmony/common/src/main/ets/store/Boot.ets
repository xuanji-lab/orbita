/**
 * 把四块接起来（鸿蒙端）：凭据（`Credentials.ets`）→ 常驻连接（`Link.ets` + `Socket.ets`）
 * → 状态机（`Controller.ets`），配对走现成的 `Pair.ets`（传输用同一个 `FrameSocket`）。
 *
 * 这一段只做组装，不放业务判断：
 * - 有凭据 → `controller.boot()` 建一条 `HostLink` 并 `start()`；
 * - 没有 → 停在 `phase = 'pair'`，等界面调 `controller.pair(地址, 码)`；
 * - 配对成功后 `save()` 凭据并进 main（`Controller` 里做）。
 *
 * 界面接进来时只需要：
 * ```ts
 * const boot = new Boot(() => Date.now());
 * const controller = boot.value;                 // subscribe / getState
 * boot.start().then(() => { /* 进四屏 *\/ });
 * ```
 * （`pages/Index.ets` 已接这里的 `Controller`：四屏读真状态，不再用假数据。）
 */
import { deviceInfo } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { HostLink, LinkDeps, RequestParams } from '../protocol/Link';
import { Credentials, PairInput, PairOutcome, pairWithHost } from '../protocol/Pair';
import { FrameSocketFactory, openFrameSocket } from '../protocol/Socket';
import { Controller, ControllerDeps, Transport, TransportCallbacks } from './Controller';
import { CredentialStore } from './Credentials';

const DOMAIN: number = 0x0001;
const TAG: string = 'OrbitaLink';

/** 日志走 hilog（`%{public}s`：连接层不打印凭据，只有地址、状态与错误原因） */
function logLine(line: string): void {
  hilog.info(DOMAIN, TAG, '%{public}s', line);
}

/** hello 里自报的名字：系统给的产品名；空串时退回一个通用名 */
function harmonyDeviceName(): string {
  const name = deviceInfo.marketName;
  return name.length > 0 ? name : '鸿蒙手机';
}

/** `Transport` 的生产实现：一层薄壳，把回调与超时配置交给 `HostLink` */
export class HostLinkTransport implements Transport {
  private readonly link: HostLink;

  constructor(credentials: Credentials, callbacks: TransportCallbacks, deviceName: string, now: () => number) {
    const deps: LinkDeps = {
      credentials,
      deviceName,
      now,
      onStatus: callbacks.onStatus,
      onNotification: callbacks.onNotification,
      onOpen: callbacks.onOpen,
      open: openFrameSocket,
      log: logLine
    };
    this.link = new HostLink(deps);
  }

  start(): void {
    this.link.start();
  }

  stop(): void {
    this.link.stop();
  }

  retryNow(): void {
    this.link.retryNow();
  }

  request(method: string, params: RequestParams | null): Promise<Object | null> {
    return this.link.request(method, params);
  }

  /** 本次握手（`hello` 应答）电脑自报的能力位；旧电脑是空数组 */
  features(): string[] {
    return this.link.features;
  }
}

/** 启动入口：组装依赖，交给界面一个 `Controller` */
export class Boot {
  private readonly controller: Controller;

  constructor(now: () => number) {
    const store = new CredentialStore();
    const sockets = new FrameSocketFactory();
    const deviceName = harmonyDeviceName();
    const deps: ControllerDeps = {
      loadCredentials: (): Promise<Credentials | null> => store.load(),
      saveCredentials: (credentials: Credentials): Promise<boolean> => store.save(credentials),
      clearCredentials: (): Promise<void> => store.clear(),
      makeTransport: (credentials: Credentials, callbacks: TransportCallbacks): Transport => {
        return new HostLinkTransport(credentials, callbacks, deviceName, now);
      },
      pair: (address: string, port: number, code: string): Promise<PairOutcome> => {
        const input: PairInput = { address, port, code, deviceName, socketFactory: sockets, now };
        return pairWithHost(input);
      },
      deviceName,
      now,
      log: logLine
    };
    this.controller = new Controller(deps);
  }

  get value(): Controller {
    return this.controller;
  }

  /** 读凭据 → 建连接（或停在未配对态）；调用方拿到后就能 subscribe / getState */
  start(): Promise<void> {
    return this.controller.boot();
  }
}
