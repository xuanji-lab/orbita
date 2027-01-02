import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CloudComputer, CloudProbe } from "@shared/remote-setup";
import { sameLine, type LineCheckDone, type LineChooseResult, type LinesView } from "@shared/remote-line";
import { api } from "../../api";
import { useT } from "../../locale.ts";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { Icon } from "../../shell/Icon";
import { Menu, type MenuItem } from "../../shell/Menu";
import type { CloudViewer } from "./cloud-view.ts";
import { addButtonsOf, addKindOf, lastResultsOf, lineActionBlocked, lineEditText, lineNameOf, lineRowsOf, measureOnOpen, redrawOf, remeasureEnabled, switchedViewOf, switchLineOf } from "./lines-panel.ts";
import { configUnreadableLine } from "./config-unreadable.ts";
import { followRun } from "./progress-run.ts";
import { RelaySteps } from "./RelaySteps.tsx";
import { removeAskOf } from "./relay-steps.ts";
import { eventsOfResults, lineFactOf, lineFactText, lineKindWordOf, measureStep, NO_MEASURE, panelAdviceOf, type MeasureRun } from "./line-progress.ts";

export function LinesPanel(props: {
  computer: CloudComputer;
  /** 本机记着的每一台（加中转站那几步要找人自己在同一台电脑上的登录） */
  computers: readonly CloudComputer[];
  probe: CloudProbe | undefined;
  viewer: CloudViewer;
  onInUse: (result: LineCheckDone) => void;
  onMeasuring: (measuring: boolean) => void;
  /** 刚加完换过来：不管多新都量一遍 */
  asked: boolean;
  onAskTaken: () => void;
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
  /** 正在删的那一条：那一行的事实格说正在移除 */
  const [removing, setRemoving] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [adding, setAdding] = useState<"address" | "relay" | null>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const askedRef = useRef(props.asked);
  askedRef.current = props.asked;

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
    setRemoving(address);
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
        } else setNote(lineEditText(result.failure, computer.name, t.cloud.route, words, configUnreadableLine(t)));
      })
      .catch(() => setNote(words.failed.offline))
      .finally(() => {
        setBusy(null);
        setRemoving(null);
      });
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
  const blocked = lineActionBlocked(busy, measuring);
  const addButtons = listed === null ? null : addButtonsOf(listed.add, adding !== null, false);
  const lastOf = (address: string): LineCheckDone | null => view?.lines.find((line) => sameLine(line.line.address, address))?.last ?? null;
  const kinds = listed?.rows.map((row) => row.kind) ?? [];
  const addItems: MenuItem[] = [
    ...(addButtons?.address === true ? [{ id: "address", label: words.addAddress, onSelect: () => setAdding("address") }] : []),
    ...(addButtons?.relay === true ? [{ id: "relay", label: words.addRelay, onSelect: () => setAdding("relay") }] : []),
  ];
  const menuOf = (address: string): MenuItem[] =>
    asking === address
      ? [
          { id: "ask", label: removeAskOf(view?.lines.find((line) => sameLine(line.line.address, address))?.line ?? { kind: "direct", address }, computer.name, words), fact: true },
          { id: "cancel", label: words.removeKeep, icon: "x", keepOpen: true, onSelect: () => setAsking(null) },
          { id: "confirm", label: words.removeConfirm, icon: "trash-2", danger: true, disabled: busy !== null, onSelect: () => remove(address) },
        ]
      : [{ id: "remove", label: words.remove, icon: "trash-2", danger: true, keepOpen: true, onSelect: () => setAsking(address) }];
  return (
    <div className="cl-lines-panel">
      {change !== null && <p className="cl-step-say cl-switch">{change}</p>}
      {listed !== null && (
        <ul className="cl-rows cl-lines">
          {listed.rows.map((row) => {
            const last = lastOf(row.address);
            const fact = lineFactOf(row.address, last, run);
            const shared = kinds.filter((kind) => kind === row.kind).length > 1;
            return (
              <li key={row.address} className="cl-row cl-line" data-in-use={row.inUse || undefined} data-fact={fact.kind}>
                <span className="cl-row-name cl-line-kind" title={row.address}>
                  {shared ? `${lineKindWordOf(row.kind, last, m)} ${row.address}` : lineKindWordOf(row.kind, last, m)}
                </span>
                <span className="cl-row-fact cloud-secondary">{removing === row.address ? t.remoteFolders.removing : lineFactText(fact, m, words)}</span>
                <span className="cl-row-end">
                  {row.action === "in-use" ? (
                    <span className="cloud-secondary">{words.inUse}</span>
                  ) : row.action === "back" ? (
                    <button type="button" className="pv-btn line" disabled={blocked} onClick={back}>
                      {busy === "back" ? t.cloud.relaySteps.busy.line : words.back}
                    </button>
                  ) : (
                    <button type="button" className="pv-btn line" disabled={blocked} onClick={() => choose(row.address)}>
                      {busy === row.address && removing === null ? t.cloud.relaySteps.busy.line : words.choose}
                    </button>
                  )}
                  {listed.menuColumn &&
                    (row.remove ? (
                      <Menu
                        items={menuOf(row.address)}
                        align="end"
                        panelMinWidth={200}
                        panelMaxWidth={280}
                        onOpenChange={(open) => {
                          if (!open) setAsking((was) => (was === row.address ? null : was));
                        }}
                        trigger={({ open, toggle }) => (
                          <button
                            type="button"
                            className="quiet-control cl-more"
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
                    ) : (
                      <span className="cl-more-slot" aria-hidden="true" />
                    ))}
                </span>
              </li>
            );
          })}
          <li className="cl-row cl-row-last" data-row="advice">
            <span className="cl-row-fact cloud-secondary" role="status">
              {measuring ? t.cloud.cards.busy.lines : (advice ?? "")}
            </span>
            <span className="cl-row-end">
              {addItems.length > 0 && (
                <Menu
                  items={addItems}
                  align="end"
                  panelMinWidth={160}
                  trigger={({ open, toggle }) => (
                    <button type="button" className="pv-btn line" data-add-line aria-expanded={open} onClick={toggle}>
                      {words.addLine}
                    </button>
                  )}
                />
              )}
              <button type="button" className="pv-btn line" data-remeasure disabled={!remeasureEnabled(measuring, false) || busy !== null} onClick={measure}>
                {words.remeasure}
              </button>
            </span>
          </li>
        </ul>
      )}
      {note !== null && (
        <p className="cl-step-say" data-bad role="alert">
          {note}
        </p>
      )}
      {adding === "address" && listed?.add.address === true && <AddAddress computer={computer} onAdded={added} onCancel={() => setAdding(null)} />}
      {adding === "relay" && listed?.add.relay === true && props.probe !== undefined && props.probe.reachable && (
        <div className="cl-add-line" data-kind="relay">
          <RelaySteps computer={computer} computers={props.computers} probe={props.probe} viewer={props.viewer} lines={view?.lines.map((line) => line.line) ?? []} onAdded={added} onCancel={() => setAdding(null)} />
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
        else setFailed(lineEditText(result.failure, computer.name, t.cloud.route, words, configUnreadableLine(t)));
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
      {address.trim() !== "" && <p className="cl-step-say">{kind === null ? words.addressInvalid : words.hint[kind]}</p>}
      {failed !== null && (
        <p className="cl-step-say" data-bad role="alert">
          {failed}
        </p>
      )}
      <div className="cl-step-actions">
        <button type="button" className="pv-btn line" onClick={props.onCancel}>
          {words.cancel}
        </button>
        <button type="button" className="pv-btn line" disabled={kind === null || saving} onClick={add}>
          {saving ? words.adding : words.addConfirm}
        </button>
      </div>
    </div>
  );
}
