import { expect, it, vi } from "vitest";
import { App, Editor, Notice } from "obsidian";
import { buildErrorCallout } from "../callout";
import { prepareCanvasCallout } from "../canvas-trigger";
import { PiClient } from "../pi-client";
import { InlinePiSuggest } from "../suggest";
import { DEFAULT_SETTINGS } from "../types";

it.each(["markdown", "canvas"])("shows a failed start in the %s callout and a notice", async (surface) => {
	Notice.reset();
	const app = new App();
	const client = new PiClient({ workingDirectory: __dirname, timeoutMs: 0 });
	vi.spyOn(client, "ensureSpawned").mockRejectedValue(new Error("pi unavailable"));
	const plugin = {
		app,
		settings: DEFAULT_SETTINGS,
		getPiClient: () => client,
		getAbortWatcher: () => ({ registerPendingCallout: vi.fn() }),
		saveSettings: vi.fn(),
	};
	const editor = new Editor();
	let text = ";;q";
	editor.getCursor = () => ({ line: 0, ch: 3 });
	editor.getLine = (n) => text.split("\n")[n] ?? "";
	editor.lineCount = () => text.split("\n").length;
	editor.getValue = () => text;
	editor.replaceRange = (replacement) => { text = replacement; };

	if (surface === "canvas") {
		const node = { id: "n", child: { editor } };
		const canvas = { nodes: new Map([["n", node]]) };
		const file = { path: "x.canvas" };
		app.workspace.getLeavesOfType = () => [{ view: { canvas, file } }];
		prepareCanvasCallout(plugin, file.path, editor);
		// The leaf closes before the rejected spawn is handled.
		app.vault._seed(file.path, JSON.stringify({ nodes: [{ id: "n", type: "text", text }] }));
		app.workspace.getLeavesOfType = () => [];
	} else {
		const suggest = new InlinePiSuggest(plugin);
		(suggest as any).context = { editor, file: { path: "x.md" }, start: { line: 0, ch: 0 } };
		suggest.selectSuggestion("q", {} as MouseEvent);
	}

	await new Promise((resolve) => setTimeout(resolve, 0));
	const rendered = surface === "canvas" ? JSON.parse(app.vault._read("x.canvas")!).nodes[0].text : text;
	expect(rendered.trim()).toBe(buildErrorCallout("q", "pi unavailable"));
	expect(Notice.instances.map((n) => n.message)).toEqual([expect.stringContaining("pi unavailable")]);
});
