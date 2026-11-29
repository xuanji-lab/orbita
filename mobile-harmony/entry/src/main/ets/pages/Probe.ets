/**
 * 协议探针页（原 pages/Index.ets 原样迁过来）：连接 / 384KB 帧 / scrypt / X25519 四项 Go/No-Go 的
 * 真机自测工具。四屏 UI 由 pages/Index.ets 承载，这颗入口只留在「开发」抽屉里，接上协议后可删。
 *
 * 路由：它是 Navigation 的一个 NavDestination（不是独立页面），所以没有 @Entry、不用 router；
 * 返回走调用方给的 onBack。
 */
import { webSocket } from '@kit.NetworkKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { paletteOf } from '../theme/Tokens';
import { Icon } from '../ui/Icon';
import { runVectors, VectorResult } from '../protocol/Vectors';

const DOMAIN: number = 0x0001;
const TAG: string = 'OrbitaProbe';
// scrypt N=2^17 / r=8 / p=1 的官方内存公式：p*128*r + 32*r*(n+2)*4
const SCRYPT_MAX_MEMORY: number = 134220800;

@Component
export struct Probe {
  @Prop dark: boolean = false;
  /** 返回（Navigation 里是 pop） */
  onBack: () => void = () => {
  };
  @State address: string = '';
  @State logText: string = '';
  @State vectorsRunning: boolean = false;
  private ws: webSocket.WebSocket | null = null;

  private log(line: string): void {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    this.logText = this.logText + `[${hh}:${mm}:${ss}] ${line}\n`;
    hilog.info(DOMAIN, TAG, '%{public}s', line);
  }

  private connect(mode: string): void {
    this.disconnect();
    const url = `ws://${this.address}/orbita`;
    this.log(`connect ${url}`);
    const ws = webSocket.createWebSocket();
    this.ws = ws;
    ws.on('open', () => {
      this.log('OPEN');
    });
    ws.on('message', (err: BusinessError, value: string | ArrayBuffer) => {
      if (typeof value === 'string') {
        this.log(`MSG ${value.length} chars: ${value.slice(0, 60)}`);
      } else {
        this.log(`BIN ${value.byteLength} bytes`);
      }
    });
    ws.on('close', (err: BusinessError, value: webSocket.CloseResult) => {
      this.log(`CLOSE code=${value.code} reason=${value.reason}`);
    });
    ws.on('error', (err: BusinessError) => {
      this.log(`ERROR ${err.code} ${err.message}`);
    });
    if (mode === 'empty') {
      const options: webSocket.WebSocketRequestOptions = { header: { 'Origin': '' } };
      ws.connect(url, options, (err: BusinessError, ok: boolean) => {
        if (err) {
          this.log(`connect(empty) cb err ${err.code} ${err.message}`);
        } else {
          this.log(`connect(empty) cb ok=${ok}`);
        }
      });
    } else if (mode === 'custom') {
      const options: webSocket.WebSocketRequestOptions = { header: { 'Origin': 'http://orbita.local' } };
      ws.connect(url, options, (err: BusinessError, ok: boolean) => {
        if (err) {
          this.log(`connect(custom) cb err ${err.code} ${err.message}`);
        } else {
          this.log(`connect(custom) cb ok=${ok}`);
        }
      });
    } else {
      ws.connect(url, (err: BusinessError, ok: boolean) => {
        if (err) {
          this.log(`connect(none) cb err ${err.code} ${err.message}`);
        } else {
          this.log(`connect(none) cb ok=${ok}`);
        }
      });
    }
  }

  private disconnect(): void {
    const ws = this.ws;
    this.ws = null;
    if (ws !== null) {
      ws.close((err: BusinessError) => {
        if (err) {
          this.log(`close cb err ${err.message}`);
        }
      });
    }
  }

  private send(text: string): void {
    const ws = this.ws;
    if (ws === null) {
      this.log('not connected');
      return;
    }
    ws.send(text).then((ok: boolean) => {
      this.log(`sent ${text.length} chars ok=${ok}`);
    }).catch((e: BusinessError) => {
      this.log(`send failed ${e.code} ${e.message}`);
    });
  }

  private sendSmall(): void {
    this.send('hello-from-harmony');
  }

  private sendBig(): void {
    const size = 384 * 1024;
    this.log(`sending ${size} chars`);
    this.send('SIZE:' + 'A'.repeat(size));
  }

  private async testScrypt(): Promise<void> {
    this.log('scrypt start N=2^17 r=8 p=1');
    try {
      const spec: cryptoFramework.ScryptSpec = {
        algName: 'SCRYPT',
        passphrase: 'password',
        salt: new Uint8Array(16),
        n: 131072,
        r: 8,
        p: 1,
        maxMemory: SCRYPT_MAX_MEMORY,
        keySize: 32
      };
      const kdf = cryptoFramework.createKdf('SCRYPT');
      const t0 = Date.now();
      const secret = await kdf.generateSecret(spec);
      const ms = Date.now() - t0;
      this.log(`scrypt ok ${ms}ms len=${secret.data.length} first=${secret.data[0]}`);
    } catch (e) {
      const err = e as BusinessError;
      this.log(`scrypt fail ${err.code} ${err.message}`);
    }
  }

  private async testX25519(): Promise<void> {
    this.log('x25519 start');
    try {
      const gen = cryptoFramework.createAsyKeyGenerator('X25519');
      const a = await gen.generateKeyPair();
      const b = await gen.generateKeyPair();
      const ka = cryptoFramework.createKeyAgreement('X25519');
      const s1 = await ka.generateSecret(a.priKey, b.pubKey);
      const s2 = await ka.generateSecret(b.priKey, a.pubKey);
      let same = s1.data.length === s2.data.length;
      if (same) {
        for (let i = 0; i < s1.data.length; i++) {
          if (s1.data[i] !== s2.data[i]) {
            same = false;
            break;
          }
        }
      }
      this.log(`x25519 agree=${same} len=${s1.data.length}`);
      const pub = a.pubKey.getEncoded();
      this.log(`pub der len=${pub.data.length}`);
      try {
        const kp = await gen.convertKey(pub, { data: new Uint8Array(0) });
        this.log(`convertKey(pub, empty) accepted pubLen=${kp.pubKey.getEncoded().data.length}`);
      } catch (e) {
        const err = e as BusinessError;
        this.log(`convertKey(pub, empty) rejected ${err.code} ${err.message}`);
      }
    } catch (e) {
      const err = e as BusinessError;
      this.log(`x25519 fail ${err.code} ${err.message}`);
    }
  }

  /**
   * 跑一遍全部定值向量（桌面 crypto.test.ts 的 VECTORS）。逐条写进日志：
   * `PASS/FAIL 名称｜期望 …｜实际 …`；失败再补一行「哪一步」。scrypt 一条要几百毫秒。
   */
  private async runProtocolVectors(): Promise<void> {
    if (this.vectorsRunning) {
      this.log('协议向量正在跑，等一下');
      return;
    }
    this.vectorsRunning = true;
    this.log('协议向量开始（X25519 / HKDF / HMAC / scrypt / 配对 / 握手 / 数据帧 / Wire）');
    const started = Date.now();
    try {
      const results: VectorResult[] = await runVectors();
      let passed = 0;
      for (let i = 0; i < results.length; i += 1) {
        const item = results[i];
        if (item.pass) {
          passed += 1;
        }
      }
      for (let i = 0; i < results.length; i += 1) {
        const item = results[i];
        if (item.pass) {
          this.log(`PASS ${item.name}（期望 ${item.expected}）`);
        } else {
          this.log(`FAIL ${item.name}（期望 ${item.expected} vs 实际 ${item.actual}）第 ${i + 1} 条 · ${item.detail}`);
        }
      }
      const failed = results.length - passed;
      this.log(`协议向量结果：${results.length} 条，PASS ${passed}，FAIL ${failed}，用时 ${Date.now() - started}ms`);
    } catch (e) {
      const err = e as BusinessError;
      this.log(`协议向量抛错 ${err.code} ${err.message}`);
    }
    this.vectorsRunning = false;
  }

  build() {
    Column({ space: 10 }) {
      Row({ space: 6 }) {
        Icon({ name: 'chevron-left', side: 16, color: paletteOf(this.dark).textSecondary })
        Text('返回')
          .fontSize(14)
          .fontColor(paletteOf(this.dark).textSecondary)
      }
      .width('100%')
      .height(44)
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.onBack();
      })

      Text('Orbita 鸿蒙协议探针')
        .fontSize(22)
        .fontWeight(FontWeight.Bold)
        .fontColor(paletteOf(this.dark).textPrimary)

      TextInput({ text: this.address, placeholder: '电脑 IP:端口' })
        .id('address')
        .width('100%')
        .height(44)
        .fontColor(paletteOf(this.dark).textPrimary)
        .placeholderColor(paletteOf(this.dark).textTertiary)
        .backgroundColor(paletteOf(this.dark).bgPanel)
        .onChange((value: string) => {
          this.address = value;
        })

      Row({ space: 6 }) {
        Button('不传 Origin')
          .id('connect')
          .layoutWeight(1)
          .height(42)
          .fontSize(12)
          .onClick(() => {
            this.connect('none');
          })
        Button('空串')
          .id('connectEmpty')
          .layoutWeight(1)
          .height(42)
          .fontSize(12)
          .onClick(() => {
            this.connect('empty');
          })
        Button('自定义')
          .id('connectCustom')
          .layoutWeight(1)
          .height(42)
          .fontSize(12)
          .onClick(() => {
            this.connect('custom');
          })
      }
      .width('100%')

      Row({ space: 8 }) {
        Button('发小帧')
          .id('sendSmall')
          .layoutWeight(1)
          .height(42)
          .onClick(() => {
            this.sendSmall();
          })
        Button('发 384KB')
          .id('sendBig')
          .layoutWeight(1)
          .height(42)
          .onClick(() => {
            this.sendBig();
          })
      }
      .width('100%')

      Row({ space: 8 }) {
        Button('测 scrypt')
          .id('testScrypt')
          .layoutWeight(1)
          .height(42)
          .onClick(() => {
            this.testScrypt();
          })
        Button('测 X25519')
          .id('testX25519')
          .layoutWeight(1)
          .height(42)
          .onClick(() => {
            this.testX25519();
          })
      }
      .width('100%')

      Row({ space: 8 }) {
        Button(this.vectorsRunning ? '跑协议向量…' : '跑协议向量')
          .id('runVectors')
          .layoutWeight(2)
          .height(42)
          .enabled(!this.vectorsRunning)
          .onClick(() => {
            this.runProtocolVectors();
          })
        Button('清空日志')
          .id('clear')
          .layoutWeight(1)
          .height(38)
          .onClick(() => {
            this.logText = '';
          })
      }
      .width('100%')

      Scroll() {
        Text(this.logText)
          .id('log')
          .fontSize(11)
          .fontColor(paletteOf(true).textPrimary)
          .width('100%')
          .textAlign(TextAlign.Start)
      }
      .id('logScroll')
      .layoutWeight(1)
      .width('100%')
      .align(Alignment.TopStart)
      .backgroundColor(paletteOf(true).bgPanel)
      .padding(8)
    }
    .width('100%')
    .height('100%')
    .padding(12)
    .backgroundColor(paletteOf(this.dark).bgApp)
  }
}