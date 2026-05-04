import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import {
	getMarkdownTheme,
	isEditToolResult,
	isToolCallEventType,
	isWriteToolResult,
} from "@mariozechner/pi-coding-agent";
import type { SelectItem } from "@mariozechner/pi-tui";
import { Container, Key, Markdown, SelectList, Text, matchesKey, visibleWidth } from "@mariozechner/pi-tui";
import type { Component } from "@mariozechner/pi-tui";
import { createTwoFilesPatch } from "diff";
import {
	readFile,
	writeFile,
	copyFile,
	rm,
	mkdir,
	rmdir,
	stat,
	rename,
	open,
} from "node:fs/promises";
import { dirname, relative, resolve, join, sep } from "node:path";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Baseline = {
	path: string; // normalized relative path (key)
	absPath: string;
	displayPath: string;
	originalContent: string | null; // null = file was created by pi
	mtimeMs: number | null; // mtime of the file when baseline was captured
	createdAt: number;
};

type TrackedFile = {
	path: string;
	absPath: string;
	displayPath: string;
	originalContent: string | null;
	currentContent: string;
	diff: string;
	added: number;
	removed: number;
	kind: "new" | "edited";
	updatedAt: number;
};

type PendingSnapshot = {
	path: string;
	absPath: string;
};

// On-disk manifest — JSON wrapper with metadata
type DiskManifest = {
	files: Record<string, DiskFileEntry>;
	version: number;
};

type DiskFileEntry = {
	type: "edited" | "created";
	mtimeMs: number | null;
	timestamp: number;
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BINARY_THRESHOLD = 8192;
const MANIFEST_FILE = "manifest.json";
const MANIFEST_VERSION = 1;

// Overlay action identifiers — avoids magic string comparisons
const ACTION_ACCEPT = "__accept__";
const ACTION_DECLINE = "__decline__";

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function stripAtPrefix(p: string): string {
	return p.startsWith("@") ? p.slice(1) : p;
}

function normalizeToolPath(cwd: string, raw: string): { absPath: string; relPath: string; displayPath: string } {
	const cleaned = stripAtPrefix(raw);
	const absPath = resolve(cwd, cleaned);
	const rel = relative(cwd, absPath);
	const isWithinCwd = rel && !rel.startsWith("..") && rel !== "";
	// If path escapes cwd, use full absolute path as key to prevent collisions
	const relPath = isWithinCwd ? rel : absPath;
	// Display path: prefer relative to cwd, then relative to homedir (~), then absolute
	let displayPath: string;
	if (isWithinCwd) {
		displayPath = rel;
	} else {
		const homeDir = process.env.HOME || process.env.USERPROFILE || "";
		if (homeDir && absPath.startsWith(homeDir + "/")) {
			displayPath = "~/" + absPath.slice(homeDir.length + 1);
		} else {
			displayPath = absPath;
		}
	}
	return { absPath, relPath, displayPath };
}

// ---------------------------------------------------------------------------
// Baseline storage — temp directory, keyed by project cwd hash + session ID
//
// Layout:
//   {tmpdir}/pi-filechanges/{sha256(cwd).slice(0,16)}/{sessionId}/manifest.json
//   {tmpdir}/pi-filechanges/{sha256(cwd).slice(0,16)}/{sessionId}/baselines/{sha256(relPath)}
//
// This keeps baselines:
//   - Out of the git repo (no .gitignore needed)
//   - Out of the project tree entirely
//   - Scoped per project (different cwds don't collide)
//   - Scoped per session (concurrent pi sessions on same cwd don't collide)
//   - Auto-cleaned on OS reboot (tmpdir is /tmp on Linux/Mac)
// ---------------------------------------------------------------------------

function projectTmpDir(cwd: string): string {
	const hash = createHash("sha256").update(cwd).digest("hex").slice(0, 16);
	return join(tmpdir(), "pi-filechanges", hash);
}

function sessionTmpDir(cwd: string, sessionId: string): string {
	return join(projectTmpDir(cwd), sessionId);
}

function baselinesSubdir(cwd: string, sessionId: string): string {
	return join(sessionTmpDir(cwd, sessionId), "baselines");
}

function manifestPath(cwd: string, sessionId: string): string {
	return join(sessionTmpDir(cwd, sessionId), MANIFEST_FILE);
}

function backupFileName(relPath: string): string {
	return createHash("sha256").update(relPath).digest("hex").slice(0, 24);
}

function backupFilePath(cwd: string, sessionId: string, relPath: string): string {
	return join(baselinesSubdir(cwd, sessionId), backupFileName(relPath));
}

// ---------------------------------------------------------------------------
// Manifest I/O — atomic write via temp file + rename
// ---------------------------------------------------------------------------

async function readManifest(cwd: string, sessionId: string): Promise<DiskManifest> {
	try {
		const raw = await readFile(manifestPath(cwd, sessionId), "utf-8");
		return JSON.parse(raw);
	} catch {
		return { files: {}, version: MANIFEST_VERSION };
	}
}

async function writeManifest(cwd: string, sessionId: string, manifest: DiskManifest): Promise<void> {
	const dir = sessionTmpDir(cwd, sessionId);
	await mkdir(dir, { recursive: true });
	// Atomic write: write to temp file, then rename
	const tmpPath = manifestPath(cwd, sessionId) + ".tmp";
	await writeFile(tmpPath, JSON.stringify(manifest), "utf-8");
	await rename(tmpPath, manifestPath(cwd, sessionId));
}

// ---------------------------------------------------------------------------
// Baseline I/O — uses copyFile for OOM-safe persistence
//
// Note: copyFile avoids loading file content into the JS heap during the
// backup step. However, the content is still loaded into memory later when
// displaying diffs or reverting changes. OOM-safety applies to persistence
// only — for truly large files, consider adding a size threshold to skip
// in-memory tracking.
// ---------------------------------------------------------------------------

/**
 * Save a baseline by copying the file on disk.
 * MUST be called BEFORE the tool executes (in tool_call handler).
 * Returns the DiskFileEntry and the originalContent string (or null for created files),
 * or null if the save failed (caller should treat failure as non-blocking).
 */
async function saveBaselineToDisk(
	cwd: string,
	sessionId: string,
	relPath: string,
	absPath: string,
	beforeMtimeMs: number | null
): Promise<{ entry: DiskFileEntry; originalContent: string | null } | null> {
	try {
		const dir = baselinesSubdir(cwd, sessionId);
		await mkdir(dir, { recursive: true });

		const dest = backupFilePath(cwd, sessionId, relPath);

		// Idempotent: if a baseline already exists on disk, don't overwrite it.
		// This prevents speculative re-tracks from corrupting the original baseline.
		try {
			await stat(dest);
			// File exists — already tracked, read existing manifest entry + content
			const manifest = await readManifest(cwd, sessionId);
			const existing = manifest.files[relPath];
			if (existing) {
				const originalContent = existing.type === "created"
					? null
					: await readFile(dest, "utf-8").catch(() => null);
				return { entry: existing, originalContent };
			}
		} catch {
			// File doesn't exist — proceed to create it
		}

		// Determine if the source file exists
		let isCreated = false;
		let mtimeMs: number | null = beforeMtimeMs;

		try {
			const stats = await stat(absPath);
			mtimeMs = stats.mtimeMs;
		} catch {
			isCreated = true;
		}

		if (isCreated) {
			await writeFile(dest, "", "utf-8");
		} else {
			// copyFile — kernel-level, never loads content into JS heap
			// This MUST happen before the tool executes, while the file is still original
			await copyFile(absPath, dest);
		}

		const entry: DiskFileEntry = {
			type: isCreated ? "created" : "edited",
			mtimeMs,
			timestamp: Date.now(),
		};

		// Read original content from the just-written backup.
		// Avoids a separate loadBaselineFromDisk round-trip.
		const originalContent = isCreated ? null : await readFile(dest, "utf-8");

		// Update manifest
		const manifest = await readManifest(cwd, sessionId);
		manifest.files[relPath] = entry;
		await writeManifest(cwd, sessionId, manifest);

		return { entry, originalContent };
	} catch (e) {
		// Failed baseline save should not block pi's core functionality.
		// Log the error and return null — the extension degrades gracefully
		// (that file simply won't appear in the changes list).
		console.warn("[filechanges] failed to save baseline:", e);
		return null;
	}
}

async function loadBaselineFromDisk(cwd: string, sessionId: string, relPath: string): Promise<string | null | undefined> {
	const manifest = await readManifest(cwd, sessionId);
	const entry = manifest.files[relPath];
	if (!entry) return undefined;

	const bPath = backupFilePath(cwd, sessionId, relPath);

	if (entry.type === "created") return null;

	try {
		return await readFile(bPath, "utf-8");
	} catch {
		return undefined;
	}
}

async function removeBaselineFromDisk(cwd: string, sessionId: string, relPath: string): Promise<void> {
	const bPath = backupFilePath(cwd, sessionId, relPath);
	await rm(bPath, { force: true });

	const manifest = await readManifest(cwd, sessionId);
	delete manifest.files[relPath];
	await writeManifest(cwd, sessionId, manifest);
}

async function cleanBaselinesDir(cwd: string, sessionId: string): Promise<void> {
	const dir = sessionTmpDir(cwd, sessionId);
	await rm(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

/**
 * Read file content, distinguishing "not found" from "unreadable".
 * - { content } — file read successfully
 * - { notFound: true } — file does not exist (ENOENT)
 * - { unreadable: true } — file exists but couldn't be read (permissions, I/O, etc.)
 */
async function readFileContent(absPath: string): Promise<{ content: string } | { notFound: true } | { unreadable: true }> {
	try {
		const content = await readFile(absPath, "utf-8");
		return { content };
	} catch (e: any) {
		if (e?.code === "ENOENT") return { notFound: true };
		return { unreadable: true };
	}
}

async function getFileMtime(absPath: string): Promise<number | null> {
	try {
		const stats = await stat(absPath);
		return stats.mtimeMs;
	} catch {
		return null;
	}
}

async function isBinaryFile(absPath: string): Promise<boolean> {
	let handle: import("node:fs/promises").FileHandle | null = null;
	try {
		handle = await open(absPath, "r");
		const buf = Buffer.alloc(BINARY_THRESHOLD);
		const { bytesRead } = await handle.read(buf, 0, BINARY_THRESHOLD, 0);
		for (let i = 0; i < bytesRead; i++) {
			if (buf[i] === 0) return true;
		}
		return false;
	} catch {
		return false;
	} finally {
		await handle?.close();
	}
}

async function ensureParentDir(absPath: string): Promise<void> {
	await mkdir(dirname(absPath), { recursive: true });
}

/** Walk up from absPath removing empty directories until hitting stopAt. Uses resolve() to prevent symlink traversal. */
async function cleanupEmptyParents(absPath: string, stopAt: string) {
	const resolvedStopAt = resolve(stopAt) + sep;
	let dir = resolve(dirname(absPath));
	while (dir.length > resolvedStopAt.length && dir.startsWith(resolvedStopAt)) {
		try {
			await rmdir(dir);
			dir = resolve(dirname(dir));
		} catch {
			break;
		}
	}
}

/**
 * Stat-based change detection: returns true if the file's mtime has advanced
 * past the known baseline mtime. This is a performance optimization, not a
 * correctness guarantee — mtime can be spoofed, and content may differ even
 * with the same mtime. Falls back to true (assume changed) when mtime is unavailable.
 */
function mtimeIndicatesChange(currentMtime: number | null, baselineMtime: number | null): boolean {
	if (currentMtime === null || baselineMtime === null) return true;
	return currentMtime > baselineMtime;
}

// ---------------------------------------------------------------------------
// BorderedContainer — wraps child content with left/right side borders
// ---------------------------------------------------------------------------

class BorderedContainer implements Component {
	private inner: Component;
	private colorFn: (str: string) => string;

	constructor(inner: Component, colorFn: (str: string) => string) {
		this.inner = inner;
		this.colorFn = colorFn;
	}

	invalidate(): void {
		this.inner.invalidate();
	}

	render(width: number): string[] {
		const innerWidth = Math.max(1, width - 4); // │ + space ... space + │ = 4 cols
		const innerLines = this.inner.render(innerWidth);
		const border = this.colorFn("│");
		const top = this.colorFn("┌" + "─".repeat(width - 2) + "┐");
		const bottom = this.colorFn("└" + "─".repeat(width - 2) + "┘");
		const bodyLines = innerLines.map((line: string) => {
			const vWidth = visibleWidth(line);
			const pad = Math.max(0, innerWidth - vWidth);
			return border + " " + line + " ".repeat(pad) + " " + border;
		});
		return [top, ...bodyLines, bottom];
	}
}

// ---------------------------------------------------------------------------
// ScrollView — scrollable viewport over a child component's output
// ---------------------------------------------------------------------------

class ScrollView implements Component {
	private inner: Component;
	private _offset = 0;
	private _scrollToEnd = false;
	private maxVisibleRows: number;

	constructor(inner: Component, maxVisibleRows: number) {
		this.inner = inner;
		this.maxVisibleRows = maxVisibleRows;
	}

	scrollUp(n: number = 1): void {
		this._offset = Math.max(0, this._offset - n);
		this._scrollToEnd = false;
	}

	scrollDown(n: number = 1): void {
		this._offset += n;
		this._scrollToEnd = false;
		// Will be clamped in render()
	}

	scrollToTop(): void {
		this._offset = 0;
		this._scrollToEnd = false;
	}

	scrollToBottom(): void {
		// Defer actual offset computation to render() where total line count is known
		this._scrollToEnd = true;
	}

	invalidate(): void {
		this.inner.invalidate();
	}

	render(width: number): string[] {
		const allLines = this.inner.render(width);
		const total = allLines.length;
		const maxOffset = Math.max(0, total - this.maxVisibleRows);
		if (this._scrollToEnd) {
			this._offset = maxOffset;
			this._scrollToEnd = false;
		} else {
			this._offset = Math.min(this._offset, maxOffset);
		}
		const end = Math.min(this._offset + this.maxVisibleRows, total);
		return allLines.slice(this._offset, end);
	}
}

// ---------------------------------------------------------------------------
// Diff helpers
// ---------------------------------------------------------------------------

function countDiffLines(unifiedDiff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of unifiedDiff.split("\n")) {
		if (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("@@") || line.startsWith("diff ")) continue;
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

function patchFromBaseline(displayPath: string, original: string | null, current: string): string {
	return createTwoFilesPatch(displayPath, displayPath, original ?? "", current, "", "", { context: 3 });
}

// ---------------------------------------------------------------------------
// UI formatting
// ---------------------------------------------------------------------------

function formatAddedRemovedPlain(added: number, removed: number): string {
	return `(+${added}/-${removed})`;
}

/** Truncate from the left, keeping the end of the string (e.g. "…ir/file.ts"). */
function truncateLeft(text: string, maxWidth: number): string {
	if (visibleWidth(text) <= maxWidth) return text;
	const ellipsis = "…";
	const targetWidth = maxWidth - visibleWidth(ellipsis);
	if (targetWidth <= 0) return ellipsis;
	// Find the shortest suffix that fits within targetWidth.
	// File paths have no ANSI codes, so direct slicing is safe.
	for (let i = 1; i <= text.length; i++) {
		if (visibleWidth(text.slice(i)) <= targetWidth) {
			return ellipsis + text.slice(i);
		}
	}
	return ellipsis;
}

function styleAddedRemovedForList(theme: any, text: string): string {
	const m = text.match(/^\+(\d+)\/\-(\d+)$/);
	if (!m) return theme.fg("muted", text);
	const added = Number(m[1]);
	const removed = Number(m[2]);
	const plus = added === 0 ? theme.fg("text", `+${added}`) : theme.fg("success", `+${added}`);
	const minus = removed === 0 ? theme.fg("text", `-${removed}`) : theme.fg("error", `-${removed}`);
	return plus + theme.fg("text", "/") + minus;
}

function formatStatus(tracked: Map<string, TrackedFile>, theme?: any): string | undefined {
	if (tracked.size === 0) return undefined;
	let edited = 0;
	let created = 0;
	let totalAdded = 0;
	let totalRemoved = 0;
	for (const t of tracked.values()) {
		if (t.kind === "new") created++;
		else edited++;
		totalAdded += t.added;
		totalRemoved += t.removed;
	}
	const text = `Δ ${edited}  + ${created}  (${totalAdded}+/${totalRemoved}-)`;
	if (!theme) return text;
	return theme.fg("muted", text);
}

function buildWidgetLines(tracked: Map<string, TrackedFile>, theme?: any): string[] | undefined {
	if (tracked.size === 0) return undefined;
	const items = [...tracked.values()].sort((a, b) => b.updatedAt - a.updatedAt);
	const max = 8;
	const lines: string[] = [];

	for (const t of items.slice(0, max)) {
		const tag = t.kind === "new" ? "+" : "Δ";

		if (!theme) {
			lines.push(`${tag} ${t.displayPath} ${formatAddedRemovedPlain(t.added, t.removed)}`);
			continue;
		}

		const prefix = theme.fg("muted", `${tag} `) + theme.fg("muted", `${t.displayPath} `);
		const plus = t.added === 0 ? theme.fg("text", `+${t.added}`) : theme.fg("success", `+${t.added}`);
		const minus = t.removed === 0 ? theme.fg("text", `-${t.removed}`) : theme.fg("error", `-${t.removed}`);
		const counts = theme.fg("text", "(") + plus + theme.fg("text", "/") + minus + theme.fg("text", ")");
		lines.push(prefix + counts);
	}

	if (items.length > max) {
		lines.push(theme ? theme.fg("dim", `...and ${items.length - max} more`) : `...and ${items.length - max} more`);
	}
	return lines;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	const baselines = new Map<string, Baseline>(); // key: relPath
	const tracked = new Map<string, TrackedFile>(); // key: relPath
	const pendingByToolCallId = new Map<string, PendingSnapshot>();

	// Serialized manifest write queue scoped to this extension instance.
	// Prevents concurrent read-modify-write from losing entries under
	// parallel tool execution.
	let manifestQueue: Promise<void> = Promise.resolve();

	function enqueueManifestWrite(cwd: string, sessionId: string, mutator: (manifest: DiskManifest) => DiskManifest): Promise<void> {
		const task = manifestQueue.then(async () => {
			const manifest = await readManifest(cwd, sessionId);
			const updated = mutator(manifest);
			await writeManifest(cwd, sessionId, updated);
		});
		manifestQueue = task;
		return task;
	}

	// -----------------------------------------------------------------------
	// UI updates
	// -----------------------------------------------------------------------

	function updateUi(ctx: any) {
		if (!ctx?.hasUI) return;
		ctx.ui.setStatus("filechanges", formatStatus(tracked, ctx.ui.theme));
		ctx.ui.setWidget("filechanges", buildWidgetLines(tracked, ctx.ui.theme));
	}

	// -----------------------------------------------------------------------
	// Tracked file computation — with stat-based skip
	// -----------------------------------------------------------------------

	/**
	 * Unconditionally recompute diff for a tracked file against its baseline.
	 * Use when the file is known to have changed (e.g. after tool execution, or on rebuild).
	 */
	async function recomputeTrackedFile(ctx: any, relPath: string): Promise<string | null | undefined> {
		const baseline = baselines.get(relPath);
		if (!baseline) return undefined;

		const result = await readFileContent(baseline.absPath);
		const current = "content" in result ? result.content : null;

		if (baseline.originalContent === null) {
			if (current === null) {
				tracked.delete(relPath);
				return null;
			}
			const diff = patchFromBaseline(baseline.displayPath, null, current);
			const { added, removed } = countDiffLines(diff);
			tracked.set(relPath, {
				path: baseline.path,
				absPath: baseline.absPath,
				displayPath: baseline.displayPath,
				originalContent: null,
				currentContent: current,
				diff,
				added,
				removed,
				kind: "new",
				updatedAt: Date.now(),
			});
			return current;
		}

		if (current === null) {
			const diff = patchFromBaseline(baseline.displayPath, baseline.originalContent, "");
			const { added, removed } = countDiffLines(diff);
			tracked.set(relPath, {
				path: baseline.path,
				absPath: baseline.absPath,
				displayPath: baseline.displayPath,
				originalContent: baseline.originalContent,
				currentContent: "",
				diff,
				added,
				removed,
				kind: "edited",
				updatedAt: Date.now(),
			});
			return null;
		}

		if (current === baseline.originalContent) {
			tracked.delete(relPath);
			return current;
		}

		const diff = patchFromBaseline(baseline.displayPath, baseline.originalContent, current);
		const { added, removed } = countDiffLines(diff);
		tracked.set(relPath, {
			path: baseline.path,
			absPath: baseline.absPath,
			displayPath: baseline.displayPath,
			originalContent: baseline.originalContent,
			currentContent: current,
			diff,
			added,
			removed,
			kind: "edited",
			updatedAt: Date.now(),
		});
		return current;
	}

	/**
	 * Stat-gated refresh: skip expensive readFile + diff if mtime hasn't advanced.
	 * Falls through to recomputeTrackedFile when mtime indicates a change.
	 * Note: this is a performance optimization, not a correctness guarantee.
	 */
	async function refreshTrackedFileIfChanged(ctx: any, relPath: string): Promise<string | null | undefined> {
		const baseline = baselines.get(relPath);
		if (!baseline) return undefined;

		const currentMtime = await getFileMtime(baseline.absPath);
		if (!mtimeIndicatesChange(currentMtime, baseline.mtimeMs)) {
			const existing = tracked.get(relPath);
			return existing?.currentContent ?? null;
		}

		return recomputeTrackedFile(ctx, relPath);
	}

	// -----------------------------------------------------------------------
	// Accept / Decline
	// -----------------------------------------------------------------------

	async function clearAll(ctx: ExtensionCommandContext, cwd: string, sessionId: string) {
		baselines.clear();
		tracked.clear();
		pendingByToolCallId.clear();
		await cleanBaselinesDir(cwd, sessionId);
		updateUi(ctx);
	}

	async function declineFile(ctx: ExtensionCommandContext, relPath: string, cwd: string) {
		const item = tracked.get(relPath);
		if (!item) return;

		try {
			if (item.originalContent === null) {
				await rm(item.absPath, { force: true });
				await cleanupEmptyParents(item.absPath, cwd);
			} else {
				await ensureParentDir(item.absPath);
				await writeFile(item.absPath, item.originalContent, "utf-8");
			}
		} catch (e: any) {
			if (ctx.hasUI) {
				ctx.ui.notify(`filechanges: failed to revert ${relPath}: ${e?.message ?? String(e)}`, "warning");
			}
			return;
		}

		baselines.delete(relPath);
		tracked.delete(relPath);
		await removeBaselineFromDisk(cwd, ctx.sessionManager.getSessionId(), relPath);
		updateUi(ctx);
	}

	async function acceptFile(ctx: ExtensionCommandContext, relPath: string, cwd: string) {
		baselines.delete(relPath);
		tracked.delete(relPath);
		await removeBaselineFromDisk(cwd, ctx.sessionManager.getSessionId(), relPath);
		updateUi(ctx);
	}

	async function declineAll(ctx: ExtensionCommandContext) {
		await ctx.waitForIdle();

		if (tracked.size === 0) {
			if (ctx.hasUI) ctx.ui.notify("filechanges: nothing to decline.", "info");
			return;
		}

		const cwd = ctx.cwd;
		const force = (ctx as any).args?.includes("force") ?? false;
		if (ctx.hasUI && !force) {
			const ok = await ctx.ui.confirm(
				"Decline pi changes?",
				"This will revert ALL currently logged pi changes (overwrite files / delete created files)."
			);
			if (!ok) return;
		} else if (!ctx.hasUI && !force) {
			throw new Error("Decline requires confirmation. Run: /filechanges-decline force");
		}

		const sessionId = ctx.sessionManager.getSessionId();

		const items = [...tracked.values()].sort((a, b) => b.updatedAt - a.updatedAt);
		let reverted = 0;
		const errors: string[] = [];

		for (const item of items) {
			try {
				if (item.originalContent === null) {
					await rm(item.absPath, { force: true });
					await cleanupEmptyParents(item.absPath, cwd);
				} else {
					await ensureParentDir(item.absPath);
					await writeFile(item.absPath, item.originalContent, "utf-8");
				}
				reverted++;
			} catch (e: any) {
				errors.push(`${item.displayPath}: ${e?.message ?? String(e)}`);
			}
		}

		await clearAll(ctx, cwd, sessionId);

		if (ctx.hasUI) {
			if (errors.length === 0) {
				ctx.ui.notify(`filechanges: declined changes for ${reverted} file(s).`, "success");
			} else {
				ctx.ui.notify(
					`filechanges: declined with ${errors.length} error(s). See console for details.`,
					"warning"
				);
				console.warn("[filechanges] decline errors:\n" + errors.join("\n"));
			}
		}
	}

	async function acceptAll(ctx: ExtensionCommandContext) {
		await ctx.waitForIdle();

		if (tracked.size === 0) {
			if (ctx.hasUI) ctx.ui.notify("filechanges: nothing to accept.", "info");
			return;
		}

		const cwd = ctx.cwd;
		const force = (ctx as any).args?.includes("force") ?? false;
		if (ctx.hasUI && !force) {
			const ok = await ctx.ui.confirm(
				"Accept pi changes?",
				"This will keep current files as-is and clear the modification log."
			);
			if (!ok) return;
		} else if (!ctx.hasUI && !force) {
			throw new Error("Accept requires confirmation. Run: /filechanges-accept force");
		}

		const sessionId = ctx.sessionManager.getSessionId();

		const count = tracked.size;
		await clearAll(ctx, cwd, sessionId);
		if (ctx.hasUI) ctx.ui.notify(`filechanges: accepted changes for ${count} file(s).`, "success");
	}

	// -----------------------------------------------------------------------
	// Rebuild from disk baselines
	// -----------------------------------------------------------------------

	async function rebuildFromDisk(ctx: any): Promise<void> {
		const cwd = ctx.cwd;
		const sessionId = ctx.sessionManager.getSessionId();
		baselines.clear();
		tracked.clear();
		pendingByToolCallId.clear();

		const manifest = await readManifest(cwd, sessionId);

		for (const [relPath, entry] of Object.entries(manifest.files)) {
			const { absPath, displayPath } = normalizeToolPath(cwd, relPath);
			const originalContent = await loadBaselineFromDisk(cwd, sessionId, relPath);

			if (originalContent === undefined) {
				delete manifest.files[relPath];
				continue;
			}

			baselines.set(relPath, {
				path: relPath,
				absPath,
				displayPath,
				originalContent,
				mtimeMs: entry.mtimeMs,
				createdAt: entry.timestamp,
			});
		}

		await writeManifest(cwd, sessionId, manifest);

		// Force recompute on rebuild — mtime from a previous session isn't
		// reliable (process restart, system reboot, clock changes)
		for (const relPath of baselines.keys()) {
			await recomputeTrackedFile(ctx, relPath);
		}

		updateUi(ctx);
	}

	// -----------------------------------------------------------------------
	// Overlay: main /filechanges command
	// -----------------------------------------------------------------------

	async function showFilechangesOverlay(ctx: ExtensionCommandContext) {
		await ctx.waitForIdle();

		if (!ctx.hasUI) {
			const items = [...tracked.values()].sort((a, b) => b.updatedAt - a.updatedAt);
			if (items.length === 0) {
				console.log("filechanges: no pi-made modifications recorded.");
				return;
			}
			const lines = buildWidgetLines(tracked) ?? [];
			console.log(lines.join("\n"));
			return;
		}

		let overlayActive = true;

		while (overlayActive) {
			await ctx.waitForIdle();
			updateUi(ctx);

			const items = [...tracked.values()].sort((a, b) => b.updatedAt - a.updatedAt);
			if (items.length === 0) {
				ctx.ui.notify("filechanges: no pi-made modifications recorded.", "info");
				return;
			}

			const fileItems: SelectItem[] = items.map((t) => ({
				value: t.path,
				label: `${t.kind === "new" ? "+" : "Δ"} ${t.displayPath}`,
				description: `+${t.added}/-${t.removed}`,
			}));

			const selectItems: SelectItem[] = [
				{ value: ACTION_ACCEPT, label: "Accept all changes", description: "Keep files, clear log" },
				{ value: ACTION_DECLINE, label: "Undo all changes", description: "Restore originals" },
				...fileItems,
			];

			const picked = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
				const container = new Container();
				container.addChild(new Text(theme.fg("accent", theme.bold("File changes")), 1, 0));

				const list = new SelectList(selectItems, Math.min(16, selectItems.length), {
					selectedPrefix: (t) => theme.fg("accent", t),
					selectedText: (t) => theme.fg("accent", t),
					description: (t) => styleAddedRemovedForList(theme, t),
					scrollInfo: (t) => theme.fg("dim", t),
					noMatch: (t) => theme.fg("warning", t),
				}, {
					truncatePrimary: (ctx) => truncateLeft(ctx.text, ctx.maxWidth),
				});

				list.onSelect = (item) => {
					done(item.value);
				};
				list.onCancel = () => done(null);
				container.addChild(list);

				container.addChild(
					new Text(theme.fg("dim", "↑↓ navigate • enter select • esc close • type to filter"), 1, 0)
				);

				const bordered = new BorderedContainer(container, (s: string) => theme.fg("accent", s));

				return {
					render: (w) => bordered.render(w),
					invalidate: () => bordered.invalidate(),
					handleInput: (data) => {
						list.handleInput(data);
						tui.requestRender();
					},
				};
			}, { overlay: true });

			if (!picked) return;

			if (picked === ACTION_ACCEPT) {
				await acceptAll(ctx);
				return;
			}
			if (picked === ACTION_DECLINE) {
				await declineAll(ctx);
				return;
			}

			const t = tracked.get(picked);
			if (!t) {
				ctx.ui.notify("filechanges: entry not found (log was cleared).", "warning");
				continue;
			}

			const action = await showDiffView(ctx, t);
			if (action === "back") continue;
			if (action === "accept") {
				await acceptFile(ctx, t.path, ctx.cwd);
				continue;
			}
			if (action === "decline") {
				await declineFile(ctx, t.path, ctx.cwd);
				continue;
			}
			overlayActive = false;
		}
	}

	async function showDiffView(ctx: ExtensionCommandContext, t: TrackedFile): Promise<string | null> {
		const md = "```diff\n" + (t.diff.trimEnd() || "(no diff)") + "\n```";

		return ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
			// Inner fixed lines: title + help text = 2
			// BorderedContainer adds: top border + bottom border = 2
			// Total fixed: 4 lines
			const FIXED_LINES = 2;
			const BORDERED_OVERHEAD = 2;
			const termRows = tui.terminal.rows;
			const scrollRows = Math.max(1, termRows - FIXED_LINES - BORDERED_OVERHEAD);

			const scrollView = new ScrollView(new Markdown(md, 1, 0, getMarkdownTheme()), scrollRows);

			const container = new Container();
			container.addChild(new Text(theme.fg("accent", theme.bold(t.displayPath)), 1, 0));
			container.addChild(scrollView);

			const helpText = [
				"ctrl+a = accept",
				"ctrl+u = undo",
				"↑↓/pgup/pgdn = scroll",
				"esc = back",
			].join("  •  ");
			container.addChild(new Text(theme.fg("dim", helpText), 1, 0));

			const bordered = new BorderedContainer(container, (s: string) => theme.fg("accent", s));

			return {
				render: (w) => bordered.render(w),
				invalidate: () => bordered.invalidate(),
				handleInput: (data) => {
					if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
						done("back");
					} else if (matchesKey(data, Key.ctrl("a"))) {
						done("accept");
					} else if (matchesKey(data, Key.ctrl("u"))) {
						done("decline");
					} else if (matchesKey(data, Key.up)) {
						scrollView.scrollUp();
						tui.requestRender();
					} else if (matchesKey(data, Key.down)) {
						scrollView.scrollDown();
						tui.requestRender();
					} else if (matchesKey(data, Key.pageUp)) {
						scrollView.scrollUp(scrollRows);
						tui.requestRender();
					} else if (matchesKey(data, Key.pageDown)) {
						scrollView.scrollDown(scrollRows);
						tui.requestRender();
					} else if (matchesKey(data, Key.home)) {
						scrollView.scrollToTop();
						tui.requestRender();
					} else if (matchesKey(data, Key.end)) {
						scrollView.scrollToBottom();
						tui.requestRender();
					} else {
						tui.requestRender();
					}
				},
			};
		}, { overlay: true });
	}

	// -----------------------------------------------------------------------
	// Commands
	// -----------------------------------------------------------------------

	pi.registerCommand("filechanges", {
		description: "Show files changed by pi and inspect diffs",
		handler: async (_args, ctx) => {
			(ctx as any).args = _args;
			await showFilechangesOverlay(ctx);
		},
	});

	pi.registerCommand("filechanges-accept", {
		description: "Accept pi-made changes (keeps files, clears log)",
		handler: async (args, ctx) => {
			(ctx as any).args = args ? args.split(/\s+/g).filter(Boolean) : [];
			await acceptAll(ctx);
		},
	});

	pi.registerCommand("filechanges-decline", {
		description: "Decline pi-made changes (reverts files, clears log)",
		handler: async (args, ctx) => {
			(ctx as any).args = args ? args.split(/\s+/g).filter(Boolean) : [];
			await declineAll(ctx);
		},
	});

	// -----------------------------------------------------------------------
	// Session lifecycle
	// -----------------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		await rebuildFromDisk(ctx);
	});

	pi.on("session_switch", async (_event, ctx) => {
		await rebuildFromDisk(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		await rebuildFromDisk(ctx);
	});

	pi.on("session_fork", async (_event, ctx) => {
		await rebuildFromDisk(ctx);
	});

	// -----------------------------------------------------------------------
	// Tool call interception
	//
	// CRITICAL: The baseline MUST be saved in tool_call (before execution),
	// not tool_result (after execution). In tool_call, the file still has
	// its original content; in tool_result, it's already been modified.
	// -----------------------------------------------------------------------

	pi.on("tool_call", async (event, ctx) => {
		if (isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
			const { absPath, relPath, displayPath } = normalizeToolPath(ctx.cwd, event.input.path);

			// Skip binary files
			if (await isBinaryFile(absPath)) return;

			// If no baseline exists yet, save it NOW — before the tool executes.
			// A failed baseline save degrades gracefully (file won't appear in
			// changes list) but does NOT block pi's core functionality.
			if (!baselines.has(relPath)) {
				const beforeMtime = await getFileMtime(absPath);
				const result = await saveBaselineToDisk(ctx.cwd, ctx.sessionManager.getSessionId(), relPath, absPath, beforeMtime);
				if (result) {
					baselines.set(relPath, {
						path: relPath,
						absPath,
						displayPath,
						originalContent: result.originalContent,
						mtimeMs: result.entry.mtimeMs,
						createdAt: result.entry.timestamp,
					});
				}
			}

			pendingByToolCallId.set(event.toolCallId, {
				path: relPath,
				absPath,
			});
		}
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.isError) {
			pendingByToolCallId.delete(event.toolCallId);
			return;
		}

		if (!isEditToolResult(event) && !isWriteToolResult(event)) return;

		const pending = pendingByToolCallId.get(event.toolCallId);
		pendingByToolCallId.delete(event.toolCallId);
		if (!pending) return;

		// Recompute diff — baseline was already saved in tool_call.
		// We know the file just changed, so unconditional recompute.
		const currentContent = await recomputeTrackedFile(ctx, pending.path);

		// If file is back to original, remove baseline + untrack
		const baseline = baselines.get(pending.path);
		if (baseline) {
			const backToOriginal =
				(baseline.originalContent !== null && currentContent === baseline.originalContent) ||
				(baseline.originalContent === null && currentContent === null);

			if (backToOriginal) {
				baselines.delete(pending.path);
				tracked.delete(pending.path);
				await removeBaselineFromDisk(ctx.cwd, ctx.sessionManager.getSessionId(), pending.path);
			}
		}

		updateUi(ctx);
	});
}
