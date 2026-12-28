import {
	Container,
	Box,
	Text,
	Markdown,
	MouseRegion,
	ScrollView,
	compositeTuiLine,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	InteractiveMode,
	AssistantMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";

type AnyObj = Record<string, any>;

const G = globalThis as AnyObj;

function findTuiSymbols(): { renderChildLines: symbol; renderedChildLines: symbol } | undefined {
	const syms = Object.getOwnPropertySymbols(Container.prototype);
	const renderChildLines = syms.find((s) => s.description === "renderChildLines");
	const renderedChildLines = syms.find((s) => s.description === "renderedChildLines");
	if (!renderChildLines || !renderedChildLines) return undefined;
	return { renderChildLines, renderedChildLines };
}

const TUISYMS = findTuiSymbols();

// ---------------------------------------------------------------------------
// Runtime hooks shared across extension reloads.
// ---------------------------------------------------------------------------
interface HookBlock {
	uid: number;
	active: boolean;
	controller: IncrementalController;
	component: any;
	index: number;
	width: number;
	lines: string[] | undefined;
	height: number;
	dirty: boolean;
	inWindow: boolean;
	searchDirty: boolean;
	searchLowerLines: string[] | undefined;
	estWidth?: number;
	estHeight?: number;
}

interface HookRuntime {
	hooksInstalled: boolean;
	activeController: IncrementalController | null;
	ownerByComponent: WeakMap<object, HookBlock>;
	suppressDepth: number;
	modeControllers: WeakMap<object, IncrementalController>;
	nextUid: number;
	forceMarkdownRefresh?: boolean;
	fastPathsInstalled?: boolean;
	fastPathCalls?: number;
	fastPathSkips?: number;
	previewFastCalls?: number;
	previewFastFallbacks?: number;
	coalescedResultUpdates?: number;
	streamingHighlightSkips?: number;
	generation?: number;
	patchedMethods?: Array<{ proto: any; name: string; wrapped: any; original: any }>;
	patchedPreviews?: Set<any>;
	controllers?: Set<IncrementalController>;
	fastPathUndo?: Array<() => void>;
	interactivePatched?: boolean;
	teardown?: () => void;
	markOwnerDirty(node: unknown): void;
	assignOwnerTree(node: unknown, block: HookBlock): void;
}

const PREVIOUS_RT = G.__piTuiIncrementalRuntime as HookRuntime | undefined;
if (PREVIOUS_RT?.teardown) {
	try {
		PREVIOUS_RT.teardown();
	} catch {}
} else if (PREVIOUS_RT?.activeController?.restoreNative) {
	try {
		PREVIOUS_RT.activeController.restoreNative();
	} catch {}
}

const RT: HookRuntime = (G.__piTuiIncrementalRuntime ??= {
	hooksInstalled: false,
	activeController: null,
	ownerByComponent: new WeakMap(),
	suppressDepth: 0,
	modeControllers: new WeakMap(),
	nextUid: 1,
	forceMarkdownRefresh: false,
	fastPathsInstalled: false,
	fastPathCalls: 0,
	fastPathSkips: 0,
	previewFastCalls: 0,
	previewFastFallbacks: 0,
	coalescedResultUpdates: 0,
	streamingHighlightSkips: 0,
	markOwnerDirty,
	assignOwnerTree,
});

// `/reload` evaluates this module again in the same process. Restore the old generation's patches
// (when it supports teardown) and start with fresh controller/owner state so new extension code is
// actually used instead of returning the previous controller.
RT.generation = (PREVIOUS_RT?.generation ?? 0) + 1;
RT.activeController = null;
RT.ownerByComponent = new WeakMap();
RT.modeControllers = new WeakMap();
RT.controllers = new Set();
RT.suppressDepth = 0;
RT.forceMarkdownRefresh = false;
RT.patchedMethods = [];
RT.patchedPreviews = new Set();
RT.fastPathUndo = [];
RT.interactivePatched = false;
RT.markOwnerDirty = markOwnerDirty;
RT.assignOwnerTree = assignOwnerTree;

function markOwnerDirty(node: unknown): void {
	if (!node || (typeof node !== "object" && typeof node !== "function")) return;
	try {
		const block = RT.ownerByComponent.get(node as object);
		if (!block || !block.active) return;
		const controller = block.controller;
		if (!controller || controller.disabled || RT.activeController !== controller) return;
		if (RT.suppressDepth > 0) return;
		controller.markBlockDirty(block);
	} catch {
		// never break rendering because of dirty tracking
	}
}

function assignOwnerTree(node: unknown, block: HookBlock): void {
	const seen = new Set<object>();
	const visit = (value: any): void => {
		if (!value || (typeof value !== "object" && typeof value !== "function")) return;
		if (seen.has(value)) return;
		seen.add(value);
		if (typeof value.render === "function" || value instanceof Container) {
			RT.ownerByComponent.set(value, block);
		}
		if (typeof value.render === "function" && isTailVisualPreview(value)) {
			installFastVisualPreview(value);
		}
		if (Array.isArray(value.children)) {
			for (const child of value.children) visit(child);
		}
		if (value.child && typeof value.child === "object") visit(value.child);
		const directFields = [
			"contentContainer",
			"contentBox",
			"selfRenderContainer",
			"renderContainer",
			"contentTextRegion",
			"contentText",
			"callRendererComponent",
			"resultRendererComponent",
			"customComponent",
			"component",
			"box",
			"markdown",
		];
		for (const key of directFields) {
			const v = value[key];
			if (v && typeof v === "object" && typeof v.render === "function") visit(v);
		}
		if (Array.isArray(value.markdownSlots)) {
			for (const slot of value.markdownSlots) {
				if (slot && typeof slot === "object") visit(slot.markdown);
			}
		}
		if (Array.isArray(value.imageComponents)) {
			for (const image of value.imageComponents) visit(image);
		}
		if (Array.isArray(value.imageSpacers)) {
			for (const spacer of value.imageSpacers) visit(spacer);
		}
	};
	visit(node);
}

// ---------------------------------------------------------------------------
// Data model
// ---------------------------------------------------------------------------
type TopAnchor =
	| { kind: "prefix"; row: number }
	| { kind: "chat"; block: HookBlock; lineOffset: number };

interface ChildLineEntry {
	kind: "lines";
	component: any;
	lines: string[];
	height: number;
}

interface WindowEntry extends ChildLineEntry {
	block: HookBlock;
	startRow: number;
}

interface WindowState {
	width: number;
	height: number;
	lines: string[];
	entries: WindowEntry[];
	prefixLines: string[];
	includePrefix: boolean;
	startBlock: number;
	endBlock: number;
	childLines: WindowChildLines;
}

interface SearchLogicalMatch {
	blockRef: HookBlock;
	lineIndex: number;
	col: number;
	key: string;
}

interface SearchApi {
	query: string;
	version: number;
	matches: SearchLogicalMatch[];
}

class WindowChildLines {
	width: number;
	height: number;
	lines: string[];
	children: any[];
	entries: ChildLineEntry[];
	joined: string[];
	constructor(width: number, lines: string[], entries: ChildLineEntry[]) {
		this.width = width;
		this.lines = lines;
		this.joined = lines;
		this.height = lines.length;
		this.entries = entries;
		this.children = entries.map((entry) => entry.component);
	}
	joinLines(): string[] {
		return this.lines;
	}
	anchorAt(row: number): any {
		const safeRow = Math.max(0, Math.min(Math.max(0, this.height - 1), row));
		return { kind: "window-row", row: safeRow, width: this.width, place: { kind: "text" } };
	}
	rowOf(anchor: any): number | undefined {
		if (!anchor || typeof anchor.row !== "number") return undefined;
		if (anchor.width === this.width) return Math.max(0, Math.min(this.height - 1, anchor.row));
		return Math.max(0, Math.min(this.height - 1, anchor.row));
	}
}

// ---------------------------------------------------------------------------
// Helpers for plain-text search extraction
// ---------------------------------------------------------------------------
function safeJson(value: any): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

function contentToPlainText(content: any): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
		else if (item.type === "thinking" && typeof item.thinking === "string") parts.push(item.thinking);
		else if (item.type === "toolCall") parts.push(`${item.name ?? ""}\n${safeJson(item.arguments ?? item.input ?? {})}`);
		else if (typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n");
}

function extractComponentSearchText(component: any): string {
	const parts: string[] = [];
	try {
		if (typeof component?.text === "string") parts.push(component.text);
		if (component?.lastMessage) {
			const message = component.lastMessage;
			parts.push(contentToPlainText(message.content));
			if (typeof message.errorMessage === "string") parts.push(message.errorMessage);
		}
		if (component?.message) {
			parts.push(contentToPlainText(component.message.content));
			if (typeof component.message.customType === "string") parts.push(component.message.customType);
		}
		if (component?.toolName) {
			parts.push(String(component.toolName));
			if (component.args !== undefined) parts.push(safeJson(component.args));
			if (component.result) {
				parts.push(contentToPlainText(component.result.content));
				if (typeof component.result.errorMessage === "string") parts.push(component.result.errorMessage);
			}
		}
		if (component?.entry) {
			if (typeof component.entry.customType === "string") parts.push(component.entry.customType);
			if (component.entry.data !== undefined) {
				parts.push(typeof component.entry.data === "string" ? component.entry.data : safeJson(component.entry.data));
			}
		}
	} catch {
		// fall through with whatever was extracted
	}
	return stripTerminalSequences(parts.join("\n"));
}

function normalizeSearchQuery(query: unknown): string {
	return String(query ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

function normalizeSearchLine(line: string): string {
	return line.replace(/\s+/g, " ").trim().toLowerCase();
}

function estimateWrappedChars(length: number, width: number): number {
	if (length <= 0) return 0;
	return Math.max(1, Math.ceil(length / Math.max(4, width - 2)));
}

function contentCharLength(content: any): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let length = 0;
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		if (typeof item.text === "string") length += item.text.length;
		else if (typeof item.thinking === "string") length += item.thinking.length;
		else if (item.type === "toolCall") length += 4 + String(item.name ?? "").length;
	}
	return length;
}

function estimateComponentHeight(component: any, width: number): number {
	if (!component) return 1;
	try {
		if (typeof component.toolName === "string") {
			if (component.expanded) {
				const resultLength = contentCharLength(component.result?.content);
				return Math.max(4, estimateWrappedChars(resultLength, width) + 4);
			}
			return component.result ? 6 : 4;
		}
		if (component.lastMessage) {
			const length = contentCharLength(component.lastMessage.content);
			return Math.max(2, estimateWrappedChars(length, width) + 2);
		}
		if (component.message) {
			const length = contentCharLength(component.message.content);
			return Math.max(2, estimateWrappedChars(length, width) + 1);
		}
		if (component.entry) return 2;
		if (component.constructor?.name === "Spacer") return 1;
		if (typeof component.text === "string") return Math.max(1, estimateWrappedChars(component.text.length, width));
		return 2;
	} catch {
		return 2;
	}
}

// ---------------------------------------------------------------------------
// Controller: green-window transcript rendering
// ---------------------------------------------------------------------------
class IncrementalController {
	disabled = false;
	mode: any;
	documentContainer: any;
	chatContainer: any;
	scrollView: any;
	renderer: any;
	patchedRenderer: any;
	windowMode = false;
	width = -1;
	viewportHeight = 0;
	followingEnd = true;
	blocks: HookBlock[] = [];
	blockByComponent = new WeakMap<object, HookBlock>();
	topAnchor: TopAnchor = { kind: "prefix", row: 0 };
	window: WindowState | undefined;
	contentVersion = 1;
	searchApi: SearchApi | undefined;
	scrollbarMode: "auto" | "always" | "hidden" = "auto";
	transientScrollbarVisible = false;
	scrollbarActive = false;
	scrollbarHideTimer: any;
	hoverScrollbar: any;
	lastFrameLayout: any;
	patchedMethodOriginals = new Map<string, { own: boolean; value: any }>();
	patchedTerminal: any;
	patchedTerminalWriteOriginal: any;
	patchedTerminalWriteBound: any;
	frameWriteMs = 0;
	frameWriteBytes = 0;
	slowSamples: Array<{ ms: number; doc: number; write: number; other: number; bytes: number }> = [];
	optRejects: Record<string, number> = {};
	optRejectsBig: Record<string, number> = {};
	inDoRender = false;
	deferFrameWrite = false;
	frameCapturedWrites: string[] = [];
	prefixHeightCache: { width: number; version: number; height: number } | undefined;
	stats = {
		frames: 0,
		windowRebuilds: 0,
		renderedBlocks: 0,
		structureSyncs: 0,
		widthChanges: 0,
		lastRenderMs: 0,
		totalRenderMs: 0,
		lastDoRenderMs: 0,
		maxDoRenderMs: 0,
		slowDoRenderFrames: 0,
		lastWriteMs: 0,
		maxWriteMs: 0,
		totalWriteMs: 0,
		lastOtherMs: 0,
		maxOtherMs: 0,
		optimizedWriteFrames: 0,
		optimizedSavedBytes: 0,
		fallbackErrors: 0,
		windowBlocks: 0,
		windowLines: 0,
		scrollEvents: 0,
		searchBuilds: 0,
		searchJumps: 0,
	};
	constructor(mode: any, documentContainer: any, chatContainer: any) {
		this.mode = mode;
		this.documentContainer = documentContainer;
		this.chatContainer = chatContainer;
	}

	estimateViewportHeight(): number {
		const rows = Number(this.renderer?.terminal?.rows ?? this.terminalRows() ?? 40);
		return Math.max(5, Math.floor(rows) - 6);
	}

	terminalRows(): number {
		try {
			return Number((globalThis as any).process?.stdout?.rows ?? 40);
		} catch {
			return 40;
		}
	}

	effectiveViewportHeight(): number {
		if (this.viewportHeight > 0) return this.viewportHeight;
		return this.estimateViewportHeight();
	}

	currentWidth(): number {
		if (this.width > 0) return this.width;
		return Math.max(1, Number(this.renderer?.terminal?.columns ?? 120));
	}

	markBlockDirty(block: HookBlock): void {
		if (!block.active || block.controller !== this || this.disabled) return;
		block.dirty = true;
		block.searchDirty = true;
		this.contentVersion++;
	}

	markStructureDirty(): void {
		if (this.disabled) return;
		this.contentVersion++;
	}

	markAllDirty(): void {
		if (this.disabled) return;
		for (const block of this.blocks) {
			block.dirty = true;
			block.width = -1;
			block.searchDirty = true;
		}
		this.contentVersion++;
		this.searchApi = undefined;
	}

	reset(): void {
		for (const block of this.blocks) {
			block.width = -1;
			block.lines = undefined;
			block.height = 0;
			block.dirty = true;
			block.searchDirty = true;
			block.searchLowerLines = undefined;
		}
		this.window = undefined;
		this.width = -1;
		this.viewportHeight = 0;
		this.followingEnd = true;
		this.topAnchor = { kind: "prefix", row: 0 };
		this.contentVersion++;
		this.searchApi = undefined;
		this.transientScrollbarVisible = false;
		this.scrollbarActive = false;
		this.hoverScrollbar = undefined;
		this.lastFrameLayout = undefined;
		this.prefixHeightCache = undefined;
		this.slowSamples = [];
		this.optRejects = {};
		this.optRejectsBig = {};
		this.clearScrollbarHideTimer();
		if (this.scrollView) {
			this.scrollView.currentScrollTop = 0;
			this.scrollView.currentViewportHeight = 0;
			this.scrollView.contentHeight = 0;
			this.scrollView.followingEnd = true;
			this.scrollView.followSuppressedAtEnd = false;
		}
		this.stats = {
			frames: 0,
			windowRebuilds: 0,
			renderedBlocks: 0,
			structureSyncs: 0,
			widthChanges: 0,
			lastRenderMs: 0,
			totalRenderMs: 0,
			lastDoRenderMs: 0,
			maxDoRenderMs: 0,
			slowDoRenderFrames: 0,
			lastWriteMs: 0,
			maxWriteMs: 0,
			totalWriteMs: 0,
			lastOtherMs: 0,
			maxOtherMs: 0,
			optimizedWriteFrames: 0,
			optimizedSavedBytes: 0,
			fallbackErrors: 0,
			windowBlocks: 0,
			windowLines: 0,
			scrollEvents: 0,
			searchBuilds: 0,
			searchJumps: 0,
		};
		this.requestContentRender();
	}

	requestContentRender(): void {
		try {
			this.renderer?.requestRender?.();
		} catch {
			// ignore
		}
	}

	restoreNative(): void {
		if (this.disabled) return;
		this.disabled = true;
		this.windowMode = false;
		this.clearScrollbarHideTimer();
		this.transientScrollbarVisible = false;
		this.scrollbarActive = false;
		this.hoverScrollbar = undefined;
		try {
			delete this.documentContainer[TUISYMS!.renderChildLines];
			delete this.documentContainer[TUISYMS!.renderedChildLines];
		} catch {}
		try {
			if (this.scrollView) {
				delete this.scrollView.scrollBy;
				delete this.scrollView.scrollTo;
				delete this.scrollView.scrollToStart;
				delete this.scrollView.scrollToEnd;
				delete this.scrollView.updateLayout;
				delete this.scrollView.setScrollbar;
				delete this.scrollView.setScrollbarActive;
				delete this.scrollView.hideTransientScrollbar;
				delete this.scrollView.markScrollbarActivity;
				delete this.scrollView.isScrollbarVisible;
			}
		} catch {}
		this.restoreRendererPatches();
		if (RT.activeController === this) RT.activeController = null;
		RT.controllers?.delete(this);
		for (const block of this.blocks) block.active = false;
		this.blocks = [];
		this.window = undefined;
	}

	// ---- structure sync ----
	syncStructure(): boolean {
		const children = (this.chatContainer.children ?? []) as any[];
		let changed = children.length !== this.blocks.length;
		if (!changed) {
			for (let i = 0; i < children.length; i++) {
				const block = this.blocks[i];
				if (!block || block.component !== children[i]) {
					changed = true;
					break;
				}
			}
		}
		if (!changed) return false;
		this.stats.structureSyncs++;
		const previous = this.blocks;
		const seen = new Set<HookBlock>();
		const nextBlocks: HookBlock[] = new Array(children.length);
		for (let i = 0; i < children.length; i++) {
			const component = children[i];
			let block = component && typeof component === "object" ? this.blockByComponent.get(component) : undefined;
			if (block && (!block.active || block.controller !== this)) block = undefined;
			if (!block) {
				block = {
					uid: RT.nextUid++,
					active: true,
					controller: this,
					component,
					index: i,
					width: -1,
					lines: undefined,
					height: 0,
					dirty: true,
					inWindow: false,
					searchDirty: true,
					searchLowerLines: undefined,
				};
				if (component && typeof component === "object") this.blockByComponent.set(component, block);
				assignOwnerTree(component, block);
			}
			block.index = i;
			block.active = true;
			nextBlocks[i] = block;
			seen.add(block);
		}
		for (const old of previous) {
			if (!seen.has(old)) {
				old.active = false;
				old.inWindow = false;
			}
		}
		this.blocks = nextBlocks;
		this.searchApi = undefined;
		this.contentVersion++;
		return true;
	}

	resolveAnchorBlock(block: HookBlock | undefined): HookBlock | undefined {
		if (!this.blocks.length) return undefined;
		if (block && block.active && block.controller === this && this.blocks[block.index] === block) return block;
		if (block) {
			const idx = Math.max(0, Math.min(this.blocks.length - 1, Number.isFinite(block.index) ? block.index : 0));
			return this.blocks[idx];
		}
		return this.blocks[0];
	}

	// ---- block rendering ----
	ensureBlockLines(block: HookBlock, width: number): string[] {
		if (!block.active) return [];
		if (block.width === width && block.lines && !block.dirty) return block.lines;
		RT.suppressDepth++;
		let lines: any;
		try {
			lines = block.component.render(width);
		} finally {
			RT.suppressDepth--;
		}
		if (!Array.isArray(lines)) lines = Array.from(lines ?? []);
		// copy to freeze this block's output from later array sharing/identity tricks
		const frozen = Array.isArray(lines) ? (lines as string[]) : Array.from(lines ?? []);
		block.lines = frozen;
		block.width = width;
		block.height = frozen.length;
		block.dirty = false;
		block.searchDirty = true;
		this.stats.renderedBlocks++;
		return frozen;
	}

	renderPrefixLines(width: number): string[] {
		const docChildren = (this.documentContainer.children ?? []) as any[];
		const lines: string[] = [];
		for (const child of docChildren) {
			if (child === this.chatContainer) continue;
			RT.suppressDepth++;
			try {
				const out = child?.render?.(width) ?? [];
				if (Array.isArray(out)) {
					for (const line of out) lines.push(line);
				} else if (out) {
					for (const line of Array.from(out as any)) lines.push(line as string);
				}
			} finally {
				RT.suppressDepth--;
			}
		}
		return lines;
	}

	finalizeWindow(
		width: number,
		includePrefix: boolean,
		prefixLines: string[],
		entryBlocks: HookBlock[],
	): WindowState {
		if (this.window) {
			for (const entry of this.window.entries) entry.block.inWindow = false;
		}
		const lines: string[] = [];
		const entries: WindowEntry[] = [];
		const allEntries: ChildLineEntry[] = [];
		let row = 0;
		if (includePrefix) {
			const docChildren = (this.documentContainer.children ?? []) as any[];
			for (const child of docChildren) {
				if (child === this.chatContainer) continue;
				RT.suppressDepth++;
				let out: any;
				try {
					out = child?.render?.(width) ?? [];
				} finally {
					RT.suppressDepth--;
				}
				const childLines = Array.isArray(out) ? out : Array.from(out ?? []);
				const entry: ChildLineEntry = {
					kind: "lines",
					component: child,
					lines: childLines as string[],
					height: childLines.length,
				};
				allEntries.push(entry);
				for (const line of childLines) lines.push(line as string);
				row += childLines.length;
			}
		}
		for (const block of entryBlocks) {
			const blockLines = this.ensureBlockLines(block, width);
			const startRow = row;
			for (const line of blockLines) lines.push(line);
			row += blockLines.length;
			const entry: WindowEntry = {
				kind: "lines",
				component: block.component,
				block,
				lines: blockLines,
				startRow,
				height: blockLines.length,
			};
			entries.push(entry);
			allEntries.push(entry);
		}
		for (const entry of entries) entry.block.inWindow = true;
		const childLines = new WindowChildLines(width, lines, allEntries);
		const startBlock = entryBlocks.length > 0 ? entryBlocks[0].index : 0;
		const endBlock = entryBlocks.length > 0 ? entryBlocks[entryBlocks.length - 1].index + 1 : 0;
		const window: WindowState = {
			width,
			height: lines.length,
			lines,
			entries,
			prefixLines: includePrefix ? lines.slice(0, row - entries.reduce((sum, entry) => sum + entry.height, 0)) : [],
			includePrefix,
			startBlock,
			endBlock,
			childLines,
		};
		this.window = window;
		this.documentContainer.childLines = childLines;
		return window;
	}

	buildWindowForAnchor(width: number, anchor: TopAnchor): WindowState {
		const H = this.effectiveViewportHeight();
		const targetTotal = Math.max(H * 3, H + 1);
		if (this.blocks.length === 0) {
			const prefixLines = this.renderPrefixLines(width);
			return this.finalizeWindow(width, true, prefixLines, []);
		}
		if (anchor.kind === "prefix") {
			const prefixLines = this.renderPrefixLines(width);
			const entryBlocks: HookBlock[] = [];
			let total = prefixLines.length;
			for (let i = 0; i < this.blocks.length && total < targetTotal; i++) {
				const block = this.blocks[i];
				const lines = this.ensureBlockLines(block, width);
				entryBlocks.push(block);
				total += lines.length;
			}
			return this.finalizeWindow(width, true, prefixLines, entryBlocks);
		}
		const anchorBlock = this.resolveAnchorBlock(anchor.block);
		if (!anchorBlock) {
			const prefixLines = this.renderPrefixLines(width);
			return this.finalizeWindow(width, true, prefixLines, []);
		}
		const anchorLines = this.ensureBlockLines(anchorBlock, width);
		const lineOffset = Math.max(0, Math.min(Math.max(0, anchorLines.length - 1), anchor.lineOffset));
		const anchorIdx = anchorBlock.index;
		const before: HookBlock[] = [];
		let above = lineOffset;
		let i = anchorIdx - 1;
		while (i >= 0 && above < H) {
			const prev = this.blocks[i];
			const prevLines = this.ensureBlockLines(prev, width);
			before.unshift(prev);
			above += prevLines.length;
			i--;
		}
		const after: HookBlock[] = [];
		let total = anchorLines.length;
		for (const block of before) total += (block.lines?.length ?? 0);
		// 锚点行是视口顶端，窗口必须保证它下方还有 H 行可见内容：锚点块自身可能高达数百行
		// （长回答、大工具输出），只按 total >= 3H 收集会让锚点块独占整个窗口，窗口底部止于该块末尾，
		// 于是 renderDocument 把 currentScrollTop clamp 回 window.height - H（锚点被拉高），
		// 下一次滚动又从被 clamp 的位置重新出发 → 每次只推进 1 格再被拉回，滚轮永远到不了底部。
		const anchorRow = above;
		let j = anchorIdx + 1;
		while ((total < targetTotal || total - anchorRow < H) && j < this.blocks.length) {
			const block = this.blocks[j];
			const lines = this.ensureBlockLines(block, width);
			after.push(block);
			total += lines.length;
			j++;
		}
		const entryBlocks = [...before, anchorBlock, ...after];
		const includePrefix = entryBlocks.length > 0 && entryBlocks[0].index === 0;
		const prefixLines = includePrefix ? this.renderPrefixLines(width) : [];
		return this.finalizeWindow(width, includePrefix, prefixLines, entryBlocks);
	}

	buildTailWindow(width: number): WindowState {
		const H = this.effectiveViewportHeight();
		const targetTotal = Math.max(H * 3, H + 1);
		if (this.blocks.length === 0) {
			const prefixLines = this.renderPrefixLines(width);
			return this.finalizeWindow(width, true, prefixLines, []);
		}
		const entryBlocks: HookBlock[] = [];
		let total = 0;
		let i = this.blocks.length - 1;
		while (i >= 0 && total < targetTotal) {
			const block = this.blocks[i];
			const lines = this.ensureBlockLines(block, width);
			entryBlocks.unshift(block);
			total += lines.length;
			i--;
		}
		const includePrefix = entryBlocks.length > 0 && entryBlocks[0].index === 0;
		const prefixLines = includePrefix ? this.renderPrefixLines(width) : [];
		return this.finalizeWindow(width, includePrefix, prefixLines, entryBlocks);
	}

	// ---- window coordinate helpers ----
	anchorAtLocal(localRow: number): TopAnchor {
		const w = this.window;
		if (!w) return { kind: "prefix", row: 0 };
		const row = Math.max(0, localRow);
		if (w.includePrefix && row < w.prefixLines.length) {
			return { kind: "prefix", row: Math.max(0, row) };
		}
		for (const entry of w.entries) {
			if (entry.height <= 0) continue;
			if (row >= entry.startRow && row < entry.startRow + entry.height) {
				return {
					kind: "chat",
					block: entry.block,
					lineOffset: Math.max(0, Math.min(entry.height - 1, row - entry.startRow)),
				};
			}
		}
		const last = w.entries[w.entries.length - 1];
		if (last) {
			return {
				kind: "chat",
				block: last.block,
				lineOffset: Math.max(0, last.height - 1),
			};
		}
		return { kind: "prefix", row: Math.max(0, Math.min(Math.max(0, w.prefixLines.length - 1), row)) };
	}

	localRowOfAnchor(anchor: TopAnchor): number | undefined {
		const w = this.window;
		if (!w) return undefined;
		if (anchor.kind === "prefix") {
			if (!w.includePrefix) return undefined;
			return Math.max(0, Math.min(Math.max(0, w.prefixLines.length - 1), anchor.row));
		}
		for (const entry of w.entries) {
			if (entry.block === anchor.block) {
				if (entry.height <= 0) return entry.startRow;
				return entry.startRow + Math.max(0, Math.min(entry.height - 1, anchor.lineOffset));
			}
		}
		return undefined;
	}

	getPrefixLineCount(width: number): number {
		return this.renderPrefixLines(width).length;
	}

	// ---- document render (called by Container.render through private symbol) ----
	renderDocument(width: number): any {
		const t0 = performance.now();
		try {
			if (this.disabled || !this.windowMode || !Number.isFinite(width) || width <= 0) {
				return this.nativeRenderDocument(width);
			}
			this.stats.frames++;
			const widthChanged = width !== this.width;
			if (widthChanged) {
				this.width = width;
				this.stats.widthChanges++;
				this.contentVersion++;
				this.searchApi = undefined;
			}
			this.syncStructure();
			const H = this.effectiveViewportHeight();
			if (this.followingEnd) {
				this.buildTailWindow(width);
				const maxLocal = Math.max(0, this.window!.height - H);
				if (this.scrollView) this.scrollView.currentScrollTop = maxLocal;
				this.topAnchor = this.anchorAtLocal(maxLocal);
			} else {
				const anchor = this.topAnchor;
				this.buildWindowForAnchor(width, anchor);
				const anchorLocal = this.localRowOfAnchor(anchor) ?? 0;
				const maxLocal = Math.max(0, this.window!.height - H);
				const localTop = Math.max(0, Math.min(maxLocal, anchorLocal));
				if (this.scrollView) this.scrollView.currentScrollTop = localTop;
				this.topAnchor = this.anchorAtLocal(localTop);
			}
			if (this.scrollView) {
				this.scrollView.contentHeight = this.window!.height;
				this.scrollView.currentViewportHeight = H;
			}
			this.syncFollowingFromWindow();
			this.stats.windowRebuilds++;
			this.stats.windowBlocks = this.window!.entries.length;
			this.stats.windowLines = this.window!.height;
			this.stats.lastRenderMs = performance.now() - t0;
			this.stats.totalRenderMs += this.stats.lastRenderMs;
			return this.window!.childLines;
		} catch (error) {
			this.stats.fallbackErrors++;
			console.error("[pi-tui-incremental] windowed render failed; falling back to native rendering:", error);
			this.restoreNative();
			return this.nativeRenderDocument(width);
		}
	}

	nativeRenderDocument(width: number): any {
		if (!TUISYMS) return undefined;
		return Container.prototype[TUISYMS.renderChildLines].call(this.documentContainer, width);
	}

	// ---- scrolling ----
	walkAnchorByLines(anchor: TopAnchor, delta: number, width: number): { anchor?: TopAnchor; hitStart?: boolean; hitEnd?: boolean; remaining?: number } {
		if (delta === 0) return { anchor };
		if (anchor.kind === "prefix") {
			const prefixLen = this.getPrefixLineCount(width);
			if (delta < 0) {
				const newRow = anchor.row + delta;
				if (newRow < 0) return { anchor: { kind: "prefix", row: 0 }, hitStart: true, remaining: newRow };
				return { anchor: { kind: "prefix", row: newRow } };
			}
			let rem = delta;
			const prefixRemaining = Math.max(0, prefixLen - anchor.row);
			if (rem < prefixRemaining) return { anchor: { kind: "prefix", row: anchor.row + rem } };
			rem -= prefixRemaining;
			if (this.blocks.length === 0) return { hitEnd: true, remaining: rem };
			const first = this.blocks[0];
			this.ensureBlockLines(first, width);
			return this.walkChatAnchor(first, 0, rem, width, 1);
		}
		if (delta > 0) return this.walkChatAnchor(anchor.block, anchor.lineOffset, delta, width, 1);
		return this.walkChatAnchor(anchor.block, anchor.lineOffset, -delta, width, -1);
	}

	walkChatAnchor(
		block: HookBlock,
		lineOffset: number,
		amount: number,
		width: number,
		direction: 1 | -1,
	): { anchor?: TopAnchor; hitStart?: boolean; hitEnd?: boolean; remaining?: number } {
		let current = this.resolveAnchorBlock(block) ?? block;
		let off = Math.max(0, lineOffset);
		let rem = amount;
		if (direction === 1) {
			while (true) {
				const lines = this.ensureBlockLines(current, width);
				const h = lines.length;
				if (off + rem < h) return { anchor: { kind: "chat", block: current, lineOffset: off + rem } };
				rem -= Math.max(0, h - off);
				const nextIdx = current.index + 1;
				if (nextIdx >= this.blocks.length) {
					return { hitEnd: true, remaining: rem, anchor: { kind: "chat", block: current, lineOffset: Math.max(0, h - 1) } };
				}
				current = this.blocks[nextIdx];
				off = 0;
				if (rem === 0) return { anchor: { kind: "chat", block: current, lineOffset: 0 } };
			}
		}
		while (true) {
			if (off > 0) {
				const take = Math.min(off, rem);
				off -= take;
				rem -= take;
				if (rem === 0) return { anchor: { kind: "chat", block: current, lineOffset: off } };
			}
			const prevIdx = current.index - 1;
			if (prevIdx < 0) {
				const prefixLen = this.getPrefixLineCount(width);
				if (prefixLen === 0) return { anchor: { kind: "prefix", row: 0 }, hitStart: true, remaining: -rem };
				if (rem >= prefixLen) return { anchor: { kind: "prefix", row: 0 }, hitStart: true, remaining: -(rem - prefixLen) };
				return { anchor: { kind: "prefix", row: prefixLen - rem }, hitStart: false };
			}
			current = this.blocks[prevIdx];
			const lines = this.ensureBlockLines(current, width);
			off = lines.length;
			if (off === 0) {
				// empty block; keep walking backwards
				continue;
			}
		}
	}

	scrollByLines(delta: number): number {
		if (this.disabled) return delta;
		this.stats.scrollEvents++;
		const sv = this.scrollView;
		if (!sv || !this.window) return delta;
		const d = Number.isFinite(delta) ? Math.trunc(delta) : 0;
		if (d === 0) return 0;
		this.markScrollbarActivity();
		const H = this.effectiveViewportHeight();
		const W = this.window.height;
		const maxLocal = Math.max(0, W - H);
		const localTop = this.followingEnd ? maxLocal : Math.max(0, Math.min(maxLocal, Number(sv.currentScrollTop) || 0));
		const baseAnchor = this.anchorAtLocal(localTop);
		const targetLocal = localTop + d;
		// “到底”以文档末尾为准，而不是窗口内位移上限 maxLocal：窗口只有 3×H 行，
		// 撞到窗口底部时文档往往还有下文，必须继续走文档锚点，否则会被钉在非尾部窗口底部。
		const atDocEnd = this.window.endBlock >= this.blocks.length;
		// 已处于跟随末尾（窗口即尾部窗口、视口贴在窗口底）：向下滚不可能再移动，直接吞掉 delta。
		// 不能落进下面的 walk 分支——那里会为了推进锚点重建窗口，在末尾反而多一次无谓重建。
		if (this.followingEnd && d > 0) {
			sv.currentScrollTop = maxLocal;
			return d;
		}
		if (targetLocal >= 0 && targetLocal <= maxLocal && (atDocEnd || targetLocal < maxLocal)) {
			sv.currentScrollTop = targetLocal;
			if (targetLocal === maxLocal && atDocEnd && sv.followEnd) {
				this.followingEnd = true;
				sv.followingEnd = true;
				sv.followSuppressedAtEnd = false;
			} else {
				this.followingEnd = false;
				sv.followingEnd = false;
				sv.followSuppressedAtEnd = targetLocal === maxLocal && atDocEnd;
			}
			this.topAnchor = this.anchorAtLocal(targetLocal);
			return 0;
		}
		const width = this.currentWidth();
		const walked = this.walkAnchorByLines(baseAnchor, d, width);
		if (walked.hitEnd) {
			this.scrollToEndLogical();
			return Math.max(0, walked.remaining ?? 0);
		}
		if (walked.hitStart && walked.anchor && walked.anchor.kind === "prefix" && walked.anchor.row === 0 && d < 0) {
			// Keep walk result at top if it landed at 0; otherwise rebuild top window.
			this.followingEnd = false;
			sv.followingEnd = false;
			this.topAnchor = walked.anchor;
			this.buildWindowForAnchor(width, this.topAnchor);
			const maxLocal2 = Math.max(0, this.window!.height - H);
			const local = this.localRowOfAnchor(this.topAnchor) ?? 0;
			sv.currentScrollTop = Math.max(0, Math.min(maxLocal2, local));
			this.topAnchor = this.anchorAtLocal(sv.currentScrollTop);
			this.requestContentRender();
			return walked.remaining ?? 0;
		}
		if (!walked.anchor) return 0;
		this.followingEnd = false;
		sv.followingEnd = false;
		sv.followSuppressedAtEnd = false;
		this.topAnchor = walked.anchor;
		this.buildWindowForAnchor(width, this.topAnchor);
		const maxLocal2 = Math.max(0, this.window!.height - H);
		const local = this.localRowOfAnchor(this.topAnchor) ?? 0;
		sv.currentScrollTop = Math.max(0, Math.min(maxLocal2, local));
		if (local > maxLocal2 && this.window!.endBlock >= this.blocks.length) {
			// 走到的锚点已越过“文档末尾可停的最顶一行”（末尾剩余行不足一屏）：直接钉在文档末尾。
			// 否则 clamp 会把锚点拉回原位，下一次滚动重复同一小步，视口再也推不动。
			this.scrollToEndLogical();
			return 0;
		}
		this.topAnchor = this.anchorAtLocal(sv.currentScrollTop);
		this.requestContentRender();
		return 0;
	}

	/**
	 * 窗口重建后的 follow 自愈：只有“视口贴住窗口底部 + 窗口已覆盖文档末尾”才算真的到底。
	 * 对齐原版 ScrollView.updateLayout 的“只置真、不置假”语义，
	 * 避免 ↓ Jump to latest message 提示条在已经到底后常驻。
	 */
	syncFollowingFromWindow(): void {
		const sv = this.scrollView;
		const win = this.window;
		if (this.disabled || !sv || !win) return;
		if (sv.followEnd !== true || sv.followSuppressedAtEnd) return;
		if (win.endBlock < this.blocks.length) return;
		const H = this.effectiveViewportHeight();
		const maxLocal = Math.max(0, win.height - H);
		const local = Math.max(0, Math.min(maxLocal, Number(sv.currentScrollTop) || 0));
		if (local !== maxLocal) return;
		if (this.followingEnd && sv.followingEnd) return;
		this.followingEnd = true;
		sv.currentScrollTop = maxLocal;
		sv.followingEnd = true;
		sv.followSuppressedAtEnd = false;
		this.topAnchor = this.anchorAtLocal(maxLocal);
	}

	// ---- logical scrollbar model (document-space heights approximate unrendered blocks) ----
	getPrefixHeight(width: number): number {
		if (this.window && this.window.width === width && this.window.includePrefix) return this.window.prefixLines.length;
		if (this.prefixHeightCache && this.prefixHeightCache.width === width && this.prefixHeightCache.version === this.contentVersion) {
			return this.prefixHeightCache.height;
		}
		let height = 0;
		try {
			height = this.renderPrefixLines(width).length;
		} catch {
			height = 0;
		}
		this.prefixHeightCache = { width, version: this.contentVersion, height };
		return height;
	}

	estimateBlockHeight(block: HookBlock, width: number): number {
		if (block.lines && block.width === width) return block.lines.length;
		if (block.lines && block.width > 0) {
			return Math.max(1, Math.round((block.lines.length * block.width) / Math.max(1, width)));
		}
		if (block.estWidth === width && typeof block.estHeight === "number") return block.estHeight;
		const height = estimateComponentHeight(block.component, width);
		block.estWidth = width;
		block.estHeight = height;
		return height;
	}

	logicalTotalHeight(width: number): number {
		let total = this.getPrefixHeight(width);
		for (const block of this.blocks) total += this.estimateBlockHeight(block, width);
		return Math.max(1, total);
	}

	logicalTopOfAnchor(anchor: TopAnchor, width: number): number {
		const prefixHeight = this.getPrefixHeight(width);
		if (anchor.kind === "prefix") return Math.max(0, Math.min(prefixHeight, anchor.row));
		let top = prefixHeight;
		const limit = Math.min(Math.max(0, anchor.block.index), this.blocks.length);
		for (let i = 0; i < limit; i++) top += this.estimateBlockHeight(this.blocks[i], width);
		return top + Math.max(0, anchor.lineOffset);
	}

	anchorForLogicalRow(row: number, width: number): TopAnchor {
		const prefixHeight = this.getPrefixHeight(width);
		if (row < prefixHeight) {
			return { kind: "prefix", row: Math.max(0, Math.min(Math.max(0, prefixHeight - 1), row)) };
		}
		let remaining = Math.max(0, row - prefixHeight);
		for (const block of this.blocks) {
			const height = Math.max(1, this.estimateBlockHeight(block, width));
			if (remaining < height) {
				return { kind: "chat", block, lineOffset: Math.max(0, Math.min(height - 1, remaining)) };
			}
			remaining -= height;
		}
		const last = this.blocks[this.blocks.length - 1];
		if (last) {
			return { kind: "chat", block: last, lineOffset: Math.max(0, this.estimateBlockHeight(last, width) - 1) };
		}
		return { kind: "prefix", row: 0 };
	}

	scrollToLogical(scrollTop: number, options: any): void {
		if (this.disabled) return;
		this.stats.scrollEvents++;
		const sv = this.scrollView;
		if (!sv || !this.window) return;
		const width = this.currentWidth();
		const H = this.effectiveViewportHeight();
		const total = this.logicalTotalHeight(width);
		const maxTop = Math.max(0, total - H);
		const wanted = Number.isFinite(scrollTop) ? Math.trunc(scrollTop) : 0;
		const target = Math.max(0, Math.min(maxTop, wanted));
		const disableFollow = options?.disableFollow === true && target === maxTop;
		const atTail = target >= maxTop;
		this.followingEnd = atTail && !disableFollow && sv.followEnd === true;
		sv.followingEnd = this.followingEnd;
		sv.followSuppressedAtEnd = disableFollow;
		if (atTail) {
			this.buildTailWindow(width);
			const maxLocal = Math.max(0, this.window!.height - H);
			sv.currentScrollTop = maxLocal;
			this.topAnchor = this.anchorAtLocal(maxLocal);
		} else {
			let anchor = this.anchorForLogicalRow(target, width);
			if (anchor.kind === "chat") {
				const lines = this.ensureBlockLines(anchor.block, width);
				anchor = {
					kind: "chat",
					block: anchor.block,
					lineOffset: Math.max(0, Math.min(Math.max(0, lines.length - 1), anchor.lineOffset)),
				};
			}
			this.topAnchor = anchor;
			this.buildWindowForAnchor(width, anchor);
			const maxLocal = Math.max(0, this.window!.height - H);
			const local = this.localRowOfAnchor(anchor) ?? 0;
			const localTop = Math.max(0, Math.min(maxLocal, local));
			sv.currentScrollTop = localTop;
			this.topAnchor = this.anchorAtLocal(localTop);
		}
		sv.contentHeight = this.window!.height;
		sv.currentViewportHeight = H;
		this.markScrollbarActivity();
		this.requestContentRender();
	}

	scrollToStartLogical(): void {
		if (this.disabled) return;
		this.stats.scrollEvents++;
		const sv = this.scrollView;
		const width = this.currentWidth();
		this.followingEnd = false;
		if (sv) {
			sv.followingEnd = false;
			sv.followSuppressedAtEnd = false;
		}
		this.topAnchor = { kind: "prefix", row: 0 };
		this.buildWindowForAnchor(width, this.topAnchor);
		const maxLocal = Math.max(0, this.window!.height - this.effectiveViewportHeight());
		if (sv) {
			sv.currentScrollTop = 0;
			sv.contentHeight = this.window!.height;
			sv.currentViewportHeight = this.effectiveViewportHeight();
		}
		this.topAnchor = this.anchorAtLocal(0);
		void maxLocal;
		this.markScrollbarActivity();
		this.requestContentRender();
	}

	scrollToEndLogical(): void {
		if (this.disabled) return;
		this.stats.scrollEvents++;
		const sv = this.scrollView;
		const width = this.currentWidth();
		const H = this.effectiveViewportHeight();
		this.followingEnd = true;
		if (sv) {
			sv.followingEnd = true;
			sv.followSuppressedAtEnd = false;
		}
		this.buildTailWindow(width);
		const maxLocal = Math.max(0, this.window!.height - H);
		if (sv) {
			sv.currentScrollTop = maxLocal;
			sv.contentHeight = this.window!.height;
			sv.currentViewportHeight = H;
		}
		this.topAnchor = this.anchorAtLocal(maxLocal);
		this.markScrollbarActivity();
		this.requestContentRender();
	}

	handleUpdateLayout(scrollView: any, contentHeight: number, viewportHeight: number, requestRender: any): void {
		if (this.disabled || !this.windowMode) {
			return ScrollView.prototype.updateLayout.call(scrollView, contentHeight, viewportHeight, requestRender);
		}
		const prevH = this.viewportHeight;
		const H = Math.max(0, Math.floor(viewportHeight));
		this.viewportHeight = H;
		const W = this.window?.height ?? Math.max(0, Math.floor(contentHeight));
		scrollView.contentHeight = W;
		scrollView.currentViewportHeight = H;
		scrollView.requestRenderCallback = requestRender;
		scrollView.contentLines = undefined;
		scrollView.resizeAnchor = undefined;
		const maxLocal = Math.max(0, W - H);
		if (this.followingEnd) {
			scrollView.currentScrollTop = maxLocal;
			scrollView.followingEnd = true;
			scrollView.followSuppressedAtEnd = false;
			this.topAnchor = this.anchorAtLocal(maxLocal);
		} else {
			let local = this.localRowOfAnchor(this.topAnchor);
			if (local === undefined) {
				local = Math.max(0, Math.min(maxLocal, Number(scrollView.currentScrollTop) || 0));
				this.topAnchor = this.anchorAtLocal(local);
				this.requestContentRender();
			}
			local = Math.max(0, Math.min(maxLocal, local));
			scrollView.currentScrollTop = local;
			scrollView.followingEnd = false;
		}
		const changedH = prevH > 0 && H !== prevH;
		let needsRebuild = changedH;
		if (!this.followingEnd && H > 0 && W > 0) {
			const margin = Math.max(1, Math.floor(H * 0.5));
			if (localRowIsNearTop(this, scrollView.currentScrollTop, margin)) needsRebuild = true;
			if (
				scrollView.currentScrollTop + H > W - margin &&
				this.window!.endBlock < this.blocks.length
			) {
				needsRebuild = true;
			}
		}
		if (needsRebuild) this.requestContentRender();
		this.syncFollowingFromWindow();
	}

	revealAnchor(anchor: TopAnchor, viewportOffsetRows: number): void {
		const width = this.currentWidth();
		const H = this.effectiveViewportHeight();
		const sv = this.scrollView;
		this.followingEnd = false;
		if (sv) {
			sv.followingEnd = false;
			sv.followSuppressedAtEnd = false;
		}
		// Ensure anchor block has fresh lines before calculating offsets.
		if (anchor.kind === "chat") {
			const block = this.resolveAnchorBlock(anchor.block);
			if (block) {
				this.ensureBlockLines(block, width);
				anchor = {
					kind: "chat",
					block,
					lineOffset: Math.max(0, Math.min(Math.max(0, (block.lines?.length ?? 1) - 1), anchor.lineOffset)),
				};
			}
		}
		this.topAnchor = anchor;
		this.buildWindowForAnchor(width, anchor);
		const maxLocal = Math.max(0, this.window!.height - H);
		const anchorLocal = this.localRowOfAnchor(anchor) ?? 0;
		const localTop = Math.max(0, Math.min(maxLocal, anchorLocal - Math.max(0, viewportOffsetRows)));
		if (sv) {
			sv.currentScrollTop = localTop;
			sv.contentHeight = this.window!.height;
			sv.currentViewportHeight = H;
		}
		this.topAnchor = this.anchorAtLocal(localTop);
		this.markScrollbarActivity();
		this.requestContentRender();
	}

	// ---- prompt navigation ----
	scrollToPrompt(direction: number): void {
		if (this.disabled || !this.windowMode) return;
		const dir = Number(direction) || 0;
		if (!dir) return;
		const current = this.topAnchor;
		let target: HookBlock | undefined;
		if (dir < 0) {
			if (current.kind === "chat" && current.lineOffset > 0 && isUserBlock(current.block)) {
				target = current.block;
			} else {
				let startIdx = current.kind === "chat" ? current.block.index - 1 : this.blocks.length - 1;
				if (current.kind === "chat" && !this.blocks[current.block.index]) startIdx = this.blocks.length - 1;
				for (let i = Math.min(startIdx, this.blocks.length - 1); i >= 0; i--) {
					if (isUserBlock(this.blocks[i])) {
						target = this.blocks[i];
						break;
					}
				}
			}
		} else {
			let startIdx = current.kind === "chat" ? current.block.index + 1 : 0;
			for (let i = Math.max(0, startIdx); i < this.blocks.length; i++) {
				if (isUserBlock(this.blocks[i])) {
					target = this.blocks[i];
					break;
				}
			}
		}
		if (!target) return;
		this.ensureBlockLines(target, this.currentWidth());
		this.revealAnchor({ kind: "chat", block: target, lineOffset: 0 }, Math.floor(this.effectiveViewportHeight() / 3));
	}

	// ---- search ----
	getBlockSearchLowerLines(block: HookBlock): string[] {
		if (!block.searchDirty && block.searchLowerLines) return block.searchLowerLines;
		const raw = extractComponentSearchText(block.component);
		const lines = raw.split(/\r?\n/).map(normalizeSearchLine);
		block.searchLowerLines = lines;
		block.searchDirty = false;
		return lines;
	}

	ensureSearchMatches(query: string): { matches: SearchLogicalMatch[]; rebuilt: boolean } {
		if (this.searchApi && this.searchApi.query === query && this.searchApi.version === this.contentVersion) {
			return { matches: this.searchApi.matches, rebuilt: false };
		}
		const matches: SearchLogicalMatch[] = [];
		if (query) {
			for (const block of this.blocks) {
				if (!block.active) continue;
				const lines = this.getBlockSearchLowerLines(block);
				for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
					const line = lines[lineIndex];
					if (!line) continue;
					let from = 0;
					while (from <= line.length - query.length) {
						const idx = line.indexOf(query, from);
						if (idx < 0) break;
						matches.push({
							blockRef: block,
							lineIndex,
							col: idx,
							key: `${block.uid}:${lineIndex}:${idx}`,
						});
						from = idx + Math.max(1, query.length);
					}
				}
			}
		}
		this.stats.searchBuilds++;
		this.searchApi = { query, version: this.contentVersion, matches };
		return { matches, rebuilt: true };
	}

	updateSearchQuery(query: string): void {
		const search = this.renderer?.activeSearch;
		if (!search || query === search.query) return;
		search.query = query;
		search.selectionMode = "query";
		search.logical = undefined;
		search.revealedKey = undefined;
		search.component?.setResult?.(-1, 0);
		this.requestContentRender();
	}

	navigateSearch(direction: number): void {
		const search = this.renderer?.activeSearch;
		if (!search || !search.query) return;
		search.selectionMode = direction < 0 ? "previous" : "next";
		this.requestContentRender();
	}

	revealSearchMatch(match: SearchLogicalMatch): void {
		const block = this.resolveAnchorBlock(match.blockRef);
		if (!block) return;
		const width = this.currentWidth();
		const lines = this.ensureBlockLines(block, width);
		const lineOffset = Math.max(0, Math.min(Math.max(0, lines.length - 1), match.lineIndex));
		this.stats.searchJumps++;
		this.revealAnchor({ kind: "chat", block, lineOffset }, Math.floor(this.effectiveViewportHeight() / 3));
	}

	refreshSearch(_layout: any): boolean {
		const renderer = this.renderer;
		const search = renderer?.activeSearch;
		if (!search) return false;
		const query = normalizeSearchQuery(search.query);
		if (!query) {
			search.matches = [];
			search.selectedIndex = -1;
			search.logical = undefined;
			search.revealedKey = undefined;
			search.component?.setResult?.(-1, 0);
			return false;
		}
		const prevLogical = search.logical;
		const mode = search.selectionMode ?? "query";
		const { matches } = this.ensureSearchMatches(query);
		const prevSelectedIndex = prevLogical && prevLogical.query === query ? prevLogical.selectedIndex : -1;
		const prevSelectedKey = prevLogical && prevLogical.query === query ? prevLogical.selectedKey : undefined;
		let selectedIndex = -1;
		if (matches.length > 0) {
			if (mode === "query" || prevSelectedIndex < 0) {
				const currentBlockIdx = this.topAnchor.kind === "chat" ? this.topAnchor.block.index : -1;
				let low = 0;
				let high = matches.length;
				while (low < high) {
					const mid = low + Math.floor((high - low) / 2);
					if (matches[mid].blockRef.index < currentBlockIdx) low = mid + 1;
					else high = mid;
				}
				selectedIndex = low < matches.length ? low : 0;
			} else if (mode === "next" || mode === "previous") {
				const exactIndex = prevSelectedKey ? matches.findIndex((m) => m.key === prevSelectedKey) : -1;
				const base = exactIndex >= 0 ? exactIndex : Math.min(Math.max(prevSelectedIndex, 0), matches.length - 1);
				if (mode === "next") selectedIndex = (base + 1) % matches.length;
				else selectedIndex = (base - 1 + matches.length) % matches.length;
			} else {
				const exactIndex = prevSelectedKey ? matches.findIndex((m) => m.key === prevSelectedKey) : -1;
				selectedIndex =
					exactIndex >= 0
						? exactIndex
						: Math.min(Math.max(prevSelectedIndex, 0), matches.length - 1);
			}
		}
		const selected = selectedIndex >= 0 ? matches[selectedIndex] : undefined;
		search.logical = {
			query,
			selectedIndex,
			selectedKey: selected?.key,
			count: matches.length,
		};
		search.component?.setResult?.(selectedIndex, matches.length);
		search.selectionMode = "retain";

		const shouldReveal = mode === "query" || mode === "next" || mode === "previous";
		if (shouldReveal && selected && search.revealedKey !== selected.key) {
			search.revealedKey = selected.key;
			this.revealSearchMatch(selected);
			search.matches = [];
			search.selectedIndex = -1;
			return false;
		}

		// Build highlights only for the active green window.
		const windowMatches: any[] = [];
		let windowSelectedIndex = -1;
		const w = this.window;
		if (w) {
			const selectedBlock = selected?.blockRef;
			const selectedLine = selected?.lineIndex;
			const lowerQuery = query;
			for (const entry of w.entries) {
				for (let lineIdx = 0; lineIdx < entry.lines.length; lineIdx++) {
					const plain = stripTerminalSequences(entry.lines[lineIdx] ?? "");
					const lower = plain.toLowerCase();
					if (!lower.includes(lowerQuery)) continue;
					const segments: any[] = [];
					let from = 0;
					while (from <= lower.length - lowerQuery.length) {
						const idx = lower.indexOf(lowerQuery, from);
						if (idx < 0) break;
						segments.push({
							row: entry.startRow + lineIdx,
							startCol: visibleWidth(plain.slice(0, idx)),
							endCol: visibleWidth(plain.slice(0, idx + lowerQuery.length)),
						});
						from = idx + Math.max(1, lowerQuery.length);
					}
					if (segments.length > 0) {
						const matchIdx = windowMatches.length;
						windowMatches.push({
							segments,
							blockRef: entry.block,
							lineIndex: lineIdx,
						});
						if (
							selectedBlock &&
							entry.block === selectedBlock &&
							selectedLine === lineIdx &&
							windowSelectedIndex < 0
						) {
							windowSelectedIndex = matchIdx;
						}
					}
				}
			}
			if (windowSelectedIndex < 0 && selectedBlock) {
				// fall back to the first visible match in the selected block
				const fallback = windowMatches.findIndex((m) => m.blockRef === selectedBlock);
				if (fallback >= 0) windowSelectedIndex = fallback;
			}
		}
		search.matches = windowMatches;
		search.selectedIndex = windowSelectedIndex;
		void selected;
		return false;
	}

	// ---- virtual scrollbar ----
	clearScrollbarHideTimer(): void {
		if (this.scrollbarHideTimer) {
			clearTimeout(this.scrollbarHideTimer);
			this.scrollbarHideTimer = undefined;
		}
	}

	requestViewRender(): void {
		try {
			this.renderer?.requestViewRender?.();
		} catch {
			// ignore
		}
	}

	isLogicalScrollable(): boolean {
		try {
			return this.logicalTotalHeight(this.currentWidth()) > this.effectiveViewportHeight();
		} catch {
			return true;
		}
	}

	markScrollbarActivity(): void {
		if (this.disabled || this.scrollbarMode !== "auto") return;
		if (!this.isLogicalScrollable()) {
			this.transientScrollbarVisible = false;
			this.clearScrollbarHideTimer();
			return;
		}
		const wasVisible = this.transientScrollbarVisible;
		this.transientScrollbarVisible = true;
		this.clearScrollbarHideTimer();
		if (this.scrollbarActive) return;
		const delay = Math.max(0, Number(this.scrollView?.scrollbarHideDelayMs ?? 1000));
		this.scrollbarHideTimer = setTimeout(() => {
			this.scrollbarHideTimer = undefined;
			if (this.scrollbarActive || this.scrollbarMode !== "auto") return;
			this.transientScrollbarVisible = false;
			this.requestViewRender();
		}, delay);
		this.scrollbarHideTimer?.unref?.();
		if (!wasVisible) {
			// wheel frames request a view render themselves; other callers request content render
		}
	}

	setScrollbarActive(active: boolean): void {
		if (this.disabled) return;
		if (active === this.scrollbarActive) {
			if (active) this.markScrollbarActivity();
			return;
		}
		this.scrollbarActive = active;
		if (active) {
			this.clearScrollbarHideTimer();
			if (this.scrollbarMode === "auto" && this.isLogicalScrollable()) this.transientScrollbarVisible = true;
		} else if (this.scrollbarMode === "auto") {
			this.markScrollbarActivity();
		}
		this.requestViewRender();
	}

	hideTransient(): void {
		this.clearScrollbarHideTimer();
		if (!this.transientScrollbarVisible) return;
		this.transientScrollbarVisible = false;
		this.requestViewRender();
	}

	setScrollbarMode(mode: any): void {
		const normalized = mode === "always" || mode === "hidden" ? mode : "auto";
		if (normalized === this.scrollbarMode) return;
		this.scrollbarMode = normalized;
		if (this.scrollView) {
			try {
				this.scrollView.currentScrollbar = normalized;
			} catch {}
		}
		if (normalized === "auto") {
			this.transientScrollbarVisible = this.scrollbarActive && this.isLogicalScrollable();
			if (this.scrollbarActive) this.markScrollbarActivity();
		} else {
			this.transientScrollbarVisible = false;
			this.clearScrollbarHideTimer();
		}
		this.contentVersion++;
		this.requestContentRender();
	}

	getLayoutFrame(): any {
		return this.renderer?.currentLayout ?? this.lastFrameLayout;
	}

	findScrollBox(layout: any): any {
		const target = this.scrollView;
		if (!layout || !target) return undefined;
		const visit = (box: any): any => {
			if (!box) return undefined;
			if (box.scrollView === target && box.rect && box.rect.width > 0 && box.rect.height > 0) return box;
			if (Array.isArray(box.children)) {
				for (const child of box.children) {
					const found = visit(child);
					if (found) return found;
				}
			}
			return undefined;
		};
		return visit(layout.root);
	}

	getVirtualGeometry(includeHiddenAuto = false, layout?: any): any {
		if (!this.scrollView || this.scrollbarMode === "hidden") return undefined;
		const frame = layout ?? this.getLayoutFrame();
		const box = this.findScrollBox(frame);
		if (!box || !box.rect || box.rect.width <= 0 || box.rect.height <= 0) return undefined;
		const width = this.currentWidth();
		const trackHeight = Math.max(0, Math.floor(box.rect.height));
		if (trackHeight <= 0) return undefined;
		const total = this.logicalTotalHeight(width);
		const maxScrollTop = Math.max(0, total - trackHeight);
		const mode = this.scrollbarMode;
		const visible =
			mode === "always"
				? true
				: mode === "auto" && total > trackHeight && (this.transientScrollbarVisible || includeHiddenAuto);
		if (!visible) return undefined;
		const column = box.rect.x + box.rect.width - 1;
		const clip = box.clip;
		if (clip && (column < clip.x || column >= clip.x + clip.width)) return undefined;
		const minThumbHeight = Math.min(2, trackHeight);
		const thumbHeight = Math.max(minThumbHeight, Math.min(trackHeight, Math.round((trackHeight * trackHeight) / Math.max(1, total))));
		const maxThumbTop = trackHeight - thumbHeight;
		const logicalTop = this.followingEnd ? maxScrollTop : this.logicalTopOfAnchor(this.topAnchor, width);
		const clampedTop = Math.max(0, Math.min(maxScrollTop, logicalTop));
		const thumbOffset = maxScrollTop === 0 ? 0 : Math.round((clampedTop / maxScrollTop) * maxThumbTop);
		return {
			column,
			trackTop: box.rect.y,
			trackHeight,
			thumbTop: box.rect.y + thumbOffset,
			thumbHeight,
			maxScrollTop,
			totalHeight: total,
			box,
		};
	}

	getScrollbarTargetAt(x: number, y: number, includeHiddenAuto = false): any {
		if (!this.scrollView) return undefined;
		try {
			if (this.renderer?.hasOverlay?.()) return undefined;
		} catch {}
		const layout = this.getLayoutFrame();
		const geometry = this.getVirtualGeometry(includeHiddenAuto, layout);
		if (!geometry) return undefined;
		if (x === geometry.column && y >= geometry.trackTop && y < geometry.trackTop + geometry.trackHeight) {
			return { scrollView: this.scrollView, geometry };
		}
		return undefined;
	}

	setScrollbarHover(scrollView: any): void {
		const next = scrollView === this.scrollView ? scrollView : undefined;
		if (this.hoverScrollbar === next) return;
		if (this.hoverScrollbar) this.setScrollbarActive(false);
		this.hoverScrollbar = next;
		if (this.renderer) {
			try {
				this.renderer.scrollbarHover = next;
			} catch {}
		}
		if (next) this.setScrollbarActive(true);
	}

	updateScrollbarHover(x: number, y: number): void {
		this.setScrollbarHover(this.getScrollbarTargetAt(x, y, true)?.scrollView);
	}

	stopScrollbarHover(): void {
		this.setScrollbarHover(undefined);
	}

	scrollScrollbarToPointer(_scrollView: any, geometry: any, pointerY: number, grabOffset: number): void {
		const maxThumbOffset = Math.max(0, geometry.trackHeight - geometry.thumbHeight);
		const thumbOffset = Math.max(0, Math.min(maxThumbOffset, pointerY - geometry.trackTop - grabOffset));
		const logicalTop = maxThumbOffset === 0 ? 0 : Math.round((thumbOffset / maxThumbOffset) * geometry.maxScrollTop);
		this.scrollToLogical(logicalTop);
	}

	handleScrollbarMouseEvent(event: any): boolean {
		const renderer = this.renderer;
		if (!renderer || !this.scrollView) return false;
		if (renderer.scrollbarDrag) {
			if (event.release) {
				renderer.scrollbarDrag = undefined;
				return true;
			}
			const geometry = this.getVirtualGeometry(true, this.getLayoutFrame());
			if (geometry) {
				this.scrollScrollbarToPointer(this.scrollView, geometry, event.y, renderer.scrollbarDrag.grabOffset);
			}
			return true;
		}
		if (event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0) return false;
		const target = this.getScrollbarTargetAt(event.x, event.y, false);
		if (!target) return false;
		try {
			renderer.stopSelectionAutoScroll?.();
			renderer.selectionPressActive = false;
			renderer.selectionAnchor = undefined;
			renderer.selectionFocus = undefined;
			renderer.selectionGranularity = "character";
			renderer.selectionInitialRange = undefined;
			renderer.lastClick = undefined;
			renderer.pressedUrl = undefined;
			renderer.selectionDragged = false;
		} catch {}
		this.setScrollbarHover(target.scrollView);
		const geometry = target.geometry;
		const onThumb = event.y >= geometry.thumbTop && event.y < geometry.thumbTop + geometry.thumbHeight;
		const grabOffset = onThumb ? event.y - geometry.thumbTop : Math.floor(geometry.thumbHeight / 2);
		if (!onThumb) this.scrollScrollbarToPointer(target.scrollView, geometry, event.y, grabOffset);
		renderer.scrollbarDrag = { scrollView: target.scrollView, grabOffset };
		return true;
	}

	stopScrollbarDrag(): void {
		if (this.renderer) this.renderer.scrollbarDrag = undefined;
	}

	paintScrollbarOnLines(lines: string[], layout: any): void {
		const geometry = this.getVirtualGeometry(false, layout);
		if (!geometry || !this.scrollView || !Array.isArray(lines)) return;
		const width = Math.max(1, Number(this.renderer?.terminal?.columns ?? layout?.width ?? this.currentWidth()));
		const sv = this.scrollView;
		let thumbGlyph = this.scrollbarActive ? "█" : "┃";
		let trackGlyph = "│";
		try {
			const thumb = sv.scrollbarThumbStyle?.(thumbGlyph);
			if (typeof thumb === "string") thumbGlyph = thumb;
			const track = sv.scrollbarTrackStyle?.(trackGlyph);
			if (typeof track === "string") trackGlyph = track;
		} catch {}
		const clip = geometry.box?.clip;
		for (let offset = 0; offset < geometry.trackHeight; offset++) {
			const row = geometry.trackTop + offset;
			if (row < 0 || row >= lines.length) continue;
			if (clip && (row < clip.y || row >= clip.y + clip.height)) continue;
			const isThumb = row >= geometry.thumbTop && row < geometry.thumbTop + geometry.thumbHeight;
			const replacement = isThumb ? thumbGlyph : trackGlyph;
			lines[row] = compositeTuiLine(lines[row] ?? "", replacement, geometry.column, 1, width);
		}
	}

	// ---- renderinger/scrollview hooks ----
	patchRendererMethod(renderer: any, name: string, fn: any): void {
		if (!this.patchedMethodOriginals.has(name)) {
			this.patchedMethodOriginals.set(name, {
				own: Object.prototype.hasOwnProperty.call(renderer, name),
				value: renderer[name],
			});
		}
		renderer[name] = fn;
	}

	restoreRendererPatches(): void {
		const renderer = this.patchedRenderer;
		if (renderer) {
			for (const [name, original] of this.patchedMethodOriginals) {
				try {
					if (original.own) renderer[name] = original.value;
					else delete renderer[name];
				} catch {}
			}
		}
		if (this.patchedTerminal && this.patchedTerminalWriteOriginal) {
			try {
				this.patchedTerminal.write = this.patchedTerminalWriteOriginal;
			} catch {}
		}
		this.patchedTerminal = undefined;
		this.patchedTerminalWriteOriginal = undefined;
		this.patchedTerminalWriteBound = undefined;
		this.patchedMethodOriginals.clear();
		this.patchedRenderer = undefined;
		this.inDoRender = false;
		this.deferFrameWrite = false;
		this.frameCapturedWrites = [];
	}

	nowMs(): number {
		return typeof performance !== "undefined" ? performance.now() : Date.now();
	}

	isImageScreenLine(line: any): boolean {
		return typeof line === "string" && (line.includes("\x1b_G") || line.includes("\x1b]1337;File=") || line.includes("\x1bP"));
	}

	buildOptimizedFrameOutput(renderer: any, oldScreen: any, oldWidth: any, oldHeight: any, original: string, originalBytes = Buffer.byteLength(original, "utf8")): string | undefined {
		const reject = (reason: string): undefined => {
			this.optRejects[reason] = (this.optRejects[reason] ?? 0) + 1;
			if (originalBytes >= 4096) this.optRejectsBig[reason] = (this.optRejectsBig[reason] ?? 0) + 1;
			return undefined;
		};
		if (typeof original !== "string") return reject("notString");
		if (original.includes("\x1b[2J") || original.includes("\x1b_G") || original.includes("\x1b]1337;")) return reject("clearOrImageSeq");
		if (!original.startsWith("\x1b[?2026h") || !original.endsWith("\x1b[?2026l")) return reject("envelope");
		if (!Array.isArray(oldScreen) || oldScreen.length === 0) return reject("noOld");
		const width = Math.max(1, Number(renderer?.terminal?.columns ?? 0));
		const height = Math.max(1, Number(renderer?.terminal?.rows ?? 0));
		if (height < 2 || oldWidth !== width || oldHeight !== height) return reject("size");
		const newScreen = renderer?.previousScreen;
		if (!Array.isArray(newScreen) || newScreen.length !== height || oldScreen.length !== height) return reject("noNewScreen");
		const layout = renderer?.currentLayout ?? this.lastFrameLayout;
		const box = this.findScrollBox(layout);
		if (!box || !box.rect || !box.clip) return reject("noBox");
		const y0 = Math.max(0, Math.ceil(Math.max(box.rect.y ?? 0, box.clip.y ?? 0)));
		const y1 = Math.min(height, Math.floor(Math.min((box.rect.y ?? 0) + (box.rect.height ?? 0), (box.clip.y ?? 0) + (box.clip.height ?? 0))));
		const regionHeight = y1 - y0;
		if (regionHeight < 2) return reject("region");
		let anyDiff = false;
		const changedOutside: number[] = [];
		for (let row = 0; row < height; row++) {
			if (this.isImageScreenLine(oldScreen[row]) || this.isImageScreenLine(newScreen[row])) return reject("imageRow");
			const changed = newScreen[row] !== oldScreen[row];
			if (!changed) continue;
			anyDiff = true;
			if (row < y0 || row >= y1) changedOutside.push(row);
		}
		if (!anyDiff) return reject("noDiff");
		let scrollRows = 0;
		let rewriteRows: number[] = [];
		let bestCost = regionHeight;
		for (let candidate = 1; candidate < regionHeight; candidate++) {
			const mismatches: number[] = [];
			const bottomStart = y1 - candidate;
			let pruned = false;
			for (let row = y0; row < bottomStart; row++) {
				if (newScreen[row] !== oldScreen[row + candidate]) {
					mismatches.push(row);
					if (mismatches.length + candidate >= bestCost) {
						pruned = true;
						break;
					}
				}
			}
			// Scrolling up `candidate` rows reuses oldScreen[row + candidate] for every row
			// that matches; only sparse mismatching rows and the bottom `candidate` new rows
			// need explicit rewrites. Pick the candidate with the fewest rewritten rows.
			if (pruned) continue;
			const cost = mismatches.length + candidate;
			if (cost >= bestCost) continue;
			bestCost = cost;
			scrollRows = candidate;
			rewriteRows = mismatches;
			for (let row = bottomStart; row < y1; row++) rewriteRows.push(row);
		}
		if (scrollRows === 0) return reject("noShift");
		const suffixMatch = original.match(/((?:\x1b\[\d+;\d+H)?\x1b\[\?25[hl]\x1b\[\?2026l)$/);
		if (!suffixMatch) return reject("suffix");
		let out = `\x1b[?2026h\x1b[${y0 + 1};${y1}r\x1b[${y0 + 1};1H\x1b[${scrollRows}S\x1b[1;${height}r`;
		const writeRow = (row: number) => {
			out += `\x1b[${row + 1};1H\x1b[2K${newScreen[row] ?? ""}`;
		};
		for (const row of rewriteRows) writeRow(row);
		for (const row of changedOutside) writeRow(row);
		out += suffixMatch[1];
		return out;
	}

	writeFrameText(text: string): void {
		const start = this.nowMs();
		try {
			this.patchedTerminalWriteBound(text);
		} finally {
			this.frameWriteMs += this.nowMs() - start;
			this.frameWriteBytes += Buffer.byteLength(text, "utf8");
		}
	}

	flushFrameWrites(renderer: any, oldScreen: any, oldWidth: any, oldHeight: any, writes: string[]): void {
		if (!writes.length) return;
		if (!this.patchedTerminalWriteBound) return;
		if (writes.length > 1) {
			const bytes = writes.reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);
			this.optRejects.multiWrite = (this.optRejects.multiWrite ?? 0) + 1;
			if (bytes >= 4096) this.optRejectsBig.multiWrite = (this.optRejectsBig.multiWrite ?? 0) + 1;
		} else {
			const originalBytes = Buffer.byteLength(writes[0], "utf8");
			let optimized: string | undefined;
			try {
				optimized = this.buildOptimizedFrameOutput(renderer, oldScreen, oldWidth, oldHeight, writes[0], originalBytes);
			} catch {
				optimized = undefined;
				this.optRejects.exception = (this.optRejects.exception ?? 0) + 1;
				if (originalBytes >= 4096) this.optRejectsBig.exception = (this.optRejectsBig.exception ?? 0) + 1;
			}
			if (optimized !== undefined) {
				const optimizedBytes = Buffer.byteLength(optimized, "utf8");
				if (optimizedBytes < originalBytes) {
					this.stats.optimizedWriteFrames++;
					this.stats.optimizedSavedBytes += originalBytes - optimizedBytes;
					this.writeFrameText(optimized);
					return;
				}
				this.optRejects.notSmaller = (this.optRejects.notSmaller ?? 0) + 1;
				if (originalBytes >= 4096) this.optRejectsBig.notSmaller = (this.optRejectsBig.notSmaller ?? 0) + 1;
			}
		}
		for (const text of writes) this.writeFrameText(text);
	}

	patchRenderer(renderer: any): void {
		if (!renderer) return;
		if (this.patchedRenderer === renderer) return;
		this.restoreRendererPatches();
		this.patchedRenderer = renderer;
		const originalApplySearchHighlights = renderer.applySearchHighlights?.bind(renderer);
		const originalApplyLineResets = renderer.applyLineResets?.bind(renderer);
		const terminal = renderer.terminal;
		if (terminal && typeof terminal.write === "function") {
			const originalWrite = terminal.write.bind(terminal);
			this.patchedTerminal = terminal;
			this.patchedTerminalWriteOriginal = terminal.write;
			this.patchedTerminalWriteBound = originalWrite;
			try {
				terminal.write = (data: any) => {
					const text = typeof data === "string" ? data : String(data ?? "");
					if (this.inDoRender && this.deferFrameWrite) {
						this.frameCapturedWrites.push(text);
						return;
					}
					const start = this.nowMs();
					try {
						return originalWrite(text);
					} finally {
						if (this.inDoRender) {
							this.frameWriteMs += this.nowMs() - start;
							this.frameWriteBytes += Buffer.byteLength(text, "utf8");
						}
					}
				};
			} catch {}
		}
		const originalDoRender = renderer.doRender?.bind(renderer);
		if (originalDoRender) {
			this.patchRendererMethod(renderer, "doRender", () => {
				this.frameWriteMs = 0;
				this.frameWriteBytes = 0;
				this.stats.lastRenderMs = 0;
				const start = this.nowMs();
				const oldScreen = renderer.previousScreen;
				const oldScreenWidth = renderer.previousScreenWidth;
				const oldScreenHeight = renderer.previousScreenHeight;
				this.inDoRender = true;
				this.deferFrameWrite = true;
				this.frameCapturedWrites = [];
				let result: any;
				let originalError: any;
				try {
					result = originalDoRender();
				} catch (error) {
					originalError = error;
				}
				this.deferFrameWrite = false;
				const capturedWrites = this.frameCapturedWrites;
				try {
					this.flushFrameWrites(renderer, oldScreen, oldScreenWidth, oldScreenHeight, capturedWrites);
				} finally {
					this.frameCapturedWrites = [];
					this.inDoRender = false;
					const elapsed = this.nowMs() - start;
					const docMs = this.stats.lastRenderMs;
					const writeMs = this.frameWriteMs;
					const otherMs = Math.max(0, elapsed - docMs - writeMs);
					this.stats.lastDoRenderMs = elapsed;
					if (elapsed > this.stats.maxDoRenderMs) this.stats.maxDoRenderMs = elapsed;
					this.stats.lastWriteMs = writeMs;
					this.stats.totalWriteMs += writeMs;
					if (writeMs > this.stats.maxWriteMs) this.stats.maxWriteMs = writeMs;
					this.stats.lastOtherMs = otherMs;
					if (otherMs > this.stats.maxOtherMs) this.stats.maxOtherMs = otherMs;
					if (elapsed >= 8) {
						this.stats.slowDoRenderFrames++;
						this.slowSamples.push({ ms: Math.round(elapsed * 100) / 100, doc: Math.round(docMs * 100) / 100, write: Math.round(writeMs * 100) / 100, other: Math.round(otherMs * 100) / 100, bytes: this.frameWriteBytes });
						if (this.slowSamples.length > 8) this.slowSamples.shift();
					}
				}
				if (originalError) throw originalError;
				return result;
			});
		}
		this.patchRendererMethod(renderer, "refreshSearch", (_layout: any) => this.refreshSearch(_layout));
		this.patchRendererMethod(renderer, "updateSearchQuery", (query: string) => this.updateSearchQuery(query));
		this.patchRendererMethod(renderer, "navigateSearch", (direction: number) => this.navigateSearch(direction));
		this.patchRendererMethod(renderer, "scrollToPrompt", (direction: number) => this.scrollToPrompt(direction));
		this.patchRendererMethod(renderer, "applySearchHighlights", (screen: any, layout: any) => {
			this.lastFrameLayout = layout;
			return originalApplySearchHighlights ? originalApplySearchHighlights(screen, layout) : screen;
		});
		this.patchRendererMethod(renderer, "applyLineResets", (lines: any) => {
			if (this.inDoRender) {
				try {
					this.paintScrollbarOnLines(lines, this.lastFrameLayout ?? renderer.currentLayout);
				} catch {}
			}
			return originalApplyLineResets ? originalApplyLineResets(lines) : lines;
		});
		this.patchRendererMethod(renderer, "getScrollbarTargetAt", (x: number, y: number, includeHiddenAuto = false) =>
			this.getScrollbarTargetAt(x, y, includeHiddenAuto),
		);
		this.patchRendererMethod(renderer, "updateScrollbarHover", (x: number, y: number) => this.updateScrollbarHover(x, y));
		this.patchRendererMethod(renderer, "setScrollbarHover", (scrollView: any) => this.setScrollbarHover(scrollView));
		this.patchRendererMethod(renderer, "stopScrollbarHover", () => this.stopScrollbarHover());
		this.patchRendererMethod(renderer, "scrollScrollbarToPointer", (_sv: any, geometry: any, pointerY: number, grabOffset: number) =>
			this.scrollScrollbarToPointer(_sv, geometry, pointerY, grabOffset),
		);
		this.patchRendererMethod(renderer, "handleScrollbarMouseEvent", (event: any) => this.handleScrollbarMouseEvent(event));
		this.patchRendererMethod(renderer, "stopScrollbarDrag", () => this.stopScrollbarDrag());
	}

	installDocumentOverride(): boolean {
		if (!TUISYMS) return false;
		try {
			// Keep Container.prototype.render untouched so isPlainContainer() stays true.
			Object.defineProperty(this.documentContainer, TUISYMS.renderChildLines, {
				configurable: true,
				value: (width: number) => this.renderDocument(width),
			});
			Object.defineProperty(this.documentContainer, TUISYMS.renderedChildLines, {
				configurable: true,
				value: () => this.window?.childLines,
			});
			return true;
		} catch (error) {
			console.error("[pi-tui-incremental] failed to attach document renderer:", error);
			return false;
		}
	}

	attachViewport(mode: any, tui: any): boolean {
		const renderer = tui ?? mode?.renderer;
		if (!renderer || renderer.mode !== "fullscreen") {
			this.windowMode = false;
			return false;
		}
		const sv = mode?.transcriptScrollView;
		if (!sv) return false;
		if (this.scrollView === sv && this.renderer === renderer && this.windowMode) return true;
		if (this.scrollView && this.scrollView !== sv) {
			try {
				delete this.scrollView.scrollBy;
				delete this.scrollView.scrollTo;
				delete this.scrollView.scrollToStart;
				delete this.scrollView.scrollToEnd;
				delete this.scrollView.updateLayout;
				delete this.scrollView.setScrollbar;
				delete this.scrollView.setScrollbarActive;
				delete this.scrollView.hideTransientScrollbar;
				delete this.scrollView.markScrollbarActivity;
				delete this.scrollView.isScrollbarVisible;
			} catch {}
		}
		this.scrollView = sv;
		this.renderer = renderer;
		this.windowMode = true;
		this.width = -1;
		this.viewportHeight = sv.currentViewportHeight > 0 ? sv.currentViewportHeight : this.estimateViewportHeight();
		this.followingEnd = true;
		this.window = undefined;
		this.topAnchor = { kind: "prefix", row: 0 };
		this.searchApi = undefined;
		this.contentVersion++;
		this.transientScrollbarVisible = false;
		this.scrollbarActive = false;
		this.hoverScrollbar = undefined;
		this.lastFrameLayout = undefined;
		this.prefixHeightCache = undefined;
		this.clearScrollbarHideTimer();
		this.scrollbarMode = sv.currentScrollbar === "always" || sv.currentScrollbar === "hidden" ? sv.currentScrollbar : "auto";
		try {
			sv.currentScrollbar = this.scrollbarMode;
			sv.currentScrollTop = 0;
			sv.followingEnd = true;
			sv.followSuppressedAtEnd = false;
			Object.defineProperty(sv, "isScrollbarVisible", {
				configurable: true,
				get: () => false,
			});
		} catch {}
		sv.setScrollbar = (mode: any) => this.setScrollbarMode(mode);
		sv.setScrollbarActive = (active: boolean) => this.setScrollbarActive(active);
		sv.hideTransientScrollbar = () => this.hideTransient();
		sv.markScrollbarActivity = () => this.markScrollbarActivity();
		sv.scrollBy = (lines: number) => {
			if (this.disabled) return ScrollView.prototype.scrollBy.call(sv, lines);
			return this.scrollByLines(Number(lines) || 0);
		};
		sv.scrollTo = (scrollTop: number, options: any) => {
			if (this.disabled) return ScrollView.prototype.scrollTo.call(sv, scrollTop, options);
			return this.scrollToLogical(scrollTop, options);
		};
		sv.scrollToStart = () => {
			if (this.disabled) return ScrollView.prototype.scrollToStart.call(sv);
			return this.scrollToStartLogical();
		};
		sv.scrollToEnd = () => {
			if (this.disabled) return ScrollView.prototype.scrollToEnd.call(sv);
			return this.scrollToEndLogical();
		};
		sv.updateLayout = (contentHeight: number, viewportHeight: number, requestRender: any) => {
			return this.handleUpdateLayout(sv, contentHeight, viewportHeight, requestRender);
		};
		this.patchRenderer(renderer);
		// Ensure a first frame exists promptly.
		this.requestContentRender();
		return true;
	}

	snapshot() {
		const s = this.stats;
		let cachedBlocks = 0;
		for (const block of this.blocks) {
			if (block.lines && block.width === this.width) cachedBlocks++;
		}
		return {
			active: !this.disabled,
			windowMode: this.windowMode,
			stats: { ...s },
			blocks: this.blocks.length,
			cachedBlocks,
			width: this.width,
			viewportHeight: this.viewportHeight,
			followingEnd: this.followingEnd,
			windowHeight: this.window?.height ?? 0,
			windowBlocks: this.window?.entries.length ?? 0,
			windowStartBlock: this.window?.startBlock ?? -1,
			windowEndBlock: this.window?.endBlock ?? -1,
			scrollTop: this.scrollView?.currentScrollTop ?? 0,
			topAnchor:
				this.topAnchor.kind === "chat"
					? { kind: "chat", blockIndex: this.topAnchor.block.index, lineOffset: this.topAnchor.lineOffset }
					: { kind: "prefix", row: this.topAnchor.row },
		};
	}
}

function localRowIsNearTop(controller: IncrementalController, localRow: number, margin: number): boolean {
	if (!controller.window) return false;
	if (localRow >= margin) return false;
	if (controller.window.includePrefix && localRow <= 0) return false;
	return controller.window.startBlock > 0;
}

function isUserBlock(block: HookBlock): boolean {
	try {
		return block.component instanceof UserMessageComponent || block.component?.constructor?.name === "UserMessageComponent";
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Prototype hooks (installed once per process)
// ---------------------------------------------------------------------------
function wrapMethod(proto: any, name: string, after: (self: any, args: any[], result: any) => void): void {
	if (!proto || typeof proto[name] !== "function") return;
	const original = proto[name];
	if (original.__piTuiIncrementalWrapped) return;
	const wrapped = function (this: any, ...args: any[]) {
		const result = original.apply(this, args);
		try {
			after(this, args, result);
		} catch {}
		return result;
	};
	wrapped.__piTuiIncrementalWrapped = true;
	Object.defineProperty(wrapped, "original", { value: original, configurable: true });
	proto[name] = wrapped;
	RT.patchedMethods?.push({ proto, name, wrapped, original });
}

function installHooks(): void {
	if (RT.hooksInstalled || !TUISYMS) return;
	RT.hooksInstalled = true;

	const containerMutation = (self: any): void => {
		const controller = RT.activeController;
		if (controller && (self === controller.chatContainer || self === controller.documentContainer)) {
			controller.markStructureDirty();
		}
		RT.markOwnerDirty(self);
	};
	const containerAdd = (self: any, args: any[]): void => {
		const controller = RT.activeController;
		if (controller && (self === controller.chatContainer || self === controller.documentContainer)) {
			controller.markStructureDirty();
		}
		const block = RT.ownerByComponent.get(self);
		if (block && block.active) {
			assignOwnerTree(args[0], block);
			RT.markOwnerDirty(self);
		}
	};
	wrapMethod(Container.prototype, "addChild", containerAdd);
	wrapMethod(Container.prototype, "removeChild", containerMutation);
	wrapMethod(Container.prototype, "clear", containerMutation);
	wrapMethod(Container.prototype, "invalidate", (self) => {
		const controller = RT.activeController;
		if (controller && self === controller.chatContainer) controller.markAllDirty();
		RT.markOwnerDirty(self);
	});

	const boxMutation = (self: any): void => RT.markOwnerDirty(self);
	wrapMethod(Box.prototype, "addChild", (self, args) => {
		const block = RT.ownerByComponent.get(self);
		if (block && block.active) assignOwnerTree(args[0], block);
		boxMutation(self);
	});
	wrapMethod(Box.prototype, "removeChild", boxMutation);
	wrapMethod(Box.prototype, "clear", boxMutation);
	wrapMethod(Box.prototype, "setBgFn", boxMutation);
	wrapMethod(Box.prototype, "setPaddingX", boxMutation);
	wrapMethod(Box.prototype, "invalidate", boxMutation);

	wrapMethod(Text.prototype, "setText", boxMutation);
	wrapMethod(Text.prototype, "setCustomBgFn", boxMutation);
	wrapMethod(Text.prototype, "setPaddingX", boxMutation);
	wrapMethod(Text.prototype, "invalidate", boxMutation);

	wrapMethod(Markdown.prototype, "setText", boxMutation);
	wrapMethod(Markdown.prototype, "invalidate", boxMutation);

	wrapMethod(MouseRegion.prototype, "invalidate", boxMutation);

	const assistantMethods = [
		"updateContent",
		"setHideThinkingBlock",
		"setHiddenThinkingLabel",
		"setOutputPad",
		"invalidate",
	];
	for (const method of assistantMethods) wrapMethod(AssistantMessageComponent.prototype, method, boxMutation);

	const toolMethods = [
		"updateArgs",
		"updateResult",
		"updateDisplay",
		"setExpanded",
		"setOutputPad",
		"setShowImages",
		"setImageWidthCells",
		"markExecutionStarted",
		"setArgsComplete",
		"invalidate",
	];
	for (const method of toolMethods) wrapMethod(ToolExecutionComponent.prototype, method, boxMutation);

	installStreamingFastPaths();
}

// Keep cached renders for Markdown slots whose text did not change (e.g. a
// finished thinking block while the answer text is streaming), and force a
// full refresh only when a message transitions between streaming and final.
function isTailVisualPreview(value: any): boolean {
	const options = value?.options;
	if (!options || options.keep !== "end") return false;
	if (!Number.isFinite(options.maxVisualLines) || options.maxVisualLines <= 0) return false;
	if (typeof options.formatHint !== "function" || typeof options.text !== "string") return false;
	// The shell tool's collapsed output uses this hint signature. Other previews keep start lines or
	// carry their own layout; leave those on pi-tui's native implementation.
	return String(options.formatHint).includes("earlier lines");
}

function isSimplePreviewLine(line: string): boolean {
	if (!line.includes("\x1b")) return true;
	// Shell output is styled line-by-line with one balanced SGR pair. Anything more complex may carry
	// ANSI state across lines, where wrapTextWithAnsi's tracker matters; fall back to native there.
	return /^(?:\x1b\[[0-9;]*m[^\x1b]*\x1b\[(?:0|39)m)+$/.test(line);
}

// Count visual lines for a simple single-line-styled preview line without constructing the wrapped
// strings. Mirrors wrapSingleLine's ASCII word-wrap rules; returns undefined for lines whose glyph
// widths may differ from JS string length (non-ASCII/CJK), letting the caller use wrapTextWithAnsi.
function countSimpleWrappedLines(line: string, width: number): number | undefined {
	const hasAnsi = line.includes("\x1b");
	// Only single-style lines (theme.fg emits one SGR open + one reset around the whole line) have
	// predictable active-code state across soft wraps; mixed style runs fall back to the real wrap.
	if (hasAnsi && !/^\x1b\[[0-9;]*m[^\x1b]*\x1b\[(?:0|39)m$/.test(line)) return undefined;
	const plain = hasAnsi ? line.replace(/\x1b\[[0-9;]*m/g, "") : line;
	for (let k = 0; k < plain.length; k++) {
		const code = plain.charCodeAt(k);
		if (code < 0x20 || code > 0x7e) return undefined;
	}
	if (plain.length <= width) return 1;
	// Leading/trailing whitespace tokens interact with ANSI attachment in wrapSingleLine; keep those
	// uncommon shapes on the real wrap so skipped-line counts stay exact.
	if (hasAnsi && (plain.charCodeAt(0) === 32 || plain.charCodeAt(plain.length - 1) === 32)) return undefined;
	let lines = 0;
	let current = 0;
	let activePending = false;
	let i = 0;
	while (i < plain.length) {
		const isSpace = plain.charCodeAt(i) === 32;
		let j = i + 1;
		if (isSpace) {
			while (j < plain.length && plain.charCodeAt(j) === 32) j++;
		} else {
			while (j < plain.length && plain.charCodeAt(j) !== 32) j++;
		}
		const len = j - i;
		if (!isSpace && len > width) {
			if (current > 0) {
				lines++;
				current = 0;
			}
			if (activePending) {
				// Native wrapSingleLine pushes the active-codes-only currentLine before breaking a long word.
				lines++;
				activePending = false;
			}
			const chunks = Math.ceil(len / width);
			lines += chunks - 1;
			current = len - (chunks - 1) * width;
		} else if (current + len > width && current > 0) {
			lines++;
			if (isSpace) {
				current = 0;
				if (hasAnsi) activePending = true;
			} else {
				current = len;
			}
		} else {
			current += len;
			if (!isSpace && current > 0) activePending = false;
		}
		i = j;
	}
	if (current > 0 || activePending) lines++;
	return Math.max(1, lines);
}
function fastTailPreviewRender(preview: AnyObj, width: number): string[] {
	if (preview.cachedLines !== undefined && preview.cachedWidth === width) {
		return preview.cachedLines;
	}
	const { text, maxVisualLines, formatHint } = preview.options;
	const safeWidth = Math.max(1, width);
	if (!text || text.trim() === "") {
		preview.cachedWidth = width;
		preview.cachedLines = [];
		return preview.cachedLines;
	}
	const normalized = text.replace(/\t/g, "   ");
	const rawLines = normalized.split(/\r\n|\r|\n/);
	let totalVisualLines = 0;
	let tailLines: string[] = [];
	for (let i = rawLines.length - 1; i >= 0; i--) {
		const line = rawLines[i];
		if (!isSimplePreviewLine(line)) {
			RT.previewFastFallbacks = (RT.previewFastFallbacks ?? 0) + 1;
			return preview.__piTuiOrigRender.call(preview, width);
		}
		const lineWidth = visibleWidth(line);
		if (tailLines.length >= maxVisualLines) {
			if (lineWidth <= safeWidth) {
				totalVisualLines += 1;
			} else {
				const fastCount = countSimpleWrappedLines(line, safeWidth);
				totalVisualLines += fastCount ?? wrapTextWithAnsi(line, safeWidth).length;
			}
			continue;
		}
		const wrapped = lineWidth <= safeWidth ? [line] : wrapTextWithAnsi(line, safeWidth);
		totalVisualLines += wrapped.length;
		const need = maxVisualLines - tailLines.length;
		const chunk = wrapped.length > need ? wrapped.slice(wrapped.length - need) : wrapped;
		tailLines = chunk.concat(tailLines);
	}
	const skipped = Math.max(0, totalVisualLines - maxVisualLines);
	const padded = tailLines.map((line) => {
		const pad = Math.max(0, width - visibleWidth(line));
		return pad > 0 ? line + " ".repeat(pad) : line;
	});
	let lines = padded;
	if (skipped > 0) {
		const hint = truncateToWidth(formatHint(skipped), width, "...");
		lines = [hint, ...padded];
	}
	RT.previewFastCalls = (RT.previewFastCalls ?? 0) + 1;
	preview.cachedWidth = width;
	preview.cachedLines = lines;
	return lines;
}

function installFastVisualPreview(preview: AnyObj): void {
	if (preview.__piTuiFastPreviewInstalled) return;
	const originalRender = preview.render;
	if (typeof originalRender !== "function") return;
	preview.__piTuiFastPreviewInstalled = true;
	preview.__piTuiOrigRender = originalRender.bind(preview);
	RT.patchedPreviews?.add(preview);
	try {
		preview.render = function (this: AnyObj, width: number) {
			try {
				return fastTailPreviewRender(this, width);
			} catch {
				RT.previewFastFallbacks = (RT.previewFastFallbacks ?? 0) + 1;
				return this.__piTuiOrigRender.call(this, width);
			}
		};
	} catch {}
}

function summarizeToolArgValue(value: any): any {
	if (typeof value === "string") {
		const compact = value.replace(/\s+/g, " ").trim();
		if (value.length <= 60 && compact.length === value.length) return value;
		const head = compact.length > 60 ? compact.slice(0, 60) : compact;
		return `${head}… (${value.length} chars)`;
	}
	if (value === null || typeof value !== "object") return value;
	let text = "";
	try {
		text = JSON.stringify(value);
	} catch {
		text = String(value);
	}
	return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

function summarizeToolArgs(args: any): any {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const summary: AnyObj = {};
	for (const [key, value] of Object.entries(args)) summary[key] = summarizeToolArgValue(value);
	return summary;
}

function recordFastPatch(proto: any, name: string, original: any): void {
	const replacement = proto[name];
	if (typeof replacement !== "function" || replacement === original) return;
	RT.fastPathUndo?.push(() => {
		try {
			if (proto[name] === replacement) proto[name] = original;
		} catch {}
	});
}

function installStreamingFastPaths(): void {
	if (RT.fastPathsInstalled) return;
	RT.fastPathsInstalled = true;

	const toolProto = ToolExecutionComponent.prototype as AnyObj;
	const originalToolRender = toolProto.render;
	const originalToolUpdateResult = toolProto.updateResult;
	const originalToolUpdateDisplay = toolProto.updateDisplay;
	if (typeof originalToolUpdateResult === "function" && typeof originalToolRender === "function") {
		toolProto.updateResult = function (this: AnyObj, result: any, isPartial = false) {
			if (isPartial) {
				// Keep the latest partial result and apply it once at render time. Shell tools can emit
				// many updates between frames; rebuilding the result tree for each one is wasted work.
				// This must also apply before the component has been assigned an owner: a newly created
				// tool component may receive a burst of partial updates before the next structure sync.
				this.result = result;
				this.isPartial = true;
				this.__piTuiPendingResultUpdate = true;
				RT.coalescedResultUpdates = (RT.coalescedResultUpdates ?? 0) + 1;
				RT.markOwnerDirty(this);
				return;
			}
			this.__piTuiPendingResultUpdate = false;
			return originalToolUpdateResult.call(this, result, isPartial);
		};
		recordFastPatch(toolProto, "updateResult", originalToolUpdateResult);
	}
	if (typeof originalToolUpdateDisplay === "function") {
		toolProto.updateDisplay = function (this: AnyObj, ...args: any[]) {
			this.__piTuiPendingResultUpdate = false;
			return originalToolUpdateDisplay.apply(this, args);
		};
		recordFastPatch(toolProto, "updateDisplay", originalToolUpdateDisplay);
	}
	if (typeof originalToolRender === "function") {
		toolProto.render = function (this: AnyObj, width: number) {
			if (this.__piTuiPendingResultUpdate) {
				this.updateDisplay();
			}
			return originalToolRender.call(this, width);
		};
		recordFastPatch(toolProto, "render", originalToolRender);
	}
	const originalFormatToolExecution = toolProto.formatToolExecution;
	if (typeof originalFormatToolExecution === "function" && !originalFormatToolExecution.__piTuiIncrementalCollapsed) {
		const wrappedFormatToolExecution = function (this: AnyObj): string {
			if (this.expanded === true || (typeof this.hasRendererDefinition === "function" && this.hasRendererDefinition())) {
				return originalFormatToolExecution.call(this);
			}
			const args = this.args;
			const result = this.result;
			let previewResult: AnyObj | undefined;
			if (result) {
				try {
					const output = typeof this.getTextOutput === "function" ? this.getTextOutput() : "";
					if (typeof output === "string" && output.length > 0) {
						const lines = output.split("\n");
						const limit = 4;
						const clip = (line: string) => (line.length > 120 ? `${line.slice(0, 120)}…` : line);
						let text = lines.slice(0, limit).map(clip).join("\n");
						if (lines.length > limit) text += `\n... (${lines.length - limit} more lines)`;
						previewResult = { ...result, content: [{ type: "text", text }] };
					}
				} catch {}
			}
			try {
				this.args = summarizeToolArgs(args);
				if (previewResult !== undefined) this.result = previewResult;
				return originalFormatToolExecution.call(this);
			} finally {
				this.args = args;
				this.result = result;
			}
		};
		wrappedFormatToolExecution.__piTuiIncrementalCollapsed = true;
		toolProto.formatToolExecution = wrappedFormatToolExecution;
		recordFastPatch(toolProto, "formatToolExecution", originalFormatToolExecution);
	}

	const markdownProto = Markdown.prototype as AnyObj;
	const originalSetText = markdownProto.setText;
	if (typeof originalSetText === "function") {
		markdownProto.setText = function (this: AnyObj, text: string) {
			RT.fastPathCalls = (RT.fastPathCalls ?? 0) + 1;
			if (
				!RT.forceMarkdownRefresh &&
				RT.ownerByComponent.has(this) &&
				this.text === text &&
				this.cachedLines !== undefined
			) {
				RT.fastPathSkips = (RT.fastPathSkips ?? 0) + 1;
				return;
			}
			return originalSetText.call(this, text);
		};
		recordFastPatch(markdownProto, "setText", originalSetText);
	}

	const assistantProto = AssistantMessageComponent.prototype as AnyObj;
	const originalUpdateContent = assistantProto.updateContent;
	if (typeof originalUpdateContent === "function") {
		assistantProto.updateContent = function (this: AnyObj, ...args: any[]) {
			const nextStreaming = args.length > 1 ? Boolean(args[1]) : Boolean(this.isStreaming);
			const previousForce = Boolean(RT.forceMarkdownRefresh);
			if (Boolean(this.isStreaming) !== nextStreaming) RT.forceMarkdownRefresh = true;
			let result: any;
			try {
				result = originalUpdateContent.apply(this, args);
			} finally {
				RT.forceMarkdownRefresh = previousForce;
			}
			if (RT.ownerByComponent.has(this) && Array.isArray(this.markdownSlots)) {
				for (const slot of this.markdownSlots) {
					const markdown = slot?.markdown;
					if (markdown && typeof markdown === "object") markdown.__piTuiStreaming = nextStreaming;
				}
			}
			return result;
		};
		recordFastPatch(assistantProto, "updateContent", originalUpdateContent);
	}

	// Syntax highlighting a long code block on every streaming frame is the single largest cost in
	// active Markdown rendering. Keep the plain mdCodeBlock style while the block is still streaming,
	// then render the exact highlighted output once the message becomes final.
	const originalMarkdownRender = markdownProto.render;
	if (typeof originalMarkdownRender === "function" && !originalMarkdownRender.__piTuiIncrementalStreamingRender) {
		const wrappedMarkdownRender = function (this: AnyObj, width: number) {
			const text = this.text;
			const fence = this.__piTuiStreaming === true && typeof text === "string" ? text.indexOf("```") : -1;
			if (fence >= 0 && text.length - fence >= 800 && this.theme && typeof this.theme.highlightCode === "function") {
				this.__piTuiPlainCode = true;
				const savedHighlight = this.theme.highlightCode;
				try {
					this.theme.highlightCode = undefined;
					RT.streamingHighlightSkips = (RT.streamingHighlightSkips ?? 0) + 1;
					return originalMarkdownRender.call(this, width);
				} finally {
					this.theme.highlightCode = savedHighlight;
				}
			}
			if (this.__piTuiPlainCode === true) {
				this.__piTuiPlainCode = false;
				// Markdown reuses rendered blocks by token.raw; the streaming pass cached plain code
				// lines, so drop those blocks to make the final pass re-run syntax highlighting.
				this.blocks = undefined;
				this.cachedText = undefined;
				this.cachedWidth = undefined;
				this.cachedLines = undefined;
			}
			return originalMarkdownRender.call(this, width);
		};
		wrappedMarkdownRender.__piTuiIncrementalStreamingRender = true;
		markdownProto.render = wrappedMarkdownRender;
		recordFastPatch(markdownProto, "render", originalMarkdownRender);
	}
}

function attachToMode(mode: any): IncrementalController | undefined {
	if (!TUISYMS) return undefined;
	if (!mode || !mode.documentContainer || !mode.chatContainer) return undefined;
	const existing = RT.modeControllers.get(mode);
	if (existing && !existing.disabled) {
		if (RT.activeController !== existing) RT.activeController = existing;
		return existing;
	}
	const controller = new IncrementalController(mode, mode.documentContainer, mode.chatContainer);
	if (!controller.installDocumentOverride()) return undefined;
	RT.modeControllers.set(mode, controller);
	RT.controllers?.add(controller);
	RT.activeController = controller;
	return controller;
}

function installInteractivePatches(): void {
	if (RT.interactivePatched) return;
	RT.interactivePatched = true;
	const proto = InteractiveMode.prototype as any;
	const originalInit = proto.init;
	if (typeof originalInit === "function") {
		const wrappedInit = async function (this: any, ...args: any[]) {
			try {
				attachToMode(this);
			} catch (error) {
				console.error("[pi-tui-incremental] attach failed:", error);
			}
			const result = await originalInit.apply(this, args);
			try {
				const controller = attachToMode(this);
				controller?.attachViewport(this, this.renderer);
			} catch {}
			return result;
		};
		proto.init = wrappedInit;
		RT.patchedMethods?.push({ proto, name: "init", wrapped: wrappedInit, original: originalInit });
	}
	const originalMount = proto.mountInteractiveTui;
	if (typeof originalMount === "function") {
		const wrappedMount = function (this: any, tui: any, components: any[]) {
			const result = originalMount.apply(this, [tui, components]);
			try {
				const controller = attachToMode(this);
				controller?.attachViewport(this, tui);
			} catch (error) {
				console.error("[pi-tui-incremental] viewport attach failed:", error);
			}
			return result;
		};
		proto.mountInteractiveTui = wrappedMount;
		RT.patchedMethods?.push({ proto, name: "mountInteractiveTui", wrapped: wrappedMount, original: originalMount });
	}
}

function teardownRuntime(): void {
	for (const controller of [...(RT.controllers ?? [])]) {
		try {
			controller.restoreNative();
		} catch {}
	}
	RT.controllers?.clear();
	for (const rec of [...(RT.patchedMethods ?? [])].reverse()) {
		try {
			if (rec.proto[rec.name] === rec.wrapped) rec.proto[rec.name] = rec.original;
		} catch {}
	}
	RT.patchedMethods = [];
	for (const preview of [...(RT.patchedPreviews ?? [])]) {
		try {
			delete preview.render;
			delete preview.__piTuiFastPreviewInstalled;
			delete preview.__piTuiOrigRender;
		} catch {}
	}
	RT.patchedPreviews?.clear();
	for (const undo of [...(RT.fastPathUndo ?? [])].reverse()) {
		try {
			undo();
		} catch {}
	}
	RT.fastPathUndo = [];
	RT.hooksInstalled = false;
	RT.fastPathsInstalled = false;
	RT.interactivePatched = false;
	RT.activeController = null;
	RT.ownerByComponent = new WeakMap();
	RT.modeControllers = new WeakMap();
	RT.controllers = new Set();
	RT.suppressDepth = 0;
	RT.forceMarkdownRefresh = false;
	RT.teardown = undefined;
}

RT.teardown = teardownRuntime;

function ensureInstalled(): void {
	if (!TUISYMS) {
		console.warn("[pi-tui-incremental] pi-tui internal symbols not found; extension disabled");
		return;
	}
	installHooks();
	installInteractivePatches();
}

G.__piTuiIncremental = {
	get activeController() {
		return RT.activeController;
	},
	get stats() {
		return RT.activeController?.stats;
	},
	snapshot() {
		const c = RT.activeController;
		if (!c) return { active: false };
		return c.snapshot();
	},
	ensureInstalled,
};

export default function piTuiIncrementalExtension(pi: any): void {
	ensureInstalled();
	if (!pi || typeof pi.registerCommand !== "function") return;
	pi.registerCommand("tui-incremental", {
		description: "Show pi-tui green-window rendering status or reset its caches",
		handler: async (args: string, ctx: any) => {
			const action = String(args ?? "").trim().toLowerCase();
			const controller = RT.activeController;
			if (!controller) {
				ctx?.ui?.notify("pi-tui-incremental is not attached to this TUI mode.", "warning");
				return;
			}
			if (action === "reset") {
				controller.reset();
				ctx?.ui?.notify("pi-tui-incremental caches cleared.", "info");
				return;
			}
			const s = controller.stats;
			const snap = controller.snapshot();
			const lines = [
				`pi-tui-incremental: ${snap.windowMode ? "green-window" : "native fallback"} active (${snap.blocks} blocks, ${snap.cachedBlocks} cached, window ${snap.windowBlocks} blocks / ${snap.windowHeight} lines)`,
				`frames=${s.frames} rendered=${s.renderedBlocks} rebuilds=${s.windowRebuilds} structureSyncs=${s.structureSyncs} widthChanges=${s.widthChanges}`,
				`viewport=${snap.viewportHeight} scrollTop=${snap.scrollTop} followingEnd=${snap.followingEnd} lastFrame=${s.lastRenderMs.toFixed(3)}ms total=${s.totalRenderMs.toFixed(1)}ms fallbackErrors=${s.fallbackErrors}`,
				`doRender=${s.lastDoRenderMs.toFixed(3)}ms max=${s.maxDoRenderMs.toFixed(3)}ms slow(>=8ms)=${s.slowDoRenderFrames}`,
				`frameParts: doc=${s.lastRenderMs.toFixed(3)}ms write=${s.lastWriteMs.toFixed(3)}ms (max ${s.maxWriteMs.toFixed(3)}ms) other=${s.lastOtherMs.toFixed(3)}ms (max ${s.maxOtherMs.toFixed(3)}ms) bytes=${(controller as any).frameWriteBytes}`,
				`outputOpt: frames=${s.optimizedWriteFrames} savedBytes=${s.optimizedSavedBytes}`,
				...(Object.keys(controller.optRejectsBig).length
					? [
							`outputOptRejects(big>=4KB): ${Object.entries(controller.optRejectsBig)
								.map(([key, value]) => `${key}=${value}`)
								.join(" ")}`,
							`outputOptRejects(all): ${Object.entries(controller.optRejects)
								.map(([key, value]) => `${key}=${value}`)
								.join(" ")}`,
						]
					: []),
				`slowSamples=${JSON.stringify(controller.slowSamples)} searchBuilds=${s.searchBuilds} searchJumps=${s.searchJumps}`,
			];
			ctx?.ui?.notify(lines.join("\n"), "info");
		},
	});
}
