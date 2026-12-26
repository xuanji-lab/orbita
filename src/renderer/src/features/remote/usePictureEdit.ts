/** 换 / 去掉我的图：成员页的 PictureChooser 与设置 › 通用 › 「我」同一份做法，存的是同一张 */
import { useState } from "react";
import { api } from "../../api";
import { useT } from "../../locale";
import { preparePicture, type PictureProblem } from "./person-picture-image.ts";
import { publishPersonPictures } from "./usePersonPictures.ts";

export function usePictureEdit(): { busy: boolean; problem: string | null; take: (file: Blob | null) => void; clear: () => void } {
  const words = useT().cloud.members.picture;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const problemText = (kind: PictureProblem): string => (kind === "format" ? words.format : kind === "too-large" ? words.tooLarge : words.unreadable);
  const failed = (cause: unknown): void => setProblem(words.failed(cause instanceof Error ? cause.message : String(cause)));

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
      .catch(failed)
      .finally(() => setBusy(false));
  };

  const clear = (): void => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    void api.remotePictures
      .clear()
      .then((result) => {
        if (result.ok) publishPersonPictures(result.pictures);
        else setProblem(words.failed(result.detail));
      })
      .catch(failed)
      .finally(() => setBusy(false));
  };

  return { busy, problem, take, clear };
}
