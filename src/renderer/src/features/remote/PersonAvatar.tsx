import { avatarInitial } from "./person-avatar.ts";

/**
 * 一个人的方头像（2026-12-24）：与型号头像（settings/ModelAvatar.tsx 的 .model-avatar）同一种方块——同样的圆角、淡边、muted 底，
 * 尺寸由调用方按它旁边的型号头像定（成员卡 32 = 两行的型号菜单行，对话里也是 32）。
 * picture 是这人配的图（成员卡与互联会话传，取自 usePersonPictures），给了就画图，没给写名字的第一个字。
 * 只是装饰：名字总在旁边写着，所以读屏跳过它
 */
export function PersonAvatar(props: { name: string; size: number; picture?: string }) {
  const box = { width: props.size, height: props.size };
  if (props.picture !== undefined) {
    return (
      <span className="person-avatar has-picture" aria-hidden="true" style={box}>
        <img src={props.picture} alt="" draggable={false} />
      </span>
    );
  }
  return (
    <span className="person-avatar" aria-hidden="true" style={box} data-size={props.size >= 32 ? "lg" : "sm"}>
      {avatarInitial(props.name)}
    </span>
  );
}
