/**
 * 设置 › 云电脑 列表里一行「<名字> · 还没加完」（2026-12-24）：不是一张卡，一行字 + 「继续」「不加了」。
 * 「继续」回到添加那一屏、接着走；「不加了」行内确认一次：本机记着的那一条就忘掉，改版前已经存下、还没起名的那台从本机配置里移除。
 */
import { useState } from "react";
import type { CloudPendingAddition, CloudSettings } from "@shared/remote-setup";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import type { UnfinishedRow as Row } from "./join-flow.ts";

export function UnfinishedRow(props: {
  row: Row;
  onResume: () => void;
  onPendingChanged: (list: CloudPendingAddition[]) => void;
  onSettingsChanged: (settings: CloudSettings) => void;
}) {
  const t = useT();
  const m = t.cloud.join;
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const { row } = props;
  const name = row.kind === "pending" ? row.addition.name : row.computer.name;
  const ssh = row.kind === "pending" ? row.addition.ssh : row.computer.ssh;
  const drop = (): void => {
    setBusy(true);
    const done = (): void => setBusy(false);
    if (row.kind === "pending") {
      api.remoteSetup.pendingForget({ ssh: row.addition.ssh }).then(props.onPendingChanged).catch(() => undefined).finally(done);
    } else {
      api.remoteSetup.remove(row.computer.id).then(props.onSettingsChanged).catch(() => undefined).finally(done);
    }
  };
  return (
    <div className="join-unfinished" data-unfinished={ssh}>
      <span className="join-unfinished-name">{m.unfinished(name)}</span>
      {asking ? (
        <span className="row-trailing cloud-confirm join-unfinished-actions" role="alert">
          <span>{m.dropAsk(name)}</span>
          <button type="button" className="pv-btn sm" disabled={busy} onClick={drop}>
            {m.drop}
          </button>
          <button type="button" className="pv-btn sm" disabled={busy} onClick={() => setAsking(false)}>
            {t.cloud.cancel}
          </button>
        </span>
      ) : (
        <span className="row-trailing join-unfinished-actions">
          <button type="button" className="pv-btn sm" onClick={props.onResume}>
            {m.resume}
          </button>
          <button type="button" className="pv-btn sm join-unfinished-drop" onClick={() => setAsking(true)}>
            {m.drop}
          </button>
        </span>
      )}
    </div>
  );
}
