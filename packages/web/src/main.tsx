import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, createAppState } from "./app.js";
import "./styles.css";

const state = createAppState();
createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App {...state} />
  </StrictMode>,
);
