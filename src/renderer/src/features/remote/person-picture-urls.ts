/**
 * 主进程给的头像图字节 → 画得出来的 URL。字节是别人的：每一份在这里按 isPersonPictureBytes 再查一遍，
 * 过了的才交给 makeUrl（界面里是 URL.createObjectURL 造的 blob:，测试里注入）；没过的当没有图，画首字
 */
import { isPersonPictureBytes, personPictureFormat, personPictureMime, type PersonPictures } from "../../../../shared/remote-pictures.ts";

export interface PictureUrls {
  /** 我自己的图；null = 没设 */
  mine: string | null;
  /** 一台互联电脑上一个人的图（host = 互联电脑的显示名）；没有是 undefined */
  of: (host: string, personId: string) => string | undefined;
  /** 造出来的全部 URL（换下一份时收回） */
  urls: readonly string[];
}

export const NO_PICTURES: PictureUrls = { mine: null, of: () => undefined, urls: [] };

function urlOf(bytes: Uint8Array, makeUrl: (bytes: Uint8Array, mime: string) => string): string | null {
  if (!isPersonPictureBytes(bytes)) return null;
  const format = personPictureFormat(bytes);
  return format === null ? null : makeUrl(bytes, personPictureMime(format));
}

export function pictureUrlsOf(pictures: PersonPictures, makeUrl: (bytes: Uint8Array, mime: string) => string): PictureUrls {
  const urls: string[] = [];
  const mine = pictures.mine === null ? null : urlOf(pictures.mine, makeUrl);
  if (mine !== null) urls.push(mine);
  const byPerson = new Map<string, string>();
  for (const picture of pictures.people) {
    const url = urlOf(picture.bytes, makeUrl);
    if (url === null) continue;
    urls.push(url);
    byPerson.set(`${picture.host}\n${picture.personId}`, url);
  }
  return { mine, of: (host, personId) => byPerson.get(`${host}\n${personId}`), urls };
}

/** 一个人在这台互联电脑上的头像：是我就画本机那一份（与同事看到的是同一张），别人按名单查 */
export function pictureOf(pictures: PictureUrls, host: string, personId: string, meId: string | null): string | undefined {
  if (meId !== null && personId === meId) return pictures.mine ?? undefined;
  return pictures.of(host, personId);
}
