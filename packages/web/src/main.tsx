import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, createAppState } from "./app.js";
import { keepPlanFromAddress } from "./lib/plan.js";
import { applyTheme } from "./lib/theme.js";
import "./styles.css";

applyTheme();
keepPlanFromAddress();
const state = createAppState();
createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App {...state} />
  </StrictMode>,
);
