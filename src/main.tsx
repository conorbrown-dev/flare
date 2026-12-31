import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { registerServiceWorker } from "./lib/notify";
import { launchRoom } from "./lib/recentRooms";
import { forgetOldTheme, lastRoom, savedTheme, themeKey } from "./lib/storage";
import { applyTheme, roomFromPath } from "./lib/theme";
import "./index.css";

registerServiceWorker();

// Opening the app (its icon opens "/") goes back to the room that was open last, quietly
// (no "joined" note), instead of the room list. "/?home" shows the room list.
const resume = launchRoom(location.pathname, location.search, lastRoom());
if (resume) location.replace(`/${resume}`);
else start();

function start() {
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
}
