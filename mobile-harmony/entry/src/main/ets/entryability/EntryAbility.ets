/*
 * Copyright (c) 2026 Huawei Device Co., Ltd.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { AbilityConstant, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { AppEvent } from '../shell/AppEvents';

const DOMAIN = 0x0000;
/** 通知冷启动带进来的 sessionId；Index 读到后自己打开并清掉 */
const NOTIFY_SESSION_KEY: string = 'orbita.notify.session';

/** 从通知的 Want 里取 sessionId（没有 / 类型不对都当空串） */
function sessionIdOf(want: Want): string {
  const params = want.parameters;
  if (params === undefined) {
    return '';
  }
  const raw = params['sessionId'];
  return typeof raw === 'string' ? raw as string : '';
}

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    try {
      this.context.getApplicationContext().setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET);
    } catch (err) {
      hilog.error(DOMAIN, 'testTag', 'Failed to set colorMode. Cause: %{public}s', JSON.stringify(err));
    }
    const sessionId: string = sessionIdOf(want);
    if (sessionId !== '') {
      AppStorage.setOrCreate(NOTIFY_SESSION_KEY, sessionId);
    }
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onCreate');
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    const sessionId: string = sessionIdOf(want);
    if (sessionId === '') {
      return;
    }
    try {
      this.context.eventHub.emit(AppEvent.OpenSession, sessionId);
    } catch (err) {
      AppStorage.setOrCreate(NOTIFY_SESSION_KEY, sessionId);
    }
  }

  onDestroy(): void {
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onDestroy');
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    // Main window is created, set main page for this ability
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onWindowStageCreate');

    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(DOMAIN, 'testTag', 'Failed to load the content. Cause: %{public}s', JSON.stringify(err));
        return;
      }
      hilog.info(DOMAIN, 'testTag', 'Succeeded in loading the content.');
    });
  }

  onWindowStageDestroy(): void {
    // Main window is destroyed, release UI related resources
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onWindowStageDestroy');
  }

  onForeground(): void {
    // Ability has brought to foreground
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onForeground');
    // 回到前台：只告知页面，不持有页面实例、也不在这里调 Controller（理由见 `shell/AppEvents.ets`）。
    // 要不要真的重连 / 重拉清单由页面按当前 phase 与 link 决定（`Controller.resume`）。
    try {
      this.context.eventHub.emit(AppEvent.Foreground);
    } catch (err) {
      hilog.error(DOMAIN, 'testTag', 'Failed to emit foreground. Cause: %{public}s', JSON.stringify(err));
    }
  }

  onBackground(): void {
    // Ability has back to background
    hilog.info(DOMAIN, 'testTag', '%{public}s', 'Ability onBackground');
    try {
      this.context.eventHub.emit(AppEvent.Background);
    } catch (err) {
      hilog.error(DOMAIN, 'testTag', 'Failed to emit background. Cause: %{public}s', JSON.stringify(err));
    }
  }
}