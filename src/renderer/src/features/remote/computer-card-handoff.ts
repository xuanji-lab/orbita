/**
 * 选模型卡片里一个用不了的跑的人，点了去 设置 › 互联，把那台电脑的卡打开：卡片只指路，修在那张卡上做。
 * 设置页没开着时先收着，开了再拿走（只给一次）。
 */
let handed: string | null = null;
const listeners = new Set<() => void>();

export function handOffComputerCard(name: string): void {
  handed = name;
  for (const listener of listeners) listener();
}

export function takeHandedComputerCard(): string | null {
  const name = handed;
  handed = null;
  return name;
}

export function onComputerCardHandoff(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
