import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { parseArguments, serializeArguments } from "./core/arguments.mjs";
import { executionPlatform, isAbsoluteExecutionPath } from "./core/execution-paths.mjs";
import { validateTitleEdit } from "./core/settings.mjs";
import { DEFAULT_THEME_COLOR, normalizeThemeColor } from "./core/theme.mjs";
import { readIntervalSeconds, readActionOnPress } from "./core/timer-settings.mjs";

export type ScriptDraft = {
	source: string;
	extension: string;
	interpreter: string;
	args: string;
	cwd: string;
	title?: string;
};

export const MAX_IMPORT_DOCUMENT_BYTES = 1_048_576;
export type ScriptDocument = ScriptDraft & {
	title: string;
	themeColor: string;
	rememberRunningState?: boolean;
	intervalSeconds?: number;
	actionOnPress?: "refresh" | "stop";
};

/** Read only the explicitly selected regular file, with one extra byte to detect growth past the cap. */
export async function readScriptDocument(input: unknown): Promise<string> {
	if (typeof input !== "string" || !input || input.length > 8192 || !isAbsoluteExecutionPath(input)) return invalidImport();
	const requireFile = (info: { isFile(): boolean; size: number }) => {
		if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 0) return invalidImport();
		if (info.size > MAX_IMPORT_DOCUMENT_BYTES) return oversizedDocument();
	};
	requireFile(await stat(input));
	const file = await open(input, "r");
	try {
		requireFile(await file.stat());
		const buffer = Buffer.alloc(MAX_IMPORT_DOCUMENT_BYTES + 1);
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
			if (offset > MAX_IMPORT_DOCUMENT_BYTES) return oversizedDocument();
		}
		return buffer.toString("utf8", 0, offset);
	} finally { await file.close(); }
}

function oversizedDocument(): never {
	throw Object.assign(new Error("Import document exceeds the size limit."), { diagnosticCode: "JSON_IMPORT_INVALID" });
}

/** JSON imports are complete configurations; URL drafts retain their original partial semantics. */
export function parseScriptDocument(text: unknown, actionUuid: string): ScriptDocument {
	if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_IMPORT_DOCUMENT_BYTES) return invalidImport();
	let value: Record<string, unknown>;
	try { value = JSON.parse(text); } catch { return invalidImport(); }
	if (!value || typeof value !== "object" || Array.isArray(value)) return invalidImport();
	const loop = actionUuid === "git.renaudcerrato.deckforge.loop";
	const remembers = loop || actionUuid === "git.renaudcerrato.deckforge.stream";
	if (!remembers && actionUuid !== "git.renaudcerrato.deckforge.run") return invalidImport();
	const launchKeys = ["source", "extension", "interpreter", "args", "cwd", "title"];
	const allowed = [...launchKeys, "themeColor", ...(remembers ? ["rememberRunningState"] : []),
		...(loop ? ["intervalSeconds", "actionOnPress"] : [])];
	if (Object.keys(value).some(key => !allowed.includes(key))
		|| launchKeys.some(key => Object.hasOwn(value, key) && typeof value[key] !== "string")) return invalidImport();
	const draft = parseLaunchConfiguration(Object.fromEntries(Object.entries(value).filter(([key]) => launchKeys.includes(key))));
	if (/[^a-z0-9]/.test(draft.extension)) return invalidImport();
	if (process.platform === "win32" && !draft.interpreter) return invalidImport();
	if (Object.hasOwn(value, "rememberRunningState") && typeof value.rememberRunningState !== "boolean") return invalidImport();
	if (Object.hasOwn(value, "themeColor") && (typeof value.themeColor !== "string" || value.themeColor.length !== 7)) return invalidImport();
	return { ...draft, title: draft.title ?? "",
		themeColor: Object.hasOwn(value, "themeColor") ? normalizeThemeColor(value.themeColor) : DEFAULT_THEME_COLOR,
		...(remembers ? { rememberRunningState: (value.rememberRunningState ?? true) as boolean } : {}),
		...(loop ? { intervalSeconds: readIntervalSeconds(value), actionOnPress: readActionOnPress(value) } : {}),
	};
}

function invalidImport(): never {
	throw Object.assign(new Error("Script import needs correction."), { diagnosticCode: "INVALID_SETTINGS" });
}

/** Only plaintext and literal launch configuration cross this untrusted boundary. */
export function parseScriptDraft(input: unknown): ScriptDraft {
	const draft = parseLaunchConfiguration(input);
	if (Buffer.byteLength(draft.source, "utf8") > 131_072) return invalidImport();
	return draft;
}

function parseLaunchConfiguration(input: unknown): ScriptDraft {
	if (!input || typeof input !== "object" || Array.isArray(input)) return invalidImport();
	const value = input as Record<string, unknown>;
	if (Object.keys(value).some(key => !["source", "extension", "interpreter", "args", "cwd", "title"].includes(key))) return invalidImport();
	if (typeof value.source !== "string" || !value.source.trim() || value.source.includes("\0")) return invalidImport();
	if (typeof value.extension !== "string" || !/^[a-z0-9]{1,12}$/.test(value.extension)) return invalidImport();
	const interpreter = value.interpreter ?? "";
	const cwd = value.cwd ?? "";
	const args = value.args ?? (interpreter ? "{{script}}" : "");
	if (typeof interpreter !== "string" || interpreter.length > 8192 || interpreter.includes("\0")
		|| (interpreter && !isAbsoluteExecutionPath(interpreter))) return invalidImport();
	if (typeof cwd !== "string" || cwd.length > 8192 || cwd.includes("\0")
		|| (cwd && !isAbsoluteExecutionPath(cwd))) return invalidImport();
	if (typeof args !== "string" || args.length > 32_768) return invalidImport();
	const argv = parseArguments(args, executionPlatform());
	if (argv.length > 256 || argv.some(arg => typeof arg !== "string"
		|| arg.length > 8192 || arg.includes("\0"))) return invalidImport();
	if (argv.filter(arg => arg === "{{script}}").length !== (interpreter ? 1 : 0)
		|| argv.some(arg => arg !== "{{script}}" && arg.includes("{{script}}"))) return invalidImport();
	const draft: ScriptDraft = { source: value.source, extension: value.extension, interpreter, args, cwd };
	if (Object.hasOwn(value, "title")) {
		validateTitleEdit(value.title);
		draft.title = value.title as string;
	}
	return draft;
}

/** Called only for an authorized import. Names and storage locations are plugin-owned. */
export async function writeImportedScript(draft: ScriptDraft): Promise<{ executable: string; argsText: string; cwd: string; title?: string }> {
	if (process.platform !== "darwin" && process.platform !== "win32") return invalidImport();
	if (process.platform === "win32" && !draft.interpreter) return invalidImport();
	const base = process.platform === "win32" ? process.env.LOCALAPPDATA
		: path.join(homedir(), "Library", "Application Support");
	if (!base || !isAbsoluteExecutionPath(base)) return invalidImport();
	await mkdir(base, { recursive: true });
	let directory = await realpath(base);
	for (const segment of ["git.renaudcerrato.deckforge", "scripts"]) {
		directory = path.join(directory, segment);
		try { await mkdir(directory, { mode: 0o700 }); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const info = await lstat(directory);
		if (!info.isDirectory() || info.isSymbolicLink()) return invalidImport();
	}
	const filename = path.join(directory, `${randomUUID()}.${draft.extension}`);
	const file = await open(filename, "wx", 0o700);
	try { await file.writeFile(draft.source, "utf8"); } finally { await file.close(); }
	return {
		executable: draft.interpreter || filename,
		argsText: serializeArguments(parseArguments(draft.args, executionPlatform()).map(arg => arg === "{{script}}" ? filename : arg), executionPlatform()),
		cwd: draft.cwd,
		...(Object.hasOwn(draft, "title") ? { title: draft.title } : {}),
	};
}
