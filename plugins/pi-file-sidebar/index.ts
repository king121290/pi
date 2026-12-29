/**
 * File sidebar for pi: a project file tree docked to one side of the TUI.
 *
 * In fullscreen mode (pi's default) it is a real column: the conversation narrows to make room.
 * In regular mode the terminal owns the scrollback, so it is drawn as an overlay over the edge.
 *
 *   alt+e  or  /files        open the sidebar, or move focus between it and the editor
 *   /files left | right      dock side
 *   /files close             close it
 *
 * Enter on a file adds `@path` to the prompt (Enter again removes it); the sidebar stays open and
 * keeps focus, so several files can be picked in a row. Esc or Tab returns to the editor and
 * leaves the sidebar visible.
 */
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	decodePrintableKey,
	fuzzyFilter,
	HStack,
	isViewportTUI,
	matchesKey,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

const SHORTCUT = "alt+e";
/** Rows left free at the bottom so the editor and footer stay visible. */
const BOTTOM_RESERVE = 8;
const MIN_TERMINAL_WIDTH = 70;
const MAX_INDEXED_FILES = 20000;
const MAX_FILTER_RESULTS = 300;
const ALWAYS_HIDDEN = new Set([".git"]);
const WALK_SKIPPED = new Set([".git", "node_modules"]);

type Side = "left" | "right";

interface ThemeLike {
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	bold(text: string): string;
}

/** What the sidebar needs from whichever way it is mounted (layout column or overlay). */
interface SidebarHost {
	isFocused(): boolean;
	toEditor(): void;
	side(): Side;
	/** Rows the sidebar occupies. */
	height(): number;
	close(): void;
}

interface TreeNode {
	name: string;
	/** Path relative to the root, with forward slashes. */
	rel: string;
	isDir: boolean;
	depth: number;
	expanded: boolean;
	children?: TreeNode[];
}

interface Row {
	rel: string;
	isDir: boolean;
	depth: number;
	label: string;
	expanded: boolean;
	node?: TreeNode;
}

function run(cwd: string, command: string, args: string[]): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(command, args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 15000 }, (error, stdout) => {
			resolve(error ? undefined : stdout);
		});
	});
}

function mention(rel: string): string {
	return /\s/.test(rel) ? `@"${rel}"` : `@${rel}`;
}

function sidebarWidth(columns: number): number {
	return Math.max(30, Math.min(46, Math.floor(columns * 0.28)));
}

function sidebarHeight(rows: number): number {
	return Math.max(6, rows - BOTTOM_RESERVE);
}

function printable(data: string): string | undefined {
	const decoded = decodePrintableKey(data);
	if (decoded !== undefined) return decoded;
	const chars = [...data];
	if (chars.length !== 1) return undefined;
	const code = data.codePointAt(0) ?? 0;
	return code >= 32 && code !== 127 ? data : undefined;
}

class FileSidebar implements Component {
	private root: TreeNode = { name: "", rel: "", isDir: true, depth: -1, expanded: true };
	private rows: Row[] = [];
	private selected = 0;
	private scrollTop = 0;
	private showHidden = false;
	private filtering = false;
	private query = "";
	private allFiles: string[] | undefined;
	private ignored = new Set<string>();
	private gitMarks = new Map<string, string>();
	private dirtyDirs = new Set<string>();
	private loadToken = 0;
	private treeSelection: string | undefined;
	private closed = false;

	constructor(
		private readonly tui: TUI,
		private readonly theme: ThemeLike,
		private readonly cwd: string,
		private readonly ui: ExtensionContext["ui"],
		private readonly host: SidebarHost,
	) {
		void this.refresh();
	}

	dispose(): void {
		this.closed = true;
	}

	invalidate(): void {}

	/** Re-read every loaded directory and the git state, keeping expansion and selection. */
	async refresh(): Promise<void> {
		const token = ++this.loadToken;
		const expanded = new Set<string>();
		const collect = (node: TreeNode) => {
			for (const child of node.children ?? []) {
				if (child.isDir && child.expanded) {
					expanded.add(child.rel);
					collect(child);
				}
			}
		};
		collect(this.root);
		const selectedRel = this.rows[this.selected]?.rel;

		const [ignored] = await Promise.all([this.loadIgnored(), this.loadGitMarks()]);
		const root: TreeNode = { name: "", rel: "", isDir: true, depth: -1, expanded: true };
		this.ignored = ignored;
		const load = async (node: TreeNode): Promise<void> => {
			node.children = await this.readChildren(node);
			await Promise.all(
				node.children
					.filter((child) => child.isDir && expanded.has(child.rel))
					.map((child) => {
						child.expanded = true;
						return load(child);
					}),
			);
		};
		await load(root);
		if (token !== this.loadToken || this.closed) return;
		this.root = root;
		this.allFiles = undefined;
		this.rebuildRows(selectedRel);
		if (this.filtering) void this.loadAllFiles();
		this.tui.requestRender();
	}

	private async loadIgnored(): Promise<Set<string>> {
		const out = await run(this.cwd, "git", [
			"ls-files",
			"--others",
			"--ignored",
			"--exclude-standard",
			"--directory",
			"-z",
		]);
		const ignored = new Set<string>();
		for (const entry of (out ?? "").split("\0")) {
			if (entry) ignored.add(entry.endsWith("/") ? entry.slice(0, -1) : entry);
		}
		return ignored;
	}

	private async loadGitMarks(): Promise<void> {
		const [status, prefixOut] = await Promise.all([
			run(this.cwd, "git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
			run(this.cwd, "git", ["rev-parse", "--show-prefix"]),
		]);
		const marks = new Map<string, string>();
		const dirty = new Set<string>();
		const prefix = (prefixOut ?? "").trim();
		const entries = (status ?? "").split("\0");
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (!entry || entry.length < 4) continue;
			const code = entry.slice(0, 2);
			// A rename or copy is followed by its original path as a separate entry.
			if (code[0] === "R" || code[0] === "C") i++;
			let path = entry.slice(3);
			if (prefix) {
				if (!path.startsWith(prefix)) continue;
				path = path.slice(prefix.length);
			}
			const mark = code === "??" ? "?" : code.includes("D") ? "D" : code.includes("A") ? "A" : "M";
			marks.set(path, mark);
			const parts = path.split("/");
			for (let depth = 1; depth < parts.length; depth++) dirty.add(parts.slice(0, depth).join("/"));
		}
		this.gitMarks = marks;
		this.dirtyDirs = dirty;
	}

	private async readChildren(parent: TreeNode): Promise<TreeNode[]> {
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(join(this.cwd, parent.rel), { withFileTypes: true });
		} catch {
			return [];
		}
		const children: TreeNode[] = [];
		for (const entry of entries) {
			if (ALWAYS_HIDDEN.has(entry.name)) continue;
			children.push({
				name: entry.name,
				rel: parent.rel ? `${parent.rel}/${entry.name}` : entry.name,
				isDir: entry.isDirectory(),
				depth: parent.depth + 1,
				expanded: false,
			});
		}
		children.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
		return children;
	}

	private isHidden(node: TreeNode): boolean {
		if (this.showHidden) return false;
		return node.name.startsWith(".") || this.ignored.has(node.rel);
	}

	private rebuildRows(keepRel?: string): void {
		const previous = keepRel ?? this.rows[this.selected]?.rel;
		const rows: Row[] = [];
		if (this.filtering && this.query) {
			// A match in the file name ranks above one that only the directory part produces.
			const needle = this.query.toLowerCase();
			const rank = (file: string): number => {
				const name = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
				return name.startsWith(needle) ? 0 : name.includes(needle) ? 1 : 2;
			};
			const fuzzy = fuzzyFilter(this.allFiles ?? [], this.query, (file) => file);
			const matches = [0, 1, 2].flatMap((tier) => fuzzy.filter((file) => rank(file) === tier)).slice(0, MAX_FILTER_RESULTS);
			for (const rel of matches) rows.push({ rel, isDir: false, depth: 0, label: rel, expanded: false });
		} else {
			const walk = (node: TreeNode) => {
				for (const child of node.children ?? []) {
					if (this.isHidden(child)) continue;
					rows.push({
						rel: child.rel,
						isDir: child.isDir,
						depth: child.depth,
						label: child.name,
						expanded: child.expanded,
						node: child,
					});
					if (child.isDir && child.expanded) walk(child);
				}
			};
			walk(this.root);
		}
		this.rows = rows;
		const index = previous === undefined ? -1 : rows.findIndex((row) => row.rel === previous);
		this.selected = index >= 0 ? index : Math.min(this.selected, Math.max(0, rows.length - 1));
		if (this.filtering && this.query && index < 0) this.selected = 0;
	}

	private async loadAllFiles(): Promise<void> {
		if (this.allFiles) return;
		const token = this.loadToken;
		let files: string[] | undefined;
		const out = await run(this.cwd, "git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
		if (out !== undefined) {
			files = out.split("\0").filter(Boolean);
		} else {
			files = [];
			const walk = async (rel: string): Promise<void> => {
				if (files!.length >= MAX_INDEXED_FILES) return;
				let entries: import("node:fs").Dirent[];
				try {
					entries = await readdir(join(this.cwd, rel), { withFileTypes: true });
				} catch {
					return;
				}
				for (const entry of entries) {
					if (WALK_SKIPPED.has(entry.name)) continue;
					const child = rel ? `${rel}/${entry.name}` : entry.name;
					if (entry.isDirectory()) await walk(child);
					else if (files!.length < MAX_INDEXED_FILES) files!.push(child);
				}
			};
			await walk("");
		}
		if (token !== this.loadToken || this.closed) return;
		this.allFiles = files.slice(0, MAX_INDEXED_FILES);
		this.rebuildRows();
		this.tui.requestRender();
	}

	private async toggleDir(row: Row, expand?: boolean): Promise<void> {
		const node = row.node;
		if (!node) return;
		const next = expand ?? !node.expanded;
		if (next === node.expanded) return;
		node.expanded = next;
		if (next && !node.children) node.children = await this.readChildren(node);
		if (this.closed) return;
		this.rebuildRows(node.rel);
		this.tui.requestRender();
	}

	/** Add the file's `@path` to the prompt, or remove it when it is already there. */
	private toggleMention(rel: string): void {
		const token = mention(rel);
		const text = this.ui.getEditorText();
		const index = this.findMention(text, token);
		if (index >= 0) {
			let end = index + token.length;
			if (text[end] === " ") end++;
			this.ui.setEditorText(text.slice(0, index) + text.slice(end));
			return;
		}
		const needsSpace = text.length > 0 && !/\s$/.test(text);
		this.ui.pasteToEditor(`${needsSpace ? " " : ""}${token} `);
	}

	private findMention(text: string, token: string): number {
		let from = 0;
		while (from <= text.length) {
			const index = text.indexOf(token, from);
			if (index < 0) return -1;
			const after = text[index + token.length];
			const before = index > 0 ? text[index - 1] : undefined;
			if ((after === undefined || /\s/.test(after)) && (before === undefined || /\s/.test(before))) return index;
			from = index + 1;
		}
		return -1;
	}

	private activate(row: Row | undefined): void {
		if (!row) return;
		if (row.isDir) void this.toggleDir(row);
		else this.toggleMention(row.rel);
	}

	private move(delta: number): void {
		if (this.rows.length === 0) return;
		this.selected = Math.max(0, Math.min(this.rows.length - 1, this.selected + delta));
	}

	private bodyHeight(): number {
		return this.host.height() - 2;
	}

	private toEditor(): void {
		this.host.toEditor();
		this.tui.requestRender();
	}

	private setFiltering(on: boolean): void {
		if (on === this.filtering) return;
		// Leaving the filter returns to the row that was selected before it.
		const keep = on ? undefined : this.treeSelection;
		if (on) this.treeSelection = this.rows[this.selected]?.rel;
		this.filtering = on;
		this.query = "";
		if (on) void this.loadAllFiles();
		this.rebuildRows(keep);
	}

	handleInput(data: string): void {
		const page = Math.max(1, this.bodyHeight() - 1);
		if (matchesKey(data, SHORTCUT) || matchesKey(data, "tab")) {
			this.toEditor();
			return;
		}
		if (matchesKey(data, "up")) this.move(-1);
		else if (matchesKey(data, "down")) this.move(1);
		else if (matchesKey(data, "pageUp")) this.move(-page);
		else if (matchesKey(data, "pageDown")) this.move(page);
		else if (matchesKey(data, "enter")) this.activate(this.rows[this.selected]);
		else if (this.filtering) this.handleFilterInput(data);
		else this.handleTreeInput(data);
		this.tui.requestRender();
	}

	private handleFilterInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.setFiltering(false);
		} else if (matchesKey(data, "backspace")) {
			if (this.query) {
				this.query = [...this.query].slice(0, -1).join("");
				this.rebuildRows();
			} else {
				this.setFiltering(false);
			}
		} else {
			const char = printable(data);
			if (char === undefined) return;
			this.query += char;
			this.selected = 0;
			this.rebuildRows();
			this.selected = 0;
		}
	}

	private handleTreeInput(data: string): void {
		const row = this.rows[this.selected];
		if (matchesKey(data, "escape")) {
			this.toEditor();
			return;
		}
		if (matchesKey(data, "right")) {
			if (row?.isDir) {
				if (row.expanded) this.move(1);
				else void this.toggleDir(row, true);
			}
			return;
		}
		if (matchesKey(data, "left")) {
			this.collapseOrParent(row);
			return;
		}
		if (matchesKey(data, "home")) {
			this.selected = 0;
			return;
		}
		if (matchesKey(data, "end")) {
			this.selected = Math.max(0, this.rows.length - 1);
			return;
		}
		switch (printable(data)) {
			case "j":
				this.move(1);
				break;
			case "k":
				this.move(-1);
				break;
			case "l":
				if (row?.isDir) {
					if (row.expanded) this.move(1);
					else void this.toggleDir(row, true);
				}
				break;
			case "h":
				this.collapseOrParent(row);
				break;
			case " ":
				this.activate(row);
				break;
			case "g":
				this.selected = 0;
				break;
			case "G":
				this.selected = Math.max(0, this.rows.length - 1);
				break;
			case "/":
				this.setFiltering(true);
				break;
			case ".":
				this.showHidden = !this.showHidden;
				this.rebuildRows();
				break;
			case "r":
				void this.refresh();
				break;
			case "q":
				this.host.close();
				break;
		}
	}

	private collapseOrParent(row: Row | undefined): void {
		if (!row) return;
		if (row.isDir && row.expanded) {
			void this.toggleDir(row, false);
			return;
		}
		const parentRel = row.rel.includes("/") ? row.rel.slice(0, row.rel.lastIndexOf("/")) : undefined;
		if (parentRel === undefined) return;
		const index = this.rows.findIndex((candidate) => candidate.rel === parentRel);
		if (index >= 0) this.selected = index;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			const max = Math.max(0, this.rows.length - this.bodyHeight());
			this.scrollTop = Math.max(0, Math.min(max, this.scrollTop + (event.wheelDelta ?? 0)));
			this.selected = Math.max(
				this.scrollTop,
				Math.min(this.scrollTop + this.bodyHeight() - 1, this.selected),
			);
			return { handled: true };
		}
		if (event.type !== "click" || event.button !== "left") return undefined;
		const index = this.scrollTop + event.y - 1;
		if (event.y < 1 || index >= this.rows.length || event.y > this.bodyHeight()) return { focus: true };
		const wasSelected = index === this.selected;
		this.selected = index;
		if (wasSelected || (event.clickCount ?? 1) >= 2) this.activate(this.rows[index]);
		return { focus: true };
	}

	render(width: number): string[] {
		const theme = this.theme;
		const focused = this.host.isFocused();
		const height = this.host.height();
		const body = height - 2;
		const inner = Math.max(1, width - 1);
		const border = theme.fg(focused ? "accent" : "borderMuted", "│");
		const line = (content: string, selected = false): string => {
			const clipped = truncateToWidth(content, inner, "…");
			const padded = clipped + " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
			const cell = selected ? theme.bg("selectedBg", padded) : padded;
			return this.host.side() === "left" ? cell + border : border + cell;
		};

		if (this.selected < this.scrollTop) this.scrollTop = this.selected;
		if (this.selected >= this.scrollTop + body) this.scrollTop = this.selected - body + 1;
		this.scrollTop = Math.max(0, Math.min(this.scrollTop, Math.max(0, this.rows.length - body)));

		const title = this.filtering
			? ` ${theme.fg("accent", "/")}${this.query}${focused ? theme.fg("accent", "▏") : ""}`
			: ` ${theme.bold(theme.fg(focused ? "accent" : "muted", "FILES"))} ${theme.fg("dim", basename(this.cwd) || this.cwd)}`;
		const lines = [line(title)];

		const editorText = this.ui.getEditorText();
		for (let i = 0; i < body; i++) {
			const index = this.scrollTop + i;
			const row = this.rows[index];
			if (!row) {
				const empty =
					i === 0 && this.rows.length === 0
						? theme.fg("dim", this.filtering ? (this.allFiles ? " no matches" : " indexing…") : " (empty)")
						: "";
				lines.push(line(empty));
				continue;
			}
			const selected = focused && index === this.selected;
			const picked = !row.isDir && this.findMention(editorText, mention(row.rel)) >= 0;
			const mark = row.isDir ? (this.dirtyDirs.has(row.rel) ? "•" : "") : (this.gitMarks.get(row.rel) ?? "");
			const markColor = mark === "?" ? "success" : mark === "D" ? "error" : "warning";
			const icon = row.isDir ? (row.expanded ? "▾ " : "▸ ") : picked ? "✓ " : "  ";
			// Filter results show the file name first, so truncation cuts the directory and not the name.
			const slash = row.node ? -1 : row.label.lastIndexOf("/");
			let name = slash >= 0 ? row.label.slice(slash + 1) : row.label;
			if (row.isDir) name = theme.fg("accent", name);
			else if (picked) name = theme.fg("success", name);
			else if (this.ignored.has(row.rel) || basename(row.rel).startsWith(".")) name = theme.fg("dim", name);
			if (slash >= 0) name += theme.fg("dim", ` ${row.label.slice(0, slash)}`);
			const prefix = ` ${"  ".repeat(row.depth)}${picked ? theme.fg("success", icon) : theme.fg("dim", icon)}`;
			const suffix = mark ? ` ${theme.fg(markColor, mark)}` : "";
			const room = Math.max(1, inner - visibleWidth(prefix) - visibleWidth(suffix) - 1);
			lines.push(line(prefix + truncateToWidth(name, room, "…") + suffix, selected));
		}

		const hint = !focused
			? ` ${SHORTCUT} focus`
			: this.filtering
				? " ↵ pick · esc clear"
				: " ↵ pick · / find · . all · q close";
		lines.push(line(theme.fg("dim", hint)));
		return lines;
	}
}

const PROBE_WIDGET = "pi-file-sidebar:probe";

type FullscreenTui = TUI & {
	setLayoutRoot(component: Component | undefined): void;
	/** On pi's TUI class, not on the `TUI` interface. */
	getFocusedComponent(): Component | null;
};

function fullscreenOf(tui: TUI): FullscreenTui | undefined {
	if (!isViewportTUI(tui) || tui.mode !== "fullscreen") return undefined;
	return typeof (tui as Partial<FullscreenTui>).getFocusedComponent === "function" ? (tui as unknown as FullscreenTui) : undefined;
}

/**
 * Pi's current layout root. pi-tui has `setLayoutRoot()` but no getter, so this reads the field
 * behind it; when a pi update renames it the sidebar falls back to the overlay.
 */
function layoutRootOf(tui: FullscreenTui): Component | undefined {
	const root = (tui as unknown as { layoutRoot?: unknown }).layoutRoot;
	return root && typeof (root as Component).render === "function" ? (root as Component) : undefined;
}

/** The TUI instance, which extensions only receive inside component factories. */
function probeTui(ctx: ExtensionContext): Promise<TUI | undefined> {
	return new Promise((resolve) => {
		let settled = false;
		const settle = (tui: TUI | undefined) => {
			if (settled) return;
			settled = true;
			// Removing the widget from inside its own factory would re-enter pi's widget code.
			setTimeout(() => ctx.ui.setWidget(PROBE_WIDGET, undefined), 0);
			resolve(tui);
		};
		ctx.ui.setWidget(PROBE_WIDGET, (tui) => {
			settle(tui);
			return { render: () => [], invalidate() {} };
		});
		setTimeout(() => settle(undefined), 500);
	});
}

interface SplitMount {
	tui: FullscreenTui;
	wrapper: Component;
	original: Component;
	sidebar: FileSidebar;
	/** What had the keyboard before the sidebar took it: pi's editor. */
	editor: Component | null;
	active: boolean;
}

export default function fileSidebar(pi: ExtensionAPI): void {
	let side: Side = "right";
	let opening = false;

	// Fullscreen mode: a column in pi's layout.
	let split: SplitMount | undefined;

	// Regular mode: an overlay.
	let panel: FileSidebar | undefined;
	let handle: OverlayHandle | undefined;
	let finish: (() => void) | undefined;
	let terminal: TUI | undefined;

	const splitMounted = (): boolean => split !== undefined && layoutRootOf(split.tui) === split.wrapper;

	const closeSplit = () => {
		const mount = split;
		if (!mount) return;
		split = undefined;
		mount.active = false;
		mount.sidebar.dispose();
		if (mount.tui.getFocusedComponent() === mount.sidebar) mount.tui.setFocus(mount.editor);
		// Only undo our own wrapper: pi replaces the root itself when the TUI mode changes.
		if (layoutRootOf(mount.tui) === mount.wrapper) mount.tui.setLayoutRoot(mount.original);
		mount.tui.requestRender();
	};

	const openSplit = (ctx: ExtensionContext, tui: FullscreenTui, original: Component) => {
		const mount = { tui, original, editor: tui.getFocusedComponent(), active: true } as SplitMount;
		const host: SidebarHost = {
			isFocused: () => tui.getFocusedComponent() === mount.sidebar,
			toEditor: () => tui.setFocus(mount.editor),
			side: () => side,
			height: () => tui.terminal.rows,
			close: closeSplit,
		};
		mount.sidebar = new FileSidebar(tui, ctx.ui.theme, ctx.cwd, ctx.ui, host);
		const main = { component: original, basis: 0, grow: 1, shrink: 1 };
		const column = {
			component: mount.sidebar,
			basis: sidebarWidth(tui.terminal.columns),
			grow: 0,
			shrink: 0,
			visible: ({ width }: { width: number }) => {
				const shown = mount.active && width >= MIN_TERMINAL_WIDTH;
				// A column hidden by a narrow terminal must not keep the keyboard.
				if (!shown && tui.getFocusedComponent() === mount.sidebar) {
					queueMicrotask(() => tui.setFocus(mount.editor));
				}
				return shown;
			},
		};
		mount.wrapper = new HStack(side === "left" ? [column, main] : [main, column]);
		split = mount;
		tui.setLayoutRoot(mount.wrapper);
		tui.setFocus(mount.sidebar);
		tui.requestRender();
	};

	const overlayOptions = (): OverlayOptions => {
		const rows = terminal?.terminal.rows ?? process.stdout.rows ?? 24;
		const columns = terminal?.terminal.columns ?? process.stdout.columns ?? 80;
		return {
			anchor: side === "left" ? "top-left" : "top-right",
			width: sidebarWidth(columns),
			maxHeight: sidebarHeight(rows),
			visible: (width) => width >= MIN_TERMINAL_WIDTH,
		};
	};

	const openOverlay = (ctx: ExtensionContext) => {
		void ctx.ui
			.custom<void>(
				(tui, theme, _keybindings, done) => {
					terminal = tui;
					finish = () => done();
					const host: SidebarHost = {
						isFocused: () => handle?.isFocused() ?? false,
						toEditor: () => handle?.unfocus(),
						side: () => side,
						height: () => sidebarHeight(tui.terminal.rows),
						close: () => finish?.(),
					};
					panel = new FileSidebar(tui, theme, ctx.cwd, ctx.ui, host);
					return panel;
				},
				{ overlay: true, overlayOptions, onHandle: (next) => (handle = next) },
			)
			.catch(() => {})
			.finally(() => {
				panel = undefined;
				handle = undefined;
				finish = undefined;
			});
	};

	const closeAll = () => {
		closeSplit();
		finish?.();
	};

	const open = async (ctx: ExtensionContext) => {
		// Below this width the sidebar is not drawn, and an invisible sidebar must not take the keyboard.
		if ((process.stdout.columns ?? 80) < MIN_TERMINAL_WIDTH) {
			ctx.ui.notify(`File sidebar needs a terminal at least ${MIN_TERMINAL_WIDTH} columns wide`, "warning");
			return;
		}
		if (opening) return;
		opening = true;
		try {
			const tui = await probeTui(ctx);
			const fullscreen = tui ? fullscreenOf(tui) : undefined;
			const root = fullscreen ? layoutRootOf(fullscreen) : undefined;
			if (fullscreen && root) openSplit(ctx, fullscreen, root);
			else openOverlay(ctx);
		} finally {
			opening = false;
		}
	};

	const toggle = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		// Pi dropped our wrapper (the TUI mode changed): the column is gone, start over.
		if (split && !splitMounted()) closeSplit();
		if (split) {
			const { tui, sidebar } = split;
			if (tui.getFocusedComponent() === sidebar) {
				tui.setFocus(split.editor);
			} else {
				split.editor = tui.getFocusedComponent();
				tui.setFocus(sidebar);
				void sidebar.refresh();
			}
			tui.requestRender();
		} else if (panel) {
			if (handle?.isFocused()) {
				handle.unfocus();
			} else {
				handle?.focus();
				void panel.refresh();
			}
			terminal?.requestRender();
		} else {
			await open(ctx);
		}
	};

	pi.registerShortcut(SHORTCUT, {
		description: "Open the file sidebar or move focus between it and the editor",
		handler: (ctx) => toggle(ctx),
	});

	pi.registerCommand("files", {
		description: "File sidebar: /files [left|right|close]",
		handler: async (args, ctx) => {
			const arg = String(args ?? "").trim().toLowerCase();
			if (arg === "close") {
				closeAll();
			} else if (arg === "left" || arg === "right") {
				const changed = side !== arg;
				side = arg;
				if (split && changed) {
					// The column order is fixed when the layout is built.
					closeSplit();
					await open(ctx);
				} else if (panel) {
					terminal?.requestRender();
				} else if (!split) {
					await open(ctx);
				}
			} else {
				await toggle(ctx);
			}
		},
	});

	// Files the agent created, changed or deleted show up without a manual refresh.
	pi.on("agent_end", async () => {
		if (split && splitMounted()) void split.sidebar.refresh();
		if (panel) void panel.refresh();
	});

	pi.on("session_shutdown", async () => {
		closeAll();
	});
}
