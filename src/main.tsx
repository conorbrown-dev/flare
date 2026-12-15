import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { registerServiceWorker } from "./lib/notify";
import { forgetOldTheme, savedTheme, themeKey } from "./lib/storage";
import { applyTheme, roomFromPath } from "./lib/theme";
import "./index.css";

registerServiceWorker();

// Put this room's theme color on before anything draws (the opening screen stays orange),
// and follow a change made in another tab on the same room only.
forgetOldTheme();
const themeRoom = roomFromPath(location.pathname);
applyTheme(savedTheme(themeRoom));
if (themeRoom) window.addEventListener("storage", (e) => { if (e.key === themeKey(themeRoom)) applyTheme(e.newValue); });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
