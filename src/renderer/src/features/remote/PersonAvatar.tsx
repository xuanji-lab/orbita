import { avatarInitial } from "./person-avatar.ts";

/**
 * 与型号头像（settings/ModelAvatar.tsx 的 .model-avatar）同一种方块，尺寸由调用方按它旁边的型号头像定。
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
