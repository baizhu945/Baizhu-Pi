import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";
import {
	COLLAPSE_KEY_OFF,
	formatKeySpecForDisplay,
	loadConfig,
	resolveCollapseKey,
	validateGuidanceFields,
} from "./config.js";
import {
	ASK_USER_BLOCKED_EVENT,
	ASK_USER_PROMPT_EVENT,
	type AskUserBlockedEventPayload,
	type AskUserPromptEventPayload,
} from "./events.js";
// Static import is fine — rpc-fallback pulls only types + the i18n bridge,
// none of the ~560ms TUI render graph that QuestionnaireSession lazy-loads.
import { type DialogUI, hasDialogUI, runRpcQuestionnaire } from "./rpc-fallback.js";
import { displayLabel, t } from "./state/i18n-bridge.js";
import { sentinelsToAppend } from "./state/row-intent.js";
import { normalizeQuestionParams } from "./tool/normalize-params.js";
import { buildQuestionnaireResponse, buildToolResult } from "./tool/response-envelope.js";
import {
	MAX_OPTIONS,
	MAX_QUESTIONS,
	MIN_OPTIONS,
	type QuestionData,
	type QuestionnaireError,
	type QuestionnaireResult,
	type QuestionParams,
	QuestionParamsSchema,
} from "./tool/types.js";
import { validateQuestionnaire } from "./tool/validate-questionnaire.js";
import type { WrappingSelectItem } from "./view/components/wrapping-select.js";

function emitAskUserPromptEvent(pi: ExtensionAPI, params: QuestionParams): void {
	const payload: AskUserPromptEventPayload = {
		questions: params.questions.map((q) => ({
			question: q.question,
			header: q.header,
			multiSelect: q.multiSelect ?? false,
			options: q.options.map((o) => ({
				label: o.label,
				description: o.description,
				hasPreview: typeof o.preview === "string" && o.preview.length > 0,
			})),
		})),
	};
	pi.events.emit(ASK_USER_PROMPT_EVENT, payload);
}

const blockedCounts = new WeakMap<ExtensionAPI, number>();
function emitAskUserBlockedEvent(pi: ExtensionAPI, active: boolean): void {
	const previous = blockedCounts.get(pi) ?? 0;
	const count = Math.max(0, previous + (active ? 1 : -1));
	blockedCounts.set(pi, count);
	if ((previous > 0) === (count > 0)) return;
	const payload: AskUserBlockedEventPayload = { active };
	pi.events.emit(ASK_USER_BLOCKED_EVENT, payload);
}

/** Non-interactive host backstop (the reconciler normally strips the tool first). */
function rejectWithoutUi() {
	return buildToolResult(ERROR_NO_UI, { answers: [], cancelled: true, error: "no_ui" });
}

/** Sequential native-dialog walker for RPC hosts; brackets it with the blocked-event pair + terminal bell. */
async function runRpcPath(pi: ExtensionAPI, ui: DialogUI, typed: QuestionParams, signal: AbortSignal, remainingTime: () => number) {
	try {
		emitAskUserBlockedEvent(pi, true);
		emitTerminalAttention();
		return await resolveRpcResult(ui, typed, signal, remainingTime);
	} finally {
		emitAskUserBlockedEvent(pi, false);
	}
}

/** Canonical tool name — single source of truth shared with the reconcile module. */
export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";
export const ANSWER_TIMEOUT_MS = 15 * 60 * 1000;

const TIMEOUT_MESSAGE = "The user did not respond within 15 minutes. Use your own judgment to decide whether to continue and which approach to take. If you continue, proceed with a reasonable assumption.";

const ERROR_NO_UI = "Error: UI is not available in this session. The user did not see the questions; ask through the interactive lead or parent session.";

export function canAskUser(ctx: Pick<ExtensionContext, "hasUI" | "mode">): boolean {
	// Fusion's private RPC transport cancels UI requests instead of forwarding
	// them to a human. Such transport cancellation must never become a decline.
	return ctx.hasUI && !(ctx.mode === "rpc" && process.env.UNIPI_FUSION_CHILD === "1");
}

const ERROR_NO_CUSTOM_UI =
	"Error: this client cannot render the questionnaire (custom UI is unavailable, e.g. RPC/ACP hosts such as Zed or Paseo). The user never saw the questions — do NOT treat this as a decline. Ask the questions as plain chat text instead, without using this tool.";

const ERROR_SESSION_LOAD_FAILED =
	"Error: the questionnaire UI failed to load — the host's installed dependencies were likely replaced or removed on disk while Pi was running (e.g. a package-manager install touched the store). The user never saw the questions — do NOT treat this as a decline. Ask the questions as plain chat text instead, and tell the user that restoring this tool requires repairing the install if needed and restarting Pi.";

const ERROR_STALE_MODULE_CACHE =
	"Error: the questionnaire UI cannot load — the host's module cache went stale after an earlier failed load (typically dependencies replaced on disk mid-session). This is unrecoverable within the current Pi process. The user never saw the questions — do NOT treat this as a decline. Ask the questions as plain chat text instead, and tell the user to restart Pi to restore this tool.";

/** Standard terminal bell — same byte rpiv-warp exports as OSC_TERMINATOR. */
export const BEL = "\x07";

/**
 * Emit one portable terminal attention signal without touching redirected output.
 * Writes to stdout rather than rpiv-warp's `/dev/tty` transport: the `isTTY` gate
 * both proves an interactive terminal owns the coming wait and keeps the byte out
 * of piped RPC transports (VS Code pendant, Zed) — a `/dev/tty` write would ring
 * even when the questionnaire renders in a remote host's own UI.
 */
function emitTerminalAttention(): void {
	try {
		if (process.stdout.isTTY) process.stdout.write(BEL);
	} catch {
		// Terminal attention is best effort; the questionnaire must still proceed.
	}
}

async function notifyDesktop(pi: ExtensionAPI): Promise<void> {
	try {
		await pi.exec("notify-send", ["--app-name=Pi", "Pi is waiting for your input", "Open the Pi session to answer."], { timeout: 5000 });
	} catch {
		// Notification delivery is best effort. The dialog can still be answered.
	}
}

// Also release the tool if a UI host never settles its pending dialog promise.
async function waitForDialog<T>(open: () => Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const onAbort = () => reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		try { void open().then(resolve, reject); } catch (error) { reject(error); }
		const result = await promise;
		signal.throwIfAborted();
		return result;
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/** Delay before the background session-graph pre-warm; mirrors rpiv-workflow's /wf prewarm. */
export const PREWARM_DELAY_MS = 2000;

type SessionModule = typeof import("./state/questionnaire-session.js");

type SessionRef = { current: import("./state/questionnaire-session.js").QuestionnaireSession | null };
type OverlayHandleRef = { current: OverlayHandle | undefined };

type SessionLoad =
	| { ok: true; module: SessionModule }
	| { ok: false; error: Extract<QuestionnaireError, "session_load_failed" | "stale_module_cache">; message: string };

/**
 * Lazy-load the ~560ms QuestionnaireSession view/TUI render graph, guarding
 * the two failure shapes of issue #107. Pi's jiti loader registers a module in
 * its graph cache BEFORE evaluating the body and does not evict it when
 * evaluation throws (jiti 2.7.0), so one failed load — e.g. `pnpm install
 * --force` replacing the store entry mid-session — leaves every later import
 * of this specifier resolving to a namespace without the class. That state is
 * unrecoverable in-process (cache-busting specifiers fail jiti resolution);
 * both branches therefore return an LLM-facing envelope that names the restart
 * requirement instead of leaking a bare "not a constructor" TypeError.
 */
export async function loadQuestionnaireSession(): Promise<SessionLoad> {
	let mod: SessionModule;
	try {
		mod = await import("./state/questionnaire-session.js");
	} catch (e) {
		const cause = e instanceof Error ? e.message : String(e);
		return { ok: false, error: "session_load_failed", message: `${ERROR_SESSION_LOAD_FAILED} (cause: ${cause})` };
	}
	if (typeof mod.QuestionnaireSession !== "function") {
		const keys = JSON.stringify(Object.keys(mod));
		return {
			ok: false,
			error: "stale_module_cache",
			message: `${ERROR_STALE_MODULE_CACHE} (resolved namespace keys: ${keys})`,
		};
	}
	return { ok: true, module: mod };
}

/**
 * Register the raw terminal listener that toggles collapse while the overlay is hidden.
 * Returns the remover, or undefined when the key is off / the host has no raw input hook —
 * callers derive `canReopenWhileHidden` from that.
 */
function registerCollapseKeyListener(
	ctx: ExtensionContext,
	collapseKey: string,
	sessionRef: SessionRef,
	overlayHandleRef: OverlayHandleRef,
): (() => void) | undefined {
	if (collapseKey === COLLAPSE_KEY_OFF || typeof ctx.ui.onTerminalInput !== "function") return undefined;
	let hasAnnouncedHide = false;
	return ctx.ui.onTerminalInput((data) => {
		const handle = overlayHandleRef.current;
		if (!handle) return undefined;
		// Only act while the questionnaire is hidden (its handleInput is
		// unreachable) or actually focused. When some other overlay is on
		// top (e.g. `/btw`), leave the keystroke to that overlay instead of
		// toggling the questionnaire from underneath it.
		if (!handle.isHidden() && !handle.isFocused()) return undefined;
		if (!matchesKey(data, collapseKey as Parameters<typeof matchesKey>[1])) return undefined;
		// Kitty-protocol terminals report press, repeat, and release separately.
		// Toggle only on the initial press so a tap does not immediately reopen
		// the overlay and a held key does not toggle it repeatedly.
		if (isKeyRelease(data) || isKeyRepeat(data)) return { consume: true };
		sessionRef.current?.toggleCollapsedExternal();
		if (handle.isHidden() && !hasAnnouncedHide) {
			hasAnnouncedHide = true;
			ctx.ui.notify?.(`ask_user_question hidden — press ${formatKeySpecForDisplay(collapseKey)} to reopen`, "info");
		}
		return { consume: true };
	});
}

/**
 * Build the `ctx.ui.custom` component factory: constructs the session (capturing it in
 * `sessionRef`) and exposes its component. `editInput` keeps its two dynamic imports —
 * they must stay lazy per-invocation.
 */
function makeSessionFactory(config: {
	ctx: ExtensionContext;
	typed: QuestionParams;
	itemsByTab: WrappingSelectItem[][];
	collapseKey: string;
	canReopenWhileHidden: boolean;
	sessionRef: SessionRef;
	overlayHandleRef: OverlayHandleRef;
	Session: SessionModule["QuestionnaireSession"];
	signal: AbortSignal;
}) {
	const { ctx, typed, itemsByTab, collapseKey, canReopenWhileHidden, sessionRef, Session } = config;
	return (
		tui: TUI,
		theme: Theme,
		keybindings: import("./state/questionnaire-session.js").QuestionnaireSessionConfig["keybindings"],
		done: (result: QuestionnaireResult) => void,
	): import("./state/questionnaire-session.js").QuestionnaireSessionComponent => {
		config.signal.throwIfAborted();
		const session = new Session({
			tui,
			theme,
			params: typed,
			itemsByTab,
			done: result => {
				// Pi's custom() closer otherwise pops the last overlay, which may be
				// another dialog above this hidden questionnaire. Redirect that one
				// synchronous removal to our own public handle and restore the API.
				const handle = config.overlayHandleRef.current;
				if (!handle) { done(result); return; }
				const original = tui.hideOverlay;
				tui.hideOverlay = () => handle.hide();
				try { done(result); } finally { tui.hideOverlay = original; }
			},
			keybindings,
			editInput: async (value) => {
				try {
					const [{ SettingsManager }, { editWithExternalEditor }] = await Promise.all([
						import("@earendil-works/pi-coding-agent"),
						import("./state/external-editor.js"),
					]);
					config.signal.throwIfAborted();
					const editorCommand = SettingsManager.create(ctx.cwd, undefined, {
						projectTrusted: ctx.isProjectTrusted(),
					}).getExternalEditorCommand();
					if (!editorCommand) throw new Error("No external editor command is configured");
					return await editWithExternalEditor(tui, editorCommand, value, config.signal);
				} catch (error) {
					if (config.signal.aborted) return undefined;
					const message = error instanceof Error ? error.message : String(error);
					ctx.ui.notify(`${t("editor.failed", "External editor failed")}: ${message}`, "error");
					return undefined;
				}
			},
			collapseKey,
			canReopenWhileHidden,
		});
		sessionRef.current = session;
		return session.component;
	};
}

/**
 * A TUI questionnaire ALWAYS resolves a QuestionnaireResult (cancel included), so
 * `undefined` uniquely means "host cannot render", never "user declined". RPC builds
 * that predate ctx.mode land here: run the dialog walker when the host has the
 * primitives; otherwise tell the model the user never saw the questions.
 */
async function resolveUndefinedResult(ctx: ExtensionContext, typed: QuestionParams, signal: AbortSignal, remainingTime: () => number) {
	if (hasDialogUI(ctx.ui)) {
		return resolveRpcResult(ctx.ui, typed, signal, remainingTime);
	}
	return buildToolResult(ERROR_NO_CUSTOM_UI, { answers: [], cancelled: true, error: "no_custom_ui" });
}

async function resolveRpcResult(ui: DialogUI, typed: QuestionParams, signal: AbortSignal, remainingTime: () => number) {
	const result = await waitForDialog(() => runRpcQuestionnaire(ui, typed, signal, remainingTime), signal);
	return buildQuestionnaireResponse(result, typed);
}

/**
 * Pre-warm the lazy session graph once startup settles (#107). A graph
 * evaluated while the paths Pi resolved at boot still exist stays in memory
 * for the process lifetime, so later on-disk dependency churn (e.g. `pnpm
 * install --force` replacing the store mid-session) can no longer poison
 * jiti's graph cache. Swallowed failure is safe: the first real call
 * re-imports and surfaces it through loadQuestionnaireSession's structured
 * envelope. unref keeps the timer from holding a non-TUI embedder's process
 * open.
 */
function prewarmSessionGraph(): ReturnType<typeof setTimeout> {
	const timer = setTimeout(() => void loadQuestionnaireSession().catch(() => undefined), PREWARM_DELAY_MS);
	timer.unref?.();
	return timer;
}

export function buildItemsForQuestion(question: QuestionData): WrappingSelectItem[] {
	const items: WrappingSelectItem[] = question.options.map((o) => ({
		kind: "option",
		label: o.label,
		description: o.description,
	}));
	for (const kind of sentinelsToAppend(question)) {
		items.push({ kind, label: displayLabel(kind) });
	}
	return items;
}

export const DEFAULT_PROMPT_SNIPPET = "Ask structured questions when user decisions are needed";
export const DEFAULT_PROMPT_GUIDELINES: string[] = [
	`Group up to ${MAX_QUESTIONS} questions per call, each with ${MIN_OPTIONS}-${MAX_OPTIONS} labeled options and concise descriptions.`,
	'Custom answers are automatic; do not add "Other" or "Type something." options. Put a recommended choice first with "(Recommended)".',
];

export const DEFAULT_TOOL_DESCRIPTION = "Ask for missing requirements, preferences, or decisions. Use multiSelect for multiple choices; options[].preview accepts markdown for single-select comparisons. Users may enter a custom answer or cancel with Esc. The question times out after 15 minutes.";

async function runTuiPath(pi: ExtensionAPI, ctx: ExtensionContext, typed: QuestionParams, signal: AbortSignal, remainingTime: () => number) {
	const itemsByTab: WrappingSelectItem[][] = typed.questions.map((q) => buildItemsForQuestion(q));

	// Lazy — QuestionnaireSession pulls the ~560ms view/TUI render graph;
	// load it only when the tool runs, not at extension registration.
	const sessionLoad = await waitForDialog(loadQuestionnaireSession, signal);
	if (!sessionLoad.ok) {
		return buildToolResult(sessionLoad.message, { answers: [], cancelled: true, error: sessionLoad.error });
	}
	const { QuestionnaireSession } = sessionLoad.module;
	// Resolve the collapse/expand key spec from config. Default is `ctrl+]`; users
	// with non-US layouts (e.g. Latin American, where `]` is shifted) can override
	// via the `collapseKey` config field. `resolveCollapseKey` also accepts the
	// sentinel value `"off"` to disable the shortcut entirely.
	const collapseKey = resolveCollapseKey(loadConfig());

	// Capture the overlay handle so the session can call `setHidden()` when the
	// user toggles collapse, and register a raw terminal input listener for the
	// same key so the toggle still works while the overlay is hidden (pi-tui does
	// not route input to a hidden overlay's `component.handleInput`).
	const sessionRef: SessionRef = { current: null };
	const overlayHandleRef: OverlayHandleRef = { current: undefined };
	const removeOverlayInputListener = registerCollapseKeyListener(ctx, collapseKey, sessionRef, overlayHandleRef);
	// Hiding the overlay is only reversible through the raw listener above, so
	// the session may emit `setHidden` only when it was actually registered;
	// otherwise collapse falls back to the visible one-line row.
	const canReopenWhileHidden = removeOverlayInputListener !== undefined;
	const onAbort = () => { if (overlayHandleRef.current) sessionRef.current?.cancel(); };
	signal.addEventListener("abort", onAbort, { once: true });

	try {
		emitAskUserBlockedEvent(pi, true);
		emitTerminalAttention();
		const result = await waitForDialog(() => ctx.ui.custom<QuestionnaireResult>(
			makeSessionFactory({
				ctx,
				typed,
				itemsByTab,
				collapseKey,
				canReopenWhileHidden,
				sessionRef,
				overlayHandleRef,
				Session: QuestionnaireSession,
				signal,
			}),
			{
				overlay: true,
				overlayOptions: {
					anchor: "bottom-center",
					width: "100%",
					maxHeight: "100%",
					margin: { left: 0, right: 0, bottom: 0 },
				},
				onHandle: (handle) => {
					overlayHandleRef.current = handle;
					sessionRef.current?.setOverlayHandle(handle);
					if (signal.aborted) sessionRef.current?.cancel();
				},
			},
		), signal);

		if (result === undefined) {
			return await resolveUndefinedResult(ctx, typed, signal, remainingTime);
		}

		return buildQuestionnaireResponse(result, typed);
	} finally {
		signal.removeEventListener("abort", onAbort);
		removeOverlayInputListener?.();
		emitAskUserBlockedEvent(pi, false);
	}
}

export function registerAskUserQuestionTool(pi: ExtensionAPI): void {
	const activeRequests = new Set<AbortController>();
	const cancelRequests = () => {
		for (const controller of activeRequests) controller.abort(new Error("Questionnaire cancelled after session change"));
		activeRequests.clear();
	};
	const guidance = validateGuidanceFields(loadConfig().guidance);
	pi.registerTool({
		name: ASK_USER_QUESTION_TOOL_NAME,
		label: "Ask User Question",
		description: guidance.description ?? DEFAULT_TOOL_DESCRIPTION,
		promptSnippet: guidance.promptSnippet ?? DEFAULT_PROMPT_SNIPPET,
		promptGuidelines: guidance.promptGuidelines ?? DEFAULT_PROMPT_GUIDELINES,
		parameters: QuestionParamsSchema,

		async execute(_toolCallId, params, callerSignal, _onUpdate, ctx) {
			callerSignal?.throwIfAborted();
			// Normalize once so validation, the UI, and the prompt event use the same text.
			const typed = normalizeQuestionParams(params as unknown as QuestionParams);
			if (!canAskUser(ctx)) return rejectWithoutUi();
			const validation = validateQuestionnaire(typed);
			if (!validation.ok) {
				return buildToolResult(validation.message, { answers: [], cancelled: true, error: validation.error });
			}

			const controller = new AbortController();
			activeRequests.add(controller);
			const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
			const timeout = new Error("Questionnaire timed out");
			const deadline = performance.now() + ANSWER_TIMEOUT_MS;
			const remainingTime = () => Math.max(1, Math.ceil(deadline - performance.now()));
			const timer = setTimeout(() => controller.abort(timeout), ANSWER_TIMEOUT_MS);
			try {
				emitAskUserPromptEvent(pi, typed);
				signal.throwIfAborted();
				void notifyDesktop(pi);
				// RPC hosts expose native select/input dialogs in place of custom UI.
				if (ctx.mode === "rpc" && hasDialogUI(ctx.ui)) {
					return await runRpcPath(pi, ctx.ui, typed, signal, remainingTime);
				}
				return await runTuiPath(pi, ctx, typed, signal, remainingTime);
			} catch (error) {
				if (error !== timeout) throw error;
				return buildToolResult(TIMEOUT_MESSAGE, { answers: [], cancelled: true, error: "timeout" });
			} finally {
				clearTimeout(timer);
				activeRequests.delete(controller);
			}
		},
	});

	const prewarm = prewarmSessionGraph();
	pi.on("session_before_switch", cancelRequests);
	pi.on("session_shutdown", () => { clearTimeout(prewarm); cancelRequests(); });
}

export { buildQuestionnaireResponse, buildToolResult };
