/** Tailscale 几步给加入的人看。 */
import { useState, type ReactNode } from "react";
import "./join.css";
import "./route.css";
import { Icon } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import { CopyBox } from "./SetupGuide.tsx";
import { copyText } from "./setup-guide.ts";
import { tailscalePingCommand, tailscaleStepsText } from "./route-guide.ts";

/** 复制的东西不摆出来 */
export function CopyButton(props: { text: string; label: string }) {
  const t = useT();
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  return (
    <span className="route-copy">
      <button type="button" className="pv-btn line" onClick={() => void copyText((text) => navigator.clipboard.writeText(text), props.text).then(setCopied)}>
        <Icon name={copied === "copied" ? "check" : copied === "failed" ? "triangle-alert" : "copy"} size={14} strokeWidth={1.8} />
        {copied === "copied" ? t.cloud.copied : props.label}
      </button>
      {copied === "failed" && (
        <span className="cloud-field-hint" data-bad role="status">
          {t.cloud.copyFailed}
        </span>
      )}
    </span>
  );
}

function ListItem(props: { n: number; children: ReactNode }) {
  return (
    <li>
      <span className="route-num cloud-secondary" aria-hidden="true">{`${String(props.n)}.`}</span>
      <div className="route-li-body">{props.children}</div>
    </li>
  );
}

/** inAddFlow：添加那一屏里只摆前 3 步，「回到 Orbita 贴邀请」他已经在做了 */
export function TailscaleSteps(props: { computer: string; address: string; copyAll: boolean; theirs: boolean; inAddFlow?: boolean }) {
  const r = useT().cloud.route;
  const ping = tailscalePingCommand(props.address);
  const all = [r.tsSteps.install, r.tsSteps.accept, r.tsSteps.ping, r.tsSteps.paste];
  const steps = props.inAddFlow === true ? all.slice(0, 3) : all;
  return (
    <div className="route-ts-steps">
      <ol className="route-list">
        {steps.map((step, index) => (
          <ListItem key={step} n={index + 1}>
            <span>{step}</span>
            {index === 2 && ping !== null && <CopyBox text={ping} where={{ icon: "monitor", label: props.theirs ? r.runTheirs : r.runHere }} />}
          </ListItem>
        ))}
      </ol>
      {props.copyAll && <CopyButton text={tailscaleStepsText(r, props.computer, props.address)} label={r.copySteps} />}
    </div>
  );
}
