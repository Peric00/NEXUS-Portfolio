import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { removeLegacyServiceWorker } from "./legacyServiceWorker";
import { installNoZoom } from "./noZoom";
import "./styles.css";

installNoZoom();
void removeLegacyServiceWorker();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
