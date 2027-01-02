import "./me-group.css";
import { useLayoutEffect, useRef, useState } from "react";
import { PERSON_NAME_MAX } from "@shared/remote-setup";
import { api } from "../../api";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { useT } from "../../locale";
import { Icon } from "../../shell/Icon";
import { Menu } from "../../shell/Menu";
import { configUnreadableLine } from "../remote/config-unreadable.ts";
import { PICTURE_ACCEPT } from "../remote/person-picture-image.ts";
import { PersonAvatar } from "../remote/PersonAvatar.tsx";
import { meNameCommitOf, meRenameNote, type MeNameCommit } from "../remote/me-name-view.ts";
import { publishMeProfile, useMeProfile } from "../remote/useMeProfile.ts";
import { usePersonPictures } from "../remote/usePersonPictures.ts";
import { usePictureEdit } from "../remote/usePictureEdit.ts";
import { AlertText, SettingGroup, SettingRow } from "./SettingRow";

/** 设置 › 通用的第一组：一行，左边是我的图（点它换），右边是名字（Enter 或离开时存）。没加入任何互联电脑也能设 */
export function MeGroup() {
  const t = useT();
  return (
    <SettingGroup label={t.settings.me.group}>
      <MeRow />
    </SettingGroup>
  );
}

function MeRow() {
  const t = useT();
  const words = t.settings.me;
  const profile = useMeProfile();
  const pictures = usePersonPictures();
  const edit = usePictureEdit();
  const saved = profile.name ?? "";
  const [draft, setDraft] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  useLayoutEffect(() => setDraft(saved), [saved]);
  const commit = meNameCommitOf(draft, saved, "enter");
  const problem = tried && commit.kind === "invalid" ? commit.problem : null;
  const alert =
    edit.problem ??
    failure ??
    (problem === null ? null : problem === "too-long" ? t.cloud.identityNameProblem["too-long"](PERSON_NAME_MAX) : t.cloud.identityNameProblem[problem]);
  const note = meRenameNote(profile, words);

  const apply = (step: MeNameCommit): void => {
    if (step.kind === "none") return;
    if (step.kind === "revert") {
      setDraft(saved);
      setTried(false);
      return;
    }
    if (step.kind === "invalid") {
      setTried(true);
      return;
    }
    if (busy) return;
    setBusy(true);
    setTried(false);
    setFailure(null);
    void api.meProfile
      .setName(step.name)
      .then((result) => {
        if (result.ok) {
          publishMeProfile(result.profile);
          setDraft(result.profile.name ?? "");
        } else setFailure(result.failure === "config-damaged" ? configUnreadableLine(t) : result.detail);
      })
      .catch((cause: unknown) => setFailure(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <SettingRow
      className="set-me-row"
      name={<MePicture name={saved} picture={pictures.mine ?? undefined} edit={edit} />}
      below={
        alert !== null ? (
          <span className="set-row-desc set-me-note">
            <AlertText>{alert}</AlertText>
          </span>
        ) : note !== null ? (
          <span className="set-row-desc set-me-note" role="status">
            {note}
          </span>
        ) : undefined
      }
    >
      <input
        className="text-field set-me-name"
        value={draft}
        spellCheck={false}
        aria-label={words.name}
        aria-invalid={problem !== null || undefined}
        aria-busy={busy || undefined}
        placeholder={t.cloud.identityPlaceholder}
        onChange={(event) => {
          setDraft(event.target.value);
          setFailure(null);
        }}
        onBlur={() => apply(meNameCommitOf(draft, saved, "blur"))}
        onKeyDown={(event) => {
          if (isFieldSubmitKey(event, "enter")) {
            event.preventDefault();
            apply(meNameCommitOf(draft, saved, "enter"));
          } else if (event.key === "Escape" && !event.nativeEvent.isComposing && draft !== saved) {
            event.preventDefault();
            setDraft(saved);
            setTried(false);
            setFailure(null);
          }
        }}
      />
    </SettingRow>
  );
}

/** 图本身就是按钮：还没有图时点它选一张；有图时点它出一个小菜单（换一张… / 去掉）。存的时候原地转圈，不变大小 */
function MePicture(props: { name: string; picture: string | undefined; edit: ReturnType<typeof usePictureEdit> }) {
  const t = useT();
  const words = t.settings.me;
  const { busy, take, clear } = props.edit;
  const input = useRef<HTMLInputElement | null>(null);
  const choose = (): void => input.current?.click();
  const face = (
    <>
      <PersonAvatar name={props.name} size={48} picture={props.picture} />
      {busy && (
        <span className="set-me-busy" aria-hidden="true">
          <Icon name="loader-circle" size={14} spin />
        </span>
      )}
    </>
  );
  return (
    <>
      {props.picture === undefined ? (
        <button type="button" className="set-me-picture" aria-label={words.choose} aria-busy={busy || undefined} disabled={busy} onClick={choose}>
          {face}
        </button>
      ) : (
        <Menu
          panelMinWidth={120}
          items={[
            { id: "replace", label: words.replace, onSelect: choose },
            { id: "remove", label: words.remove, onSelect: clear },
          ]}
          trigger={({ open, toggle }) => (
            <button
              type="button"
              className="set-me-picture"
              aria-label={words.picture}
              aria-haspopup="menu"
              aria-expanded={open}
              aria-busy={busy || undefined}
              disabled={busy}
              onClick={toggle}
            >
              {face}
            </button>
          )}
        />
      )}
      <input
        ref={input}
        type="file"
        accept={PICTURE_ACCEPT}
        hidden
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0] ?? null;
          event.target.value = "";
          take(file);
        }}
      />
    </>
  );
}
