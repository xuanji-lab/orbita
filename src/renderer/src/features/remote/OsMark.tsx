import apple from "../../../../../design-system/assets/os-marks/apple.svg?raw";
import linux from "../../../../../design-system/assets/os-marks/linux.svg?raw";
import windows from "../../../../../design-system/assets/os-marks/windows.svg?raw";
import type { CloudOs } from "@shared/remote-setup";
import { Icon } from "../../shell/Icon";
import { iconMarkup } from "../../shell/icon-markup.ts";
import { osMarkOf } from "./os-mark.ts";

const SVGS = { linux, apple, windows } as const;

export function OsMark(props: { os: Exclude<CloudOs, "unknown">; size: number; label: string }) {
  const mark = osMarkOf(props.os);
  if (mark === "other") {
    return (
      <span className="cl-os-mark" role="img" aria-label={props.label} title={props.label}>
        <Icon name="server" size={14} strokeWidth={1.6} />
      </span>
    );
  }
  return (
    <span
      className="cl-os-mark"
      role="img"
      aria-label={props.label}
      title={props.label}
      data-mark={mark}
      style={{ width: props.size, height: props.size }}
      dangerouslySetInnerHTML={iconMarkup(`os:${mark}`, () => SVGS[mark].trim())}
    />
  );
}
