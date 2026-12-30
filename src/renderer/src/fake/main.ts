/**
 * 浏览器假后端的入口（fake.html 加载它）：先装假桥，再加载真正的应用入口。
 * 两个 import 的顺序就是求值顺序，不能调换（见 install.ts）。
 */
import "./install.ts";
import "../main.tsx";
