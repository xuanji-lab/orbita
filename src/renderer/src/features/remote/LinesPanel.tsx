/**
 * 「线路」点开之后：同一块终端把这台的每条线一条接一条量（lineCompare），下面一行一条线路，
 * 换过线时一句从哪条到哪条，换走的那一行上是「换回去」；管理员在列表末尾加地址或中转站，在额外线路的 ⋯ 里删掉。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CloudComputer, CloudProbe } from "@shared/remote-setup";
import { sameLine, type LineCheckDone, type LineChooseResult, type LinesView } from "@shared/remote-line";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { Icon } from "../../shell/Icon";
import { Menu } from "../../shell/Menu";
import type { CloudViewer } from "./cloud-view.ts";
import { addButtonsOf, addKindOf, lastResultsOf, lineActionBlocked, lineEditText, lineNameOf, lineRowsOf, measureOnOpen, redrawOf, switchedViewOf, switchLineOf } from "./lines-panel.ts";
import { followRun } from "./progress-run.ts";
import { RelayLineSteps } from "./RouteGuide.tsx";
import { eventsOfResults, panelAdviceOf, measureStep, measureTerminal, NO_MEASURE, type MeasureRun } from "./terminal.ts";
import { Terminal } from "./Terminal.tsx";
import { useFollowBottom } from "./follow-bottom.ts";

export function LinesPanel(props: {
  computer: CloudComputer;
  probe: CloudProbe | undefined;
  viewer: CloudViewer;
  /** 量完正在用的那条：行头那一句跟着它 */
  onInUse: (result: LineCheckDone) => void;
  onMeasuring: (measuring: boolean) => void;
  /** 行尾的「再量一次」点过、还没量：量每一条，不管多新 */
  asked: boolean;
  onAskTaken: () => void;
  /** 加完那一刻换过来、已经开着：终端摆上加时量的那一遍，页面不跟着往下滚 */
  still: boolean;
}) {
  const t = useT();
  const m = t.cloud.line;
  const words = t.cloud.lines;
  const { computer, onInUse, onMeasuring, onAskTaken } = props;
  const [view, setView] = useState<LinesView | null>(null);
  const [run, setRun] = useState<MeasureRun | null>(null);
  const [advice, setAdvice] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [adding, setAdding] = useState<"address" | "relay" | null>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useFollowBottom(boxRef, !props.still);
  const askedRef = useRef(props.asked);
  askedRef.current = props.asked;
  const loaded = useRef(false);

  const show = (results: readonly LineCheckDone[], next: LinesView): void => {
    setRun(eventsOfResults(results).reduce(measureStep, NO_MEASURE));
    setAdvice(panelAdviceOf(results, next.inUse, t.cloud.rows, m));
    const used = results.find((result) => next.lines.some((line) => line.inUse && sameLine(line.line.address, result.ssh)));
    if (used !== undefined) onInUse(used);
  };

  const measure = (): void => {
    stopRef.current?.();
    setRun(NO_MEASURE);
    setAdvice(null);
    const results: LineCheckDone[] = [];
    const follow = followRun("compare", (event) => {
      if (event.type === "tried") return;
      if (event.type === "done") results.push(event.result);
      setRun((before) => measureStep(before ?? NO_MEASURE, event));
    });
    stopRef.current = follow.stop;
    const settle = (): void => {
      follow.stop();
      setRun((before) => measureStep(before ?? NO_MEASURE, { type: "end", cancelled: false }));
    };
    api.remoteSetup
      .lineCompare({ computerId: computer.id, run: follow.run })
      .then(async (result) => {
        settle();
        const next = await api.remoteSetup.lines({ computerId: computer.id });
        if (next !== null) setView(next);
        if (result.outcome !== "compared") return;
        const order = next === null ? results : (lastResultsOf(next, computer.ssh) ?? results);
        setAdvice(panelAdviceOf(order, next?.inUse ?? null, t.cloud.rows, m));
        const used = next?.lines.find((line) => line.inUse)?.last ?? null;
        if (used !== null) onInUse(used);
      })
      .catch(settle);
  };

  useEffect(() => {
    let live = true;
    api.remoteSetup
      .lines({ computerId: computer.id })
      .then((next) => {
        if (!live || next === null) return;
        loaded.current = true;
        setView(next);
        const last = lastResultsOf(next, computer.ssh);
        const asked = askedRef.current;
        if (asked) onAskTaken();
        if (measureOnOpen(next, Date.now(), asked) || last === null) measure();
        else show(last, next);
      })
      .catch(() => undefined);
    const off = api.remoteSetup.onLineSwitched((event) => {
      const next = live ? switchedViewOf(event, computer.id) : null;
      if (next !== null) setView(next);
    });
    return () => {
      live = false;
      off();
      stopRef.current?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [computer.id]);

  useEffect(() => {
    if (!props.asked || !loaded.current) return;
    onAskTaken();
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.asked]);

  const chosen = (result: LineChooseResult): void => {
    if (result.ok) {
      setView(result.view);
      setNote(null);
      const redraw = redrawOf(result.view, computer.ssh);
      if (!redraw.measure) show(redraw.results, result.view);
      const used = result.view.lines.find((line) => line.inUse)?.last ?? null;
      if (used !== null) onInUse(used);
    } else setNote(result.failure === "unreachable" ? words.chooseUnreachable : words.chooseFailed);
  };
  const choose = (address: string): void => {
    setBusy(address);
    setNote(null);
    api.remoteSetup
      .lineChoose({ computerId: computer.id, address })
      .then(chosen)
      .catch(() => setNote(words.chooseFailed))
      .finally(() => setBusy(null));
  };
  const back = (): void => {
    setBusy("back");
    setNote(null);
    api.remoteSetup
      .lineBack({ computerId: computer.id })
      .then(chosen)
      .catch(() => setNote(words.chooseFailed))
      .finally(() => setBusy(null));
  };
  const remove = (address: string): void => {
    setBusy(address);
    setNote(null);
    api.remoteSetup
      .lineRemove({ computerId: computer.id, address })
      .then((result) => {
        setAsking(null);
        if (result.ok) {
          setView(result.view);
          const redraw = redrawOf(result.view, computer.ssh);
          if (redraw.measure) measure();
          else show(redraw.results, result.view);
        } else setNote(lineEditText(result.failure, computer.name, t.cloud.route, words));
      })
      .catch(() => setNote(words.failed.offline))
      .finally(() => setBusy(null));
  };
  const added = (next: LinesView): void => {
    setView(next);
    setAdding(null);
    measure();
  };

  const measuring = run !== null && !run.ended;
  useEffect(() => {
    onMeasuring(measuring);
  }, [measuring, onMeasuring]);
  useEffect(() => () => onMeasuring(false), [onMeasuring]);

  const kindWord = (kind: keyof typeof m.kind): string => m.kind[kind];
  const reachable = props.probe !== undefined && props.probe.reachable;
  const listed = view === null ? null : lineRowsOf(view, props.viewer, computer.ssh, reachable);
  const change = view === null ? null : switchLineOf(view, (address) => lineNameOf(view, address, kindWord), words);
  const asked = listed?.rows.find((row) => row.remove && row.address === asking) ?? null;
  const blocked = lineActionBlocked(busy, measuring);
  const addButtons = listed === null ? null : addButtonsOf(listed.add, adding !== null, asked !== null);
  const shown = run ?? NO_MEASURE;
  return (
    <div className="cl-lines-panel" ref={boxRef}>
      {(run !== null || view !== null) && <Terminal lines={measureTerminal(shown, advice, m)} working={measuring} />}
      {change !== null && <p className="cl-switch">{change}</p>}
      {listed !== null && (
        <ul className="cl-lines" data-menu={listed.menuColumn || undefined}>
          {listed.rows.map((row) => (
            <li key={row.address} className="cl-line" data-in-use={row.inUse || undefined}>
              <span className="cl-line-kind cloud-secondary">{kindWord(row.kind)}</span>
              <span className="cl-line-address">{row.address}</span>
              <span className="cl-line-ms cloud-secondary">{row.medianMs !== null ? m.ms(Math.round(row.medianMs)) : row.broken ? words.broken : ""}</span>
              <span className="cl-line-end">
                {row.action === "in-use" ? (
                  <span className="cloud-secondary">{words.inUse}</span>
                ) : row.action === "back" ? (
                  <button type="button" className="pv-btn line cl-row-btn" disabled={blocked} onClick={back}>
                    {words.back}
                  </button>
                ) : (
                  <button type="button" className="pv-btn line cl-row-btn" disabled={blocked} onClick={() => choose(row.address)}>
                    {words.choose}
                  </button>
                )}
              </span>
              {listed.menuColumn && (
                <span className="cl-line-more">
                  {row.remove ? (
                    <Menu
                      items={[{ id: "remove", label: words.remove, danger: true, onSelect: () => setAsking(row.address) }]}
                      panelMinWidth={160}
                      trigger={({ open, toggle }) => (
                        <button
                          type="button"
                          className="quiet-control cloud-person-more"
                          data-open={open || undefined}
                          aria-label={words.more(row.address)}
                          title={words.more(row.address)}
                          disabled={busy !== null}
                          onClick={toggle}
                        >
                          <Icon name="ellipsis-vertical" size={14} strokeWidth={1.8} />
                        </button>
                      )}
                    />
                  ) : null}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {asked !== null && (
        <div className="cloud-confirm cl-line-confirm" role="alert">
          <p>{words.removeAsk(asked.address)}</p>
          <span className="cloud-actions">
            <button type="button" className="pv-btn danger-solid" disabled={busy !== null} onClick={() => remove(asked.address)}>
              {words.removeConfirm}
            </button>
            <button type="button" className="pv-btn line" disabled={busy !== null} onClick={() => setAsking(null)}>
              {words.removeKeep}
            </button>
          </span>
        </div>
      )}
      {note !== null && (
        <p className="cl-line-note" role="alert">
          {note}
        </p>
      )}
      {adding === "address" && listed?.add.address === true && <AddAddress computer={computer} onAdded={added} onCancel={() => setAdding(null)} />}
      {adding === "relay" && listed?.add.relay === true && props.probe !== undefined && props.probe.reachable && (
        <div className="cl-add-line" data-kind="relay">
          <p className="cloud-secondary">{words.hint.relay}</p>
          <RelayLineSteps computer={computer} probe={props.probe} onAdded={added} onCancel={() => setAdding(null)} />
        </div>
      )}
      {addButtons !== null && (addButtons.address || addButtons.relay) && (
        <div className="cl-actions">
          {addButtons.address && (
            <button type="button" className="pv-btn line" onClick={() => setAdding("address")}>
              {words.addAddress}
            </button>
          )}
          {addButtons.relay && (
            <button type="button" className="pv-btn line" onClick={() => setAdding("relay")}>
              {words.addRelay}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** 一个地址框，打开时光标就在里面；像 Tailscale 的当 Tailscale，其余当直连 */
function AddAddress(props: { computer: CloudComputer; onAdded: (view: LinesView) => void; onCancel: () => void }) {
  const t = useT();
  const words = t.cloud.lines;
  const [address, setAddress] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const { computer } = props;
  useLayoutEffect(() => {
    fieldRef.current?.focus({ preventScroll: true });
  }, []);
  const kind = addKindOf(address);
  const add = (): void => {
    if (kind === null || saving) return;
    setSaving(true);
    setFailed(null);
    api.remoteSetup
      .lineAdd({ computerId: computer.id, line: { kind, address: address.trim() } })
      .then((result) => {
        if (result.ok) props.onAdded(result.view);
        else setFailed(lineEditText(result.failure, computer.name, t.cloud.route, words));
      })
      .catch(() => setFailed(words.failed.offline))
      .finally(() => setSaving(false));
  };
  return (
    <div className="cl-add-line" data-kind={kind ?? undefined}>
      <input
        ref={fieldRef}
        className="pv-input cl-add-address"
        value={address}
        spellCheck={false}
        aria-label={words.addressLabel}
        placeholder={words.addressPlaceholder}
        aria-invalid={(address.trim() !== "" && kind === null) || undefined}
        onChange={(event) => {
          setAddress(event.target.value);
          setFailed(null);
        }}
        onKeyDown={(event) => {
          if (isFieldSubmitKey(event, "enter")) add();
        }}
      />
      {address.trim() !== "" && <p className="cloud-secondary">{kind === null ? words.addressInvalid : words.hint[kind]}</p>}
      {failed !== null && (
        <p className="cl-line-note" role="alert">
          {failed}
        </p>
      )}
      <div className="cl-actions">
        <button type="button" className="pv-btn line" disabled={kind === null || saving} onClick={add}>
          {saving ? words.adding : words.addConfirm}
        </button>
        <button type="button" className="pv-btn line" onClick={props.onCancel}>
          {words.cancel}
        </button>
      </div>
    </div>
  );
}
