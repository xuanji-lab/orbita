import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { IconLab } from "../features/settings/app-icon/IconLab";
import "../styles.css";

const params = new URLSearchParams(window.location.search);
document.documentElement.dataset["theme"] = params.get("theme") === "black" ? "black" : "light";
document.documentElement.lang = "zh-CN";

const container = document.getElementById("root");
if (container === null) throw new Error("root container missing in icon-lab.html");

createRoot(container).render(
  <StrictMode>
    <IconLab />
  </StrictMode>,
);
