import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { registerServiceWorker } from "./lib/notify";
import { savedTheme } from "./lib/storage";
import { applyTheme } from "./lib/theme";
import "./index.css";

registerServiceWorker();

// Put the person's theme color on before anything draws, and follow a change made in another tab.
applyTheme(savedTheme());
window.addEventListener("storage", (e) => { if (e.key === "chat.theme") applyTheme(e.newValue); });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
