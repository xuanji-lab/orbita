import "./me-group.css";
import { useLayoutEffect, useRef, useState } from "react";
import { PERSON_NAME_MAX, personNameProblem } from "@shared/remote-setup";
import { api } from "../../api";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { useT } from "../../locale";
import { Icon } from "../../shell/Icon";
import { PanelButton } from "../../shell/RightPanel";
import { PICTURE_ACCEPT } from "../remote/person-picture-image.ts";
import { PersonAvatar } from "../remote/PersonAvatar.tsx";
import { meRenameNote } from "../remote/me-name-view.ts";
import { publishMeProfile, useMeProfile } from "../remote/useMeProfile.ts";
import { usePersonPictures } from "../remote/usePersonPictures.ts";
import { usePictureEdit } from "../remote/usePictureEdit.ts";
import { AlertText, SettingGroup, SettingRow } from "./SettingRow";

/** 设置 › 通用的第一组：一个名字、一张图，没加入任何互联电脑也能设 */
export function MeGroup() {
  const t = useT();
  const words = t.settings.me;
  return (
    <SettingGroup label={words.group}>
      <MeNameRow />
      <MePictureRow />
    </SettingGroup>
  );
}

/** 同互联卡里的 InlineField：改了才出「保存」，Enter 存，Esc 退回 */
function MeNameRow() {
  const t = useT();
  const words = t.settings.me;
  const profile = useMeProfile();
  const saved = profile.name ?? "";
  const [draft, setDraft] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  useLayoutEffect(() => setDraft(saved), [saved]);
  const dirty = draft !== saved;
  const problem = personNameProblem(draft);
  const canSave = dirty && problem === null && draft.trim() !== saved;
  const hint =
    failure ??
    (!dirty || problem === null || problem === "empty"
      ? null
      : problem === "too-long"
        ? t.cloud.identityNameProblem["too-long"](PERSON_NAME_MAX)
        : t.cloud.identityNameProblem[problem]);
  const note = meRenameNote(profile, words);
  const save = (): void => {
    if (!canSave || busy) return;
    setBusy(true);
    setFailure(null);
    void api.meProfile
      .setName(draft.trim())
      .then((result) => {
        if (result.ok) {
          publishMeProfile(result.profile);
          setDraft(result.profile.name ?? "");
        } else setFailure(result.detail);
      })
      .catch((cause: unknown) => setFailure(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <SettingRow
      name={words.name}
      info={words.nameInfo}
      note={
        hint !== null ? (
          <span className="set-row-desc">
            <AlertText>{hint}</AlertText>
          </span>
        ) : note !== null ? (
          <span className="set-row-desc" role="status">
            {note}
          </span>
        ) : undefined
      }
    >
      <span className="set-inline set-me-ctl">
        {(dirty || busy) && (
          <PanelButton onClick={save} disabled={!canSave || busy}>
            {busy && <Icon name="loader-circle" size={13} spin />}
            {t.cloud.cards.action.save}
          </PanelButton>
        )}
        <input
          className="text-field set-me-name"
          value={draft}
          spellCheck={false}
          aria-label={words.name}
          aria-invalid={hint !== null || undefined}
          placeholder={t.cloud.identityPlaceholder}
          onChange={(event) => {
            setDraft(event.target.value);
            setFailure(null);
          }}
          onKeyDown={(event) => {
            if (isFieldSubmitKey(event, "enter")) {
              event.preventDefault();
              save();
            } else if (event.key === "Escape" && !event.nativeEvent.isComposing && dirty) {
              event.preventDefault();
              setDraft(saved);
              setFailure(null);
            }
          }}
        />
      </span>
    </SettingRow>
  );
}

function MePictureRow() {
  const t = useT();
  const words = t.settings.me;
  const picture = t.cloud.members.picture;
  const profile = useMeProfile();
  const pictures = usePersonPictures();
  const { busy, problem, take, clear } = usePictureEdit();
  const input = useRef<HTMLInputElement | null>(null);
  return (
    <SettingRow
      name={words.picture}
      info={words.pictureInfo}
      note={
        problem !== null ? (
          <span className="set-row-desc">
            <AlertText>{problem}</AlertText>
          </span>
        ) : undefined
      }
    >
      <span className="set-inline set-me-ctl">
        <PersonAvatar name={profile.name ?? ""} size={28} picture={pictures.mine ?? undefined} />
        <PanelButton onClick={() => input.current?.click()} disabled={busy}>
          {busy && <Icon name="loader-circle" size={13} spin />}
          {words.choose}
        </PanelButton>
        {pictures.mine !== null && (
          <PanelButton onClick={clear} disabled={busy}>
            {words.remove}
          </PanelButton>
        )}
        <input
          ref={input}
          type="file"
          accept={PICTURE_ACCEPT}
          hidden
          aria-label={picture.choose}
          onChange={(event) => {
            const file = event.target.files?.[0] ?? null;
            event.target.value = "";
            take(file);
          }}
        />
      </span>
    </SettingRow>
  );
}
