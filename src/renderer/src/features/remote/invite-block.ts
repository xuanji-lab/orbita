import type { CloudAuthorizeKeyResult, CloudInvite, CloudInviteCreateResult, CloudInviteWithdrawResult } from "@shared/remote-setup";
import { invitesAfterUnsentWithdraw, unsentInviteOf } from "./cloud-view.ts";

export type InviteCode = { s: "making" } | { s: "ok"; code: string } | { s: "none"; why: "unsupported" | "failed" };

export type InviteKeyState = "empty" | "valid" | "bad" | "private";

export type InviteOutcome = "added" | "already" | "offline" | "invalid" | "not-found";

export interface InviteBlockFacts {
  code: InviteCode;
  fingerprintsRead: boolean;
  pasteOpen: boolean;
  key: InviteKeyState;
  confirming: boolean;
  busy: boolean;
  outcome: InviteOutcome | null;
  /** 邀请里的线路是 Tailscale：队友要先做的那几步可以就地展开 */
  tailscaleNote: boolean;
  stepsOpen: boolean;
}

export type InviteSay = "reading" | "making" | "key" | "unsupported" | "failed";

export interface InviteBlockView {
  say: InviteSay;
  /** 消息与「复制这段话」 */
  message: boolean;
  /** 旧版 Orbita 那条路的按钮：show = 按下去露出贴公钥的框，hide = 收起 */
  pasteToggle: "show" | "hide" | null;
  paste: boolean;
  /** 「加上这把公钥」：null = 不出现 */
  add: { enabled: boolean } | null;
  confirm: { busy: boolean } | null;
  outcome: InviteOutcome | null;
  /** Tailscale 那几步：shown = 正文里摆出来；toggle = 按钮现在是「看步骤」还是「收起步骤」 */
  steps: { shown: boolean; toggle: "show" | "hide" } | null;
}

export function inviteBlockOf(facts: InviteBlockFacts): InviteBlockView {
  const waiting = !facts.fingerprintsRead || facts.code.s === "making";
  const say: InviteSay = !facts.fingerprintsRead ? "reading" : facts.code.s === "making" ? "making" : facts.code.s === "ok" ? "key" : facts.code.why;
  // 带码时没人会发回公钥：框收在按钮后面；不带码时队友一定会发回公钥，框直接摆出来
  const paste = !waiting && (facts.code.s === "none" || facts.pasteOpen);
  const confirming = paste && facts.confirming && facts.key === "valid";
  return {
    say,
    message: !waiting,
    pasteToggle: !waiting && facts.code.s === "ok" ? (facts.pasteOpen ? "hide" : "show") : null,
    paste,
    add: paste && !confirming ? { enabled: facts.key === "valid" } : null,
    confirm: confirming ? { busy: facts.busy } : null,
    outcome: paste ? facts.outcome : null,
    steps: !waiting && facts.tailscaleNote ? { shown: facts.stepsOpen, toggle: facts.stepsOpen ? "hide" : "show" } : null,
  };
}

export function inviteOutcomeOf(result: CloudAuthorizeKeyResult): InviteOutcome {
  return result.ok ? (result.added ? "added" : "already") : result.failure;
}

export interface InviteOpeningDeps {
  create: () => Promise<CloudInviteCreateResult>;
  withdraw: (inviteId: string) => Promise<CloudInviteWithdrawResult>;
  onInvites: (invites: CloudInvite[]) => void;
  onCode: (code: InviteCode) => void;
}

export interface InviteOpening {
  mount: () => void;
  unmount: () => void;
  copied: () => void;
}

/**
 * 一次打开只在互联电脑上开一份邀请：StrictMode 下 mount → unmount → mount 也只开一份。
 * 关上时消息一次都没复制过，这份邀请没人收到，撤掉；还没开成就关了，开成的那一刻撤掉。
 * deps 每次现取，拿到的总是组件最新的回调。
 */
export function inviteOpening(supported: boolean, deps: () => InviteOpeningDeps): InviteOpening {
  let made = false;
  let live = false;
  let invite: CloudInvite | null = null;
  let copied = false;
  const withdrawUnsent = (): void => {
    const id = unsentInviteOf({ invite, copied });
    if (id === null) return;
    invite = null;
    deps()
      .withdraw(id)
      .then((result) => {
        const next = invitesAfterUnsentWithdraw(result);
        if (next !== null) deps().onInvites(next);
      })
      .catch(() => undefined);
  };
  return {
    mount: () => {
      live = true;
      if (!supported || made) return;
      made = true;
      deps()
        .create()
        .then((result) => {
          if (!result.ok) {
            deps().onCode({ s: "none", why: result.failure === "unsupported" ? "unsupported" : "failed" });
            return;
          }
          invite = result.invite;
          deps().onInvites(result.invites);
          if (!live) withdrawUnsent();
          else deps().onCode({ s: "ok", code: result.code });
        })
        .catch(() => {
          if (live) deps().onCode({ s: "none", why: "failed" });
        });
    },
    unmount: () => {
      live = false;
      withdrawUnsent();
    },
    copied: () => {
      copied = true;
    },
  };
}
