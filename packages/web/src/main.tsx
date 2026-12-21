import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, createAppState } from "./app.js";
import { keepPlanFromAddress } from "./lib/plan.js";
import "./styles.css";

keepPlanFromAddress();
const state = createAppState();
createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App {...state} />
  </StrictMode>,
);
