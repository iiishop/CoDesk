import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/shell.css";
import "./styles/m1.css";
import "./styles/m2a.css";
import "./styles/m2b.css";
import "./styles/m3.css";
import "./styles/m4.css";
import "./styles/profiles.css";
import "./styles/layers.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
