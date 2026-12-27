import type { MenuItem } from "./Menu";

/**
 * 搜索过滤（searchable 菜单用）：命中行保留；组头跟着走——组内有命中就带组头，
 * 组头名自己命中（按厂商搜）就整组保留。q 为空原样返回。
 */
export function filterMenuItems(items: readonly MenuItem[], q: string): MenuItem[] {
  if (q === "") return [...items];
  const hit = (label: string) => label.toLowerCase().includes(q);
  const out: MenuItem[] = [];
  let header: MenuItem | null = null;
  let all: MenuItem[] = [];
  let matched: MenuItem[] = [];
  const flush = () => {
    if (header !== null) {
      if (hit(header.label)) out.push(header, ...all);
      else if (matched.length > 0) out.push(header, ...matched);
    } else {
      out.push(...matched);
    }
    header = null;
    all = [];
    matched = [];
  };
  for (const item of items) {
    if (item.rule === true) continue;
    if (item.header === true) {
      flush();
      header = item;
    } else {
      all.push(item);
      if (hit(item.label) || (item.searchText !== undefined && hit(item.searchText))) matched.push(item);
    }
  }
  flush();
  return out;
}

export interface MenuSection {
  id: string;
  title: string;
  items: readonly MenuItem[];
}

/** 一节一个组头，空的那节连组头一起不出 */
export function menuSections(sections: readonly MenuSection[]): MenuItem[] {
  return sections.flatMap((section) =>
    section.items.length === 0 ? [] : [{ id: section.id, label: section.title, header: true }, ...section.items],
  );
}
