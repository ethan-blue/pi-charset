import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { renderDiff, type Theme } from "@earendil-works/pi-coding-agent";

export type EditPreview = { diff?: string; error?: string };
export type PreviewState = {
  box?: Box;
  key?: string;
  pending?: boolean;
  preview?: EditPreview;
  revision?: number;
};

export function renderEditPreview(
  filePath: string | undefined,
  key: string | undefined,
  begin: () => Promise<EditPreview>,
  theme: Theme,
  context: { state: PreviewState; outputPad?: number; argsComplete: boolean; executionStarted?: boolean; invalidate: () => void },
): Box {
  const state = context.state;
  const box = state.box ??= new Box(context.outputPad ?? 1, 1, (s) => theme.bg("toolPendingBg", s));
  if (state.key !== key) {
    state.key = key;
    state.preview = undefined;
    state.pending = false;
    state.revision = (state.revision ?? 0) + 1;
  }
  box.clear();
  box.addChild(new Text(`${theme.fg("toolTitle", theme.bold("edit"))} ${filePath ?? "(no path)"}`, 0, 0));
  if (state.preview) {
    const { error, diff } = state.preview;
    let body = error ? theme.fg("error", error) : diff;
    if (!error && diff) {
      try { body = renderDiff(diff, { filePath }); } catch { /* Plain text also works outside the TUI. */ }
    }
    if (body) {
      box.addChild(new Spacer(1));
      box.addChild(new Text(body, 0, 0));
    }
  }
  if (context.argsComplete && key && !state.preview && !state.pending && !context.executionStarted) {
    const revision = state.revision;
    state.pending = true;
    void begin().then((preview) => {
      if (state.revision !== revision) return;
      state.pending = false;
      state.preview = preview;
      context.invalidate();
    });
  }
  return box;
}
