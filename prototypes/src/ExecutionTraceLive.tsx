import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles/fonts";
import "../../src/styles/global.css";
import { applyThemeId } from "../../src/lib/theme/scheme";
import { ExecutionTraceReview } from "./ExecutionTraceReview";

applyThemeId("paper", "light");
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ExecutionTraceReview standalone />
  </StrictMode>,
);
