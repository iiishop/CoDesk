import React, { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { MarkdownEditor } from "../src/editor/MarkdownEditor";
import "../src/styles/tokens.css";

import { sample, sampleImage } from "./editorSample";

function Fixture() {
  const [value, change] = useState(sample);
  const [mode, switchMode] = useState<"rich" | "source">("rich");
  return (
    <MarkdownEditor
      value={value}
      mode={mode}
      onModeChange={switchMode}
      onChange={(next) => {
        console.info("draft", next);
        change(next);
      }}
      entities={[]}
      resolvedNames={{}}
      onClickEntityRef={(id) => console.info("entity", id)}
      images={{
        archive: async () =>
          "assets/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png",
        read: async () => {
          return sampleImage();
        },
      }}
    />
  );
}
createRoot(document.querySelector("main")!).render(
  <StrictMode>
    <Fixture />
  </StrictMode>,
);
