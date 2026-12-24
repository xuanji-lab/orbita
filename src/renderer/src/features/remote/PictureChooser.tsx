import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { useT } from "../../locale";
import { Icon } from "../../shell/Icon";
import { avatarInitial } from "./person-avatar.ts";
import { pickPictureFile, PICTURE_ACCEPT, preparePicture, type PictureProblem } from "./person-picture-image.ts";
import { PersonAvatar } from "./PersonAvatar.tsx";
import { publishPersonPictures, usePersonPictures } from "./usePersonPictures.ts";

/**
 * 换我的头像（成员卡里就地展开的一块）：选一张图、拖进来、或粘贴。图在本机裁好缩好再交给主进程；
 * 本机存下就算换好了，传到各台互联电脑在后台做。name 是我在这台互联电脑上的名字（没有图时画它的首字）
 */
export function PictureChooser(props: { name: string; onClose: () => void }) {
  const t = useT();
  const words = t.cloud.members.picture;
  const pictures = usePersonPictures();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const problemText = (kind: PictureProblem): string => (kind === "format" ? words.format : kind === "too-large" ? words.tooLarge : words.unreadable);

  const take = (file: Blob | null): void => {
    if (file === null || busy) return;
    setBusy(true);
    setProblem(null);
    void preparePicture(file)
      .then(async (prepared) => {
        if (!prepared.ok) {
          setProblem(problemText(prepared.problem));
          return;
        }
        const result = await api.remotePictures.set(prepared.bytes);
        if (result.ok) publishPersonPictures(result.pictures);
        else setProblem(words.failed(result.detail));
      })
      .catch((cause: unknown) => setProblem(words.failed(cause instanceof Error ? cause.message : String(cause))))
      .finally(() => setBusy(false));
  };
  const takeRef = useRef(take);
  takeRef.current = take;

  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      const files = [...(event.clipboardData?.files ?? [])];
      if (files.length === 0) return;
      event.preventDefault();
      takeRef.current(pickPictureFile(files));
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);

  const clear = (): void => {
    setBusy(true);
    setProblem(null);
    void api.remotePictures
      .clear()
      .then((result) => {
        if (result.ok) publishPersonPictures(result.pictures);
        else setProblem(words.failed(result.detail));
      })
      .catch((cause: unknown) => setProblem(words.failed(cause instanceof Error ? cause.message : String(cause))))
      .finally(() => setBusy(false));
  };

  return (
    <div
      className="cloud-picture-chooser"
      data-over={over || undefined}
      data-busy={busy || undefined}
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setOver(false);
        take(pickPictureFile([...event.dataTransfer.files]));
      }}
    >
      <PersonAvatar name={props.name} size={64} picture={pictures.mine ?? undefined} />
      <div className="cloud-picture-body">
        <p className="cloud-picture-hint">{words.hint}</p>
        <div className="cloud-picture-actions">
          <button type="button" className="pv-btn sm" disabled={busy} onClick={() => input.current?.click()}>
            {words.choose}
          </button>
          {pictures.mine !== null && (
            <button type="button" className="pv-btn sm" disabled={busy} onClick={clear}>
              {words.remove(avatarInitial(props.name))}
            </button>
          )}
          <button type="button" className="pv-btn sm" onClick={props.onClose}>
            {words.done}
          </button>
          {busy && (
            <span className="cloud-field-hint">
              <Icon name="loader-circle" size={12} spin /> {words.saving}
            </span>
          )}
        </div>
        <span className="cloud-field-hint">{words.drop}</span>
        {problem !== null && (
          <span className="cloud-field-hint" data-bad role="alert">
            {problem}
          </span>
        )}
      </div>
      <input
        ref={input}
        type="file"
        accept={PICTURE_ACCEPT}
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0] ?? null;
          event.target.value = "";
          take(file);
        }}
      />
    </div>
  );
}
