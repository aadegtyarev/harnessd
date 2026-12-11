import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Bot, type Transformer } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	HarnessRegistryEntry,
	TransportEvent,
	TransportResult,
} from "../src/core/ports.js";
import type {
	HarnessEvent,
	InputFailure,
	InputId,
	SessionId,
	SessionSummary,
} from "../src/core/types.js";
import { ClaudeCodeHarnessAdapter } from "../src/harness/claude-code-harness.js";
import { TelegramPanelStore } from "../src/telegram-panel-store.js";
import {
	acquireTelegramPollingLock,
	TelegramTransportAdapter,
	telegramLockPath,
} from "../src/telegram-transport.js";
import { fakeProvider } from "./claude-code-fake.js";

const roots: string[] = [];
function telegramVisibleText(text: string): string {
	return text
		.replace(/<[^>]+>/g, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&");
}
function telegramBody(text: string): string {
	const footerStart = text.lastIndexOf("\n\n");
	return telegramVisibleText(
		footerStart < 0 ? text : text.slice(0, footerStart),
	);
}
function longAssistantMessage(id: string): string {
	const beginning = `${id}-BEGIN`;
	const ending = `${id}-END`;
	return `${beginning}\n${"x".repeat(25_000 - beginning.length - ending.length - 2)}\n${ending}`;
}
function hasSessionFooter(text: string, sessionId: string): boolean {
	const footerStart = text.lastIndexOf("\n\n");
	if (footerStart < 0) return false;
	const footer = text
		.slice(footerStart + 2)
		.replace(/<\/?code>/g, "")
		.replace(/ · \d+\/\d+$/, "");
	return footer === sessionId || footer.endsWith(` · ${sessionId}`);
}
async function temp() {
	const dir = await mkdtemp(path.join(os.tmpdir(), "telegram-adapter-"));
	roots.push(dir);
	return dir;
}
function stubFileDownload() {
	const mock = vi.fn(async (_url: URL) => new Response(Buffer.from("hello")));
	vi.stubGlobal("fetch", mock);
	return mock;
}
afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	await Promise.all(
		roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

type Context = {
	from?: { id: number };
	chat?: { id: number; type: string };
	message?: {
		text?: string;
		caption?: string;
		document?: { file_id: string; file_name?: string; file_size?: number };
		photo?: readonly {
			file_id: string;
			file_size?: number;
			width: number;
			height: number;
		}[];
		message_id?: number;
		reply_to_message?: {
			message_id: number;
			text?: string;
			from?: { id: number; is_bot?: boolean };
			entities?: readonly { type: string; offset: number; length: number }[];
		};
	};
	callbackQuery?: {
		id: string;
		data?: string;
		message?: { message_id: number };
	};
};
function replyPlainText(text?: string): string | undefined {
	return text?.replace(/<code>(.*?)<\/code>/g, "$1");
}
function replyCodeEntities(text?: string) {
	if (!text) return [];
	const match = /<code>(.*?)<\/code>/.exec(text);
	if (!match) return [];
	const offset = text.slice(0, match.index).replace(/<[^>]+>/g, "").length;
	return [{ type: "code", offset, length: (match[1] ?? "").length }];
}
/** Re-renders the stored panel in place, as automatic refreshes and in-panel navigation do. */
function refreshPanel(
	adapter: unknown,
	chatId = 42,
	sender = 42,
): Promise<void> {
	return (
		adapter as {
			refreshExistingPanel(chatId: number, sender: number): Promise<void>;
		}
	).refreshExistingPanel(chatId, sender);
}

/** Panel messages that were neither deleted nor stripped of their buttons. */
function livePanels(bot: MockBot): number[] {
	const deleted = new Set(
		bot.api.deleteMessage.mock.settledResults.flatMap((outcome, index) =>
			outcome.type === "fulfilled"
				? [bot.api.deleteMessage.mock.calls[index]?.[1] as number]
				: [],
		),
	);
	return bot.sent
		.filter(({ text }) => text.includes("📌 Панель сессий"))
		.map(({ message_id }) => message_id as number)
		.filter(
			(id) =>
				!deleted.has(id) &&
				!bot.edited.some(
					({ messageId, options }) =>
						messageId === id &&
						JSON.stringify(options) ===
							JSON.stringify({ reply_markup: { inline_keyboard: [] } }),
				),
		);
}

function panelIdOf(adapter: unknown, chatId = 42): number | undefined {
	return (
		adapter as { panelMessageIds: Map<number, number> }
	).panelMessageIds.get(chatId);
}

function liveCardOf(adapter: unknown) {
	const card = (
		adapter as {
			liveActivities: Map<
				string,
				{
					messageId?: number;
					renderQueue: Promise<void>;
					runCardRetryAfterMs?: number;
					turnGeneration: number;
					cardExhausted?: boolean;
					statsTimer?: NodeJS.Timeout;
					pendingRunCardLifecycle?: string;
				}
			>;
		}
	).liveActivities
		.values()
		.next().value;
	if (!card) throw new Error("No live card");
	return card;
}
function cardRetryDeadline(adapter: unknown): number {
	const deadline = liveCardOf(adapter).runCardRetryAfterMs;
	if (deadline === undefined) throw new Error("No card cooldown");
	return deadline;
}

class MockBot {
	botInfo = { id: 999 };
	middleware?: (ctx: Context, next: () => Promise<void>) => Promise<void>;
	handler?: (ctx: Context) => Promise<void>;
	photoHandler?: (ctx: Context) => Promise<void>;
	callbackHandler?: (ctx: Context) => Promise<void>;
	sent: { chatId: number; text: string; message_id?: number }[] = [];
	get lastForceReplyMessageId(): number | undefined {
		const index = this.sendOptions.findLastIndex(
			(option) =>
				(option as { reply_markup?: { force_reply?: boolean } } | undefined)
					?.reply_markup?.force_reply,
		);
		return index < 0 ? undefined : this.sent[index]?.message_id;
	}
	reactions: { chatId: number; messageId: number; reaction: unknown }[] = [];
	setMessageReactionBehavior: () => Promise<unknown> = async () => true;
	sendMessageBehavior: () => Promise<void> = async () => {};
	editMessageBehavior: () => Promise<void> = async () => {};
	deleteMessageBehavior: () => Promise<void> = async () => {};
	nextMessageId = 1000;
	lastMessageId?: number;
	edited: {
		chatId: number;
		messageId: number;
		text: string;
		options?: unknown;
	}[] = [];
	pinned: { chatId: number; messageId: number }[] = [];
	sendOptions: unknown[] = [];
	commandRegistrations: {
		commands: readonly { command: string; description: string }[];
		other?: unknown;
	}[] = [];
	setMyCommandsBehavior: () => Promise<void> = async () => {};
	startCalled?: () => void;
	startResolve?: () => void;
	startReject?: (error: Error) => void;
	startOptions?: { onStart?: () => void };
	initCalled = false;
	initSignal?: AbortSignal;
	initBehavior: (signal?: AbortSignal) => Promise<void> = async () => {};
	stopCalls = 0;
	stopBehavior: () => Promise<void> = async () => {
		this.finishStart();
	};
	api = {
		sendMessage: vi.fn(
			async (
				chatId: number,
				text: string,
				_other?: unknown,
				_signal?: AbortSignal,
			): Promise<unknown> => {
				if (telegramVisibleText(text).length > 4096)
					throw new Error("Telegram text limit exceeded");
				await this.sendMessageBehavior();
				const message_id = this.nextMessageId++;
				this.sent.push({ chatId, text, message_id });
				this.sendOptions.push(_other);
				this.lastMessageId = message_id;
				return { message_id };
			},
		),
		editMessageText: vi.fn(
			async (
				chatId: number,
				messageId: number,
				text: string,
				options?: unknown,
			) => {
				if (telegramVisibleText(text).length > 4096)
					throw new Error("Telegram text limit exceeded");
				await this.editMessageBehavior();
				this.edited.push({ chatId, messageId, text, options });
				return { message_id: messageId };
			},
		),
		deleteMessage: vi.fn(async (_chatId: number, _messageId: number) => {
			await this.deleteMessageBehavior();
			return true;
		}),
		unpinChatMessage: vi.fn(
			async (_chatId: number, _messageId: number) => true,
		),
		pinChatMessage: vi.fn(async (chatId: number, messageId: number) => {
			this.pinned.push({ chatId, messageId });
			return true;
		}),
		sendChatAction: vi.fn(async (_chatId: number) => true),
		sendDocument: vi.fn(
			async (
				_chatId: number,
				_document: unknown,
				_other?: unknown,
				_signal?: AbortSignal,
			) => true,
		),
		setMessageReaction: vi.fn(
			async (
				chatId: number,
				messageId: number,
				reaction: readonly { type: "emoji"; emoji: string }[],
			) => {
				this.reactions.push({ chatId, messageId, reaction });
				return this.setMessageReactionBehavior();
			},
		),
		answerCallbackQuery: vi.fn(async () => true),
		getFile: vi.fn(
			async (
				fileId: string,
			): Promise<{ file_path?: string; file_size?: number }> => ({
				file_path: `photos/${fileId}.jpg`,
				file_size: 5,
			}),
		),
		setMyCommands: vi.fn(
			async (
				commands: readonly { command: string; description: string }[],
				other?: unknown,
			) => {
				this.commandRegistrations.push({ commands, other });
				await this.setMyCommandsBehavior();
			},
		),
	};
	use(handler: (ctx: Context, next: () => Promise<void>) => Promise<void>) {
		this.middleware = handler;
	}
	on(filter: string, handler: (ctx: Context) => Promise<void>) {
		if (filter === "message:text") this.handler = handler;
		if (filter === "message:photo") this.photoHandler = handler;
		if (filter === "message:document") this.photoHandler = handler;
		if (filter === "callback_query:data") this.callbackHandler = handler;
	}
	init(signal?: AbortSignal): Promise<void> {
		this.initCalled = true;
		this.initSignal = signal;
		return this.initBehavior(signal);
	}
	start(options?: { onStart?: () => void }): Promise<void> {
		this.startOptions = options;
		this.startCalled?.();
		return new Promise<void>((resolve, reject) => {
			this.startResolve = resolve;
			this.startReject = reject;
		});
	}
	async stop(): Promise<void> {
		this.stopCalls++;
		await this.stopBehavior();
	}
	ready() {
		this.startOptions?.onStart?.();
	}
	finishStart() {
		this.startResolve?.();
	}
	failStart(error = new Error("secret raw polling error")) {
		this.startReject?.(error);
	}
	async update(
		chatId: number,
		text: string,
		options: {
			userId?: number;
			chatType?: string;
			missingSender?: boolean;
			replyToMessageId?: number;
			replyToMessageText?: string;
			replySenderIsBot?: boolean;
			replySenderId?: number;
		} = {},
	) {
		const {
			userId = 42,
			chatType = "private",
			missingSender = false,
		} = options;
		const ctx: Context = {
			from: missingSender ? undefined : { id: userId },
			chat: { id: chatId, type: chatType },
			message: {
				text,
				message_id: this.nextMessageId++,
				...(options.replyToMessageId === undefined
					? {}
					: {
							reply_to_message: {
								message_id: options.replyToMessageId,
								text: replyPlainText(options.replyToMessageText),
								from: {
									id:
										options.replySenderId ??
										(options.replySenderIsBot === false ? 42 : this.botInfo.id),
									is_bot: options.replySenderIsBot !== false,
								},
								entities: replyCodeEntities(options.replyToMessageText),
							},
						}),
			},
		};
		await this.middleware?.(ctx, async () => this.handler?.(ctx));
	}
	async updateDocument(
		chatId: number,
		options: {
			caption?: string;
			fileId?: string;
			fileName?: string;
			fileSize?: number;
			userId?: number;
			replyToMessageId?: number;
			replyToMessageText?: string;
		} = {},
	) {
		const ctx: Context = {
			from: { id: options.userId ?? 42 },
			chat: { id: chatId, type: "private" },
			message: {
				message_id: this.nextMessageId++,
				document: {
					file_id: options.fileId ?? "document-id",
					file_name: options.fileName ?? "notes.txt",
					...(options.fileSize === undefined
						? {}
						: { file_size: options.fileSize }),
				},
				...(options.caption ? { caption: options.caption } : {}),
				...(options.replyToMessageId === undefined
					? {}
					: {
							reply_to_message: {
								message_id: options.replyToMessageId,
								text: replyPlainText(options.replyToMessageText),
								from: { id: this.botInfo.id, is_bot: true },
								entities: replyCodeEntities(options.replyToMessageText),
							},
						}),
			},
		};
		await this.middleware?.(ctx, async () => this.photoHandler?.(ctx));
	}
	async updatePhoto(
		chatId: number,
		caption?: string,
		userId = 42,
		replyToMessageId?: number,
		replyToMessageText?: string,
	) {
		const ctx: Context = {
			from: { id: userId },
			chat: { id: chatId, type: "private" },
			message: {
				message_id: this.nextMessageId++,
				photo: [
					{
						file_id: "largest-photo-id",
						file_size: 5,
						width: 1600,
						height: 1200,
					},
					{
						file_id: "smaller-photo-id",
						file_size: 2,
						width: 320,
						height: 240,
					},
				],
				...(caption ? { caption } : {}),
				...(replyToMessageId === undefined
					? {}
					: {
							reply_to_message: {
								message_id: replyToMessageId,
								text: replyToMessageText,
							},
						}),
			},
		};
		await this.middleware?.(ctx, async () => this.photoHandler?.(ctx));
	}
	async callback(
		chatId: number,
		data: string,
		messageId = this.lastMessageId ?? 1,
		userId = 42,
		chatType: "private" | "group" = "private",
	) {
		const ctx: Context = {
			from: { id: userId },
			chat: { id: chatId, type: chatType },
			callbackQuery: {
				id: "callback-id",
				data,
				message: { message_id: messageId },
			},
		};
		await this.middleware?.(ctx, async () => this.callbackHandler?.(ctx));
	}
}
const sessions = new Map<string, SessionSummary>([
	[
		"sid",
		{
			id: "sid" as SessionId,
			harnessId: "pi-rpc" as never,
			cwd: "/work",
			status: "running",
		},
	],
	[
		"other",
		{
			id: "other" as SessionId,
			harnessId: "pi-rpc" as never,
			cwd: "/other",
			status: "running",
		},
	],
]);
const initialSessions = [...sessions];
function sessionWith(
	id: string,
	updates: Partial<SessionSummary>,
): SessionSummary {
	const session = sessions.get(id);
	if (!session) throw new Error(`Missing session fixture: ${id}`);
	return { ...session, ...updates };
}
beforeEach(() => {
	sessions.clear();
	for (const [id, session] of initialSessions) sessions.set(id, session);
});
function result(request: TransportEvent): TransportResult {
	let value: Extract<TransportResult, { readonly ok: true }>["value"];
	switch (request.kind) {
		case "list":
			value = [...sessions.values()];
			break;
		case "inspect": {
			const inspected = sessions.get(request.sessionId);
			if (!inspected)
				return {
					requestId: request.requestId,
					ok: false,
					error: {
						code: "SESSION_NOT_FOUND",
						message: "Session was not found",
					},
				};
			value = inspected;
			break;
		}
		case "create":
			value = sessions.get("sid");
			break;
		case "resume": {
			const session = sessions.get(request.sessionId);
			if (!session) {
				value = undefined;
				break;
			}
			const resumed = { ...session, status: "running" as const };
			sessions.set(request.sessionId, resumed);
			value = resumed;
			break;
		}
		case "rename": {
			const session = sessions.get(request.sessionId);
			if (!session)
				return {
					requestId: request.requestId,
					ok: false,
					error: {
						code: "SESSION_NOT_FOUND",
						message: "Session was not found",
					},
				};
			value = {
				...session,
				...(request.name === undefined ? {} : { name: request.name }),
			};
			break;
		}
		case "submit":
			value = "input-1" as never;
			break;
		case "session_status": {
			const session = sessions.get(request.sessionId);
			if (!session)
				return {
					requestId: request.requestId,
					ok: false,
					error: {
						code: "SESSION_NOT_FOUND",
						message: "Session was not found",
					},
				};
			value = {
				session,
				live: {
					model: { provider: "openai", id: "gpt-test", name: "Test" },
					effort: "medium",
					usage: {
						totalTokens: 1234,
						costUsd: 0.125,
						contextTokens: 145_000,
						contextWindow: 272_000,
						contextPercent: 53.3,
					},
				},
			};
			break;
		}
		case "model_list":
			value = {
				models: [{ provider: "openai", id: "gpt-test", name: "Test" }],
				current: { provider: "openai", id: "gpt-test", name: "Test" },
			};
			break;
		case "model_set":
			value = {
				model: {
					provider: request.provider,
					id: request.modelId,
					name: request.modelId,
				},
				...(request.effort !== undefined
					? { effort: request.effort, effortConfirmed: true }
					: {}),
			};
			break;
		case "effort_list":
			value = { levels: ["low", "medium", "high"], current: "medium" };
			break;
		case "effort_set":
			value = undefined;
			break;
		case "stop": {
			const session = sessions.get(request.sessionId);
			if (session)
				sessions.set(request.sessionId, { ...session, status: "stopped" });
			value = undefined;
			break;
		}
		case "delete":
			sessions.delete(request.sessionId);
			value = undefined;
			break;
		default:
			value = undefined;
	}
	return { requestId: request.requestId, ok: true, value };
}
function harnessEvent(
	sessionId: string,
	kind: HarnessEvent["kind"],
	text?: string,
): HarnessEvent {
	return {
		sessionId: sessionId as SessionId,
		kind,
		...(text === undefined ? {} : { text }),
	};
}
async function startAdapter(
	bot: MockBot,
	dir: string,
	extras: {
		signal?: AbortSignal;
		onFatal?: () => void;
		initialCwd?: string;
		dispatch?: (request: TransportEvent) => Promise<TransportResult>;
		activityClock?: () => Date;
		activityTimeFormatter?: (date: Date) => string;
		capabilities?: readonly import("../src/core/errors.js").Capability[];
		capabilitiesFor?: (
			sessionId: SessionId,
		) => readonly import("../src/core/errors.js").Capability[];
		harnesses?: readonly HarnessRegistryEntry[];
		panelClock?: () => number;
		panelSleep?: (milliseconds: number) => Promise<void>;
		allowedUserIds?: readonly number[];
	} = {},
) {
	let listener: ((event: HarnessEvent) => unknown) | undefined;
	let subscribed = false;
	let panelNow = Date.now();
	const requests: TransportEvent[] = [];
	const adapter = new TelegramTransportAdapter({
		token: "secret-token",
		allowedUserIds: [42],
		stateDirectory: dir,
		initialCwd: extras.initialCwd ?? "/work",
		botFactory: () => bot as never,
		panelClock: () => panelNow,
		panelSleep: async (milliseconds) => {
			panelNow += milliseconds;
		},
		...extras,
	});
	const started = adapter.start(
		async (request) => {
			if (request.kind !== "command_list") requests.push(request);
			return (await extras.dispatch?.(request)) ?? result(request);
		},
		(subscribe) => {
			listener = subscribe;
			subscribed = true;
			return () => {
				listener = undefined;
				subscribed = false;
			};
		},
		async () => [...sessions.values()],
		async (sessionId) =>
			extras.capabilitiesFor?.(sessionId) ??
			extras.capabilities ?? ["harness.cancel", "harness.reload"],
		extras.harnesses ? () => extras.harnesses ?? [] : undefined,
	);
	await vi.waitFor(() => expect(bot.startOptions).toBeDefined());
	bot.ready();
	await started;
	return {
		adapter,
		requests,
		emit: (event: HarnessEvent) => listener?.(event),
		isSubscribed: () => subscribed,
	};
}

function callbackData(options: unknown, prefix: string): string {
	const markup = options as {
		reply_markup?: {
			inline_keyboard?: readonly (readonly { callback_data?: string }[])[];
		};
	};
	const found = markup.reply_markup?.inline_keyboard
		?.flat()
		.find((button) => button.callback_data?.startsWith(prefix))?.callback_data;
	if (!found) throw new Error(`Missing callback data with prefix ${prefix}`);
	return found;
}

describe("Telegram transport", () => {
	it("dispatches only fresh non-native extensions and preserves raw arguments", async () => {
		const bot = new MockBot();
		const discovered = [
			{ name: "cost", description: "Cost summary" },
			{ name: "reload", description: "shadow" },
			{ name: "help", description: "shadow" },
			{ name: "private", description: "/secret/path" },
		];
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "command_list")
					return { requestId: request.requestId, ok: true, value: discovered };
				if (request.kind === "command_run")
					return {
						requestId: request.requestId,
						ok: true,
						value: { disposition: "handled", output: "Стоимость: $0.01" },
					};
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await vi.waitFor(() =>
			expect(
				bot.commandRegistrations.some(
					(registration) =>
						(registration.other as { scope?: { type?: string } })?.scope
							?.type === "chat",
				),
			).toBe(true),
		);
		await bot.update(42, "/CoSt@bot   two  spaces ");
		const run = requests.find((request) => request.kind === "command_run");
		expect(run).toMatchObject({ name: "cost", remainder: "   two  spaces " });
		expect(bot.sent.at(-1)?.text).toContain("Стоимость: $0.01");
		await bot.update(42, "/reload");
		expect(requests.some((request) => request.kind === "reload")).toBe(true);
		await bot.update(42, "/private");
		await vi.waitFor(() =>
			expect(bot.sent.at(-1)?.text).toContain("обработал команду"),
		);
		expect(bot.sent.at(-1)?.text).not.toContain("/secret/path");
		await adapter.stop();
	});

	it("discards an older menu discovery when selection changes from A to B", async () => {
		const bot = new MockBot();
		let releaseA!: (value: TransportResult) => void;
		let heldA = false;
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (
					request.kind === "command_list" &&
					request.sessionId === "sid" &&
					!heldA
				) {
					heldA = true;
					return new Promise<TransportResult>(
						(resolve) => (releaseA = resolve),
					);
				}
				if (request.kind === "command_list")
					return {
						requestId: request.requestId,
						ok: true,
						value: [{ name: request.sessionId, description: "Current" }],
					};
				return result(request);
			},
		});
		await bot.update(100, "/use sid");
		await vi.waitFor(() => expect(releaseA).toBeDefined());
		await bot.update(100, "/use other");
		releaseA({
			requestId: "stale" as never,
			ok: true,
			value: [{ name: "oldcmd", description: "Old" }],
		});
		await vi.waitFor(() =>
			expect(bot.commandRegistrations.at(-1)?.commands.at(-1)?.command).toBe(
				"other",
			),
		);
		expect(
			bot.commandRegistrations.some(
				({ commands }) => commands.at(-1)?.command === "oldcmd",
			),
		).toBe(false);
		await adapter.stop();
	});

	it("serializes in-flight publication so the newest selected menu wins", async () => {
		const bot = new MockBot();
		let hold = false;
		let entered!: () => void;
		let release!: () => void;
		const publicationStarted = new Promise<void>(
			(resolve) => (entered = resolve),
		);
		const waitPublication = new Promise<void>((resolve) => (release = resolve));
		bot.setMyCommandsBehavior = async () => {
			if (!hold) return;
			hold = false;
			entered();
			await waitPublication;
		};
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "command_list"
					? {
							requestId: request.requestId,
							ok: true,
							value: [{ name: request.sessionId, description: "Current" }],
						}
					: result(request),
		});
		hold = true;
		await bot.update(100, "/use sid");
		await publicationStarted;
		await bot.update(100, "/use other");
		release();
		await vi.waitFor(() =>
			expect(bot.commandRegistrations.at(-1)?.commands.at(-1)?.command).toBe(
				"other",
			),
		);
		await adapter.stop();
	});

	it("bounds timed-out menu publication and republishes only the newest generation after settlement", async () => {
		const bot = new MockBot();
		let hold = false;
		let entered!: () => void;
		let release!: () => void;
		const started = new Promise<void>((resolve) => (entered = resolve));
		const held = new Promise<void>((resolve) => (release = resolve));
		bot.setMyCommandsBehavior = async () => {
			if (!hold) return;
			hold = false;
			entered();
			await held;
		};
		const discoveries: SessionId[] = [];
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "command_list") {
					discoveries.push(request.sessionId);
					return { requestId: request.requestId, ok: true, value: [] };
				}
				return result(request);
			},
		});
		await bot.update(100, "/use sid");
		await vi.waitFor(() =>
			expect(bot.commandRegistrations.length).toBeGreaterThan(1),
		);
		vi.useFakeTimers();
		const prior = bot.commandRegistrations.length;
		hold = true;
		await bot.update(100, "/use other");
		await started;
		await vi.advanceTimersByTimeAsync(5_001);
		await bot.update(100, "/use sid");
		expect(bot.commandRegistrations).toHaveLength(prior + 1);
		release();
		await vi.waitFor(() =>
			expect(bot.commandRegistrations.at(-1)?.other).toEqual({
				scope: { type: "chat", chat_id: 100 },
			}),
		);
		await vi.waitFor(() => expect(discoveries.at(-1)).toBe("sid"));
		await adapter.stop();
	});

	it("releases menu quarantine after a timed-out publication rejects", async () => {
		const bot = new MockBot();
		let entered!: () => void;
		let reject!: (error: Error) => void;
		const started = new Promise<void>((resolve) => (entered = resolve));
		const publication = new Promise<void>((_resolve, rejectPromise) => {
			reject = rejectPromise;
		});
		let hold = false;
		bot.setMyCommandsBehavior = async () => {
			if (!hold) return;
			hold = false;
			entered();
			return publication;
		};
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "command_list"
					? {
							requestId: request.requestId,
							ok: true,
							value: [{ name: request.sessionId, description: "Selected" }],
						}
					: result(request),
		});
		await bot.update(100, "/use sid");
		await vi.waitFor(() =>
			expect(bot.commandRegistrations.length).toBeGreaterThan(1),
		);
		vi.useFakeTimers();
		const prior = bot.commandRegistrations.length;
		hold = true;
		await bot.update(100, "/use other");
		await started;
		await vi.advanceTimersByTimeAsync(5_001);
		await bot.update(100, "/use sid");
		reject(new Error("late scoped publication rejection"));
		await vi.waitFor(() =>
			expect(bot.commandRegistrations.length).toBeGreaterThan(prior + 1),
		);
		await vi.waitFor(() =>
			expect(
				bot.commandRegistrations
					.at(-1)
					?.commands.some(({ command }) => command === "sid"),
			).toBe(true),
		);
		await adapter.stop();
	});

	it("bounds restored-chat startup refresh and suppresses publication after shutdown", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const directory = await temp();
		const store = await TelegramPanelStore.open(directory, "secret-token");
		await store.setSelected(100, "sid");
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		bot.setMyCommandsBehavior = async () => {
			const scope = (
				bot.commandRegistrations.at(-1)?.other as { scope?: { type?: string } }
			)?.scope;
			if (scope?.type === "chat") await held;
		};
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const adapter = new TelegramTransportAdapter({
			token: "secret-token",
			allowedUserIds: [42],
			stateDirectory: directory,
			initialCwd: "/work",
			botFactory: () => bot as never,
		});
		const starting = adapter.start(
			async (request) => result(request),
			() => () => {},
			async () => [...sessions.values()],
		);
		await vi.waitFor(() => expect(bot.commandRegistrations).toHaveLength(2));
		await vi.advanceTimersByTimeAsync(5_001);
		await vi.waitFor(() => expect(bot.startOptions).toBeDefined());
		bot.ready();
		await starting;
		const registrations = bot.commandRegistrations.length;
		await adapter.stop();
		release();
		await Promise.resolve();
		expect(bot.commandRegistrations).toHaveLength(registrations);
		log.mockRestore();
	});

	it("keeps a late live menu from overwriting native-only stop state", async () => {
		const bot = new MockBot();
		let releaseDiscovery!: (value: TransportResult) => void;
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "command_list")
					return new Promise<TransportResult>(
						(resolve) => (releaseDiscovery = resolve),
					);
				return result(request);
			},
		});
		await bot.update(100, "/use sid");
		await vi.waitFor(() => expect(releaseDiscovery).toBeDefined());
		await bot.update(100, "/stop sid");
		releaseDiscovery({
			requestId: "stale" as never,
			ok: true,
			value: [{ name: "stale", description: "Old" }],
		});
		await vi.waitFor(() => {
			const scoped = bot.commandRegistrations.filter(
				(entry) =>
					(entry.other as { scope?: { type?: string } })?.scope?.type ===
					"chat",
			);
			expect(
				scoped.at(-1)?.commands.some(({ command }) => command === "stale"),
			).toBe(false);
		});
		await adapter.stop();
	});

	it("revalidates help inventory after selection changes during discovery", async () => {
		const bot = new MockBot();
		let releaseHelp!: (value: TransportResult) => void;
		let holdHelp = false;
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (
					request.kind === "command_list" &&
					request.sessionId === "sid" &&
					holdHelp
				)
					return new Promise<TransportResult>(
						(resolve) => (releaseHelp = resolve),
					);
				if (request.kind === "command_list")
					return {
						requestId: request.requestId,
						ok: true,
						value: [{ name: request.sessionId, description: "Command" }],
					};
				return result(request);
			},
		});
		await bot.update(100, "/use sid");
		await vi.waitFor(() =>
			expect(bot.commandRegistrations.length).toBeGreaterThan(1),
		);
		holdHelp = true;
		const help = bot.update(100, "/help");
		await vi.waitFor(() => expect(releaseHelp).toBeDefined());
		await bot.update(100, "/use other");
		releaseHelp({
			requestId: "stale-help" as never,
			ok: true,
			value: [{ name: "sid", description: "Stale inventory" }],
		});
		await help;
		expect(bot.sent.map(({ text }) => text).join("\\n")).not.toContain(
			"/sid — Stale inventory",
		);
		expect(bot.sent.map(({ text }) => text).join("\\n")).toContain(
			"состояние сессии изменились",
		);
		await adapter.stop();
	});

	it("registers different extension inventories per selected private chat", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "command_list")
					return {
						requestId: request.requestId,
						ok: true,
						value: [
							{ name: request.sessionId, description: "Session command" },
						],
					};
				return result(request);
			},
		});
		await bot.update(100, "/use sid");
		await bot.update(101, "/use other");
		await vi.waitFor(() =>
			expect(
				bot.commandRegistrations.filter(
					(item) =>
						(item.other as { scope?: { type?: string } })?.scope?.type ===
						"chat",
				),
			).toHaveLength(2),
		);
		const scoped = bot.commandRegistrations.filter(
			(item) =>
				(item.other as { scope?: { type?: string } })?.scope?.type === "chat",
		);
		expect(scoped[0]?.commands.at(-1)?.command).toBe("sid");
		expect(scoped[1]?.commands.at(-1)?.command).toBe("other");
		expect(scoped[0]?.other).toEqual({ scope: { type: "chat", chat_id: 100 } });
		expect(scoped[1]?.other).toEqual({ scope: { type: "chat", chat_id: 101 } });
		await adapter.stop();
	});

	it("refreshes every selecting chat after reload and explicit resume without changing selection", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "command_list"
					? {
							requestId: request.requestId,
							ok: true,
							value: [{ name: "live", description: "Live" }],
						}
					: result(request),
		});
		await bot.update(100, "/use sid");
		await bot.update(101, "/use sid");
		await vi.waitFor(() =>
			expect(
				bot.commandRegistrations.filter(
					(entry) =>
						(entry.other as { scope?: { type?: string } })?.scope?.type ===
						"chat",
				).length,
			).toBeGreaterThanOrEqual(2),
		);
		const scopedFor = (chatId: number) =>
			bot.commandRegistrations.filter(
				(entry) =>
					(entry.other as { scope?: { type?: string; chat_id?: number } })
						?.scope?.chat_id === chatId,
			);
		const chat100BeforeReload = scopedFor(100).length;
		const chat101BeforeReload = scopedFor(101).length;
		await bot.update(100, "/reload");
		await vi.waitFor(() => {
			expect(scopedFor(100).length).toBeGreaterThan(chat100BeforeReload);
			expect(scopedFor(101).length).toBeGreaterThan(chat101BeforeReload);
		});
		const chat101BeforeResume = scopedFor(101).length;
		sessions.set("sid", sessionWith("sid", { status: "stopped" }));
		await bot.update(100, "/resume sid");
		await vi.waitFor(() =>
			expect(scopedFor(101).length).toBeGreaterThan(chat101BeforeResume),
		);
		await bot.update(100, "still selected");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({ kind: "submit", sessionId: "sid" });
		await adapter.stop();
	});

	it("refreshes every selecting chat after submit implicitly resumes a stopped session", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "command_list")
					return {
						requestId: request.requestId,
						ok: true,
						value: [{ name: "live", description: "Live" }],
					};
				if (request.kind === "submit")
					return {
						requestId: request.requestId,
						ok: true,
						value: "input-1" as never,
						resumed: true,
					};
				return result(request);
			},
		});
		await bot.update(100, "/use sid");
		await bot.update(101, "/use sid");
		await vi.waitFor(() =>
			expect(
				bot.commandRegistrations.filter(
					(entry) =>
						(entry.other as { scope?: { type?: string } })?.scope?.type ===
						"chat",
				).length,
			).toBeGreaterThanOrEqual(2),
		);
		const countMenus = (chatId: number) =>
			bot.commandRegistrations.filter(
				(entry) =>
					(entry.other as { scope?: { chat_id?: number } })?.scope?.chat_id ===
					chatId,
			).length;
		const first = countMenus(100);
		const second = countMenus(101);
		await bot.update(100, "new input");
		await vi.waitFor(() => {
			expect(countMenus(100)).toBeGreaterThan(first);
			expect(countMenus(101)).toBeGreaterThan(second);
		});
		await adapter.stop();
	});

	it.each([
		["definite rejection", "INPUT_REJECTED", undefined],
		["lost acknowledgement", "UNCERTAIN_INPUT_DELIVERY", "input-lost"],
	] as const)(
		"refreshes every selecting chat after resumed submit has %s",
		async (_label, code, inputId) => {
			const bot = new MockBot();
			const { adapter } = await startAdapter(bot, await temp(), {
				dispatch: async (request) => {
					if (request.kind === "command_list")
						return { requestId: request.requestId, ok: true, value: [] };
					if (request.kind === "submit")
						return {
							requestId: request.requestId,
							ok: false,
							error: {
								code,
								message: "submit failed",
								resumed: true,
								...(inputId ? { inputId: inputId as never } : {}),
							},
						};
					return result(request);
				},
			});
			await bot.update(100, "/use sid");
			await bot.update(101, "/use sid");
			const countMenus = (chatId: number) =>
				bot.commandRegistrations.filter(
					(entry) =>
						(entry.other as { scope?: { chat_id?: number } })?.scope
							?.chat_id === chatId,
				).length;
			await vi.waitFor(() => {
				expect(countMenus(100)).toBeGreaterThan(0);
				expect(countMenus(101)).toBeGreaterThan(0);
			});
			const first = countMenus(100);
			const second = countMenus(101);
			await bot.update(100, "new input");
			await vi.waitFor(() => {
				expect(countMenus(100)).toBeGreaterThan(first);
				expect(countMenus(101)).toBeGreaterThan(second);
			});
			await adapter.stop();
		},
	);

	it("shows fresh native-first paginated extension help and safe no-selection guidance", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "command_list"
					? {
							requestId: request.requestId,
							ok: true,
							value: Array.from({ length: 40 }, (_, index) => ({
								name: `extra${index}`,
								description: "A safe extension description ".repeat(10),
							})),
						}
					: result(request),
		});
		await bot.update(42, "/help");
		expect(bot.sent.at(-1)?.text).toContain("сначала выберите живую сессию");
		await bot.update(42, "/use sid");
		const offset = bot.sent.length;
		await bot.update(42, "/help");
		const pages = bot.sent.slice(offset).map(({ text }) => text);
		expect(pages.length).toBeGreaterThan(1);
		expect(pages.every((text) => text.length <= 4096)).toBe(true);
		expect(pages[0]).toContain("/reload");
		expect(pages[0]).toContain("/cancel");
		await adapter.stop();
	});

	it("suppresses later dynamic help pages when selection changes during the first send", async () => {
		const bot = new MockBot();
		let hold = false;
		let entered!: () => void;
		let release!: () => void;
		const started = new Promise<void>((resolve) => (entered = resolve));
		const held = new Promise<void>((resolve) => (release = resolve));
		bot.sendMessageBehavior = async () => {
			if (!hold) return;
			hold = false;
			entered();
			await held;
		};
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "command_list"
					? {
							requestId: request.requestId,
							ok: true,
							value: Array.from({ length: 40 }, (_, index) => ({
								name: `extra${index}`,
								description: "A safe extension description ".repeat(10),
							})),
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		const offset = bot.sent.length;
		hold = true;
		const help = bot.update(42, "/help");
		await started;
		await bot.update(42, "/use other");
		release();
		await help;
		expect(
			bot.sent.slice(offset).filter(({ text }) => text.includes("/extra")),
		).toHaveLength(1);
		await adapter.stop();
	});

	it("invalidates held help discovery when recovery begins", async () => {
		const bot = new MockBot();
		let hold = false;
		let release!: (value: TransportResult) => void;
		const held = new Promise<TransportResult>((resolve) => (release = resolve));
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "command_list" && hold) return held;
				if (request.kind === "command_list")
					return {
						requestId: request.requestId,
						ok: true,
						value: [{ name: "fresh", description: "Fresh" }],
					};
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await vi.waitFor(() =>
			expect(bot.commandRegistrations.length).toBeGreaterThan(1),
		);
		hold = true;
		const help = bot.update(42, "/help");
		await vi.waitFor(() => expect(release).toBeDefined());
		emit(harnessEvent("sid", "status", "harness_restarting"));
		release({
			requestId: "held" as never,
			ok: true,
			value: [{ name: "stale", description: "Stale" }],
		});
		await help;
		expect(bot.sent.at(-1)?.text).toContain("только команды harnessd");
		expect(bot.sent.some(({ text }) => text.includes("/stale"))).toBe(false);
		await adapter.stop();
	});

	it("hides and refuses cancel for a harness without the cancellation capability", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			capabilities: [],
		});
		await bot.update(42, "/use sid");
		await vi.waitFor(() =>
			expect(bot.commandRegistrations.length).toBeGreaterThan(1),
		);
		expect(
			bot.commandRegistrations
				.at(-1)
				?.commands.some(({ command }) => command === "cancel"),
		).toBe(false);
		await bot.update(42, "/help");
		expect(bot.sent.at(-1)?.text).not.toContain("/cancel");
		await bot.update(42, "/cancel");
		expect(bot.sent.at(-1)?.text).toContain("не поддерживается");
		expect(
			requests.some(
				({ kind }) => kind === "cancel" || kind === "cancel_current",
			),
		).toBe(false);
		await adapter.stop();
	});

	it("does not dispatch a command removed from fresh discovery", async () => {
		const bot = new MockBot();
		let inventory: readonly { name: string; description: string }[] = [
			{ name: "cost", description: "Cost" },
		];
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "command_list")
					return { requestId: request.requestId, ok: true, value: inventory };
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await vi.waitFor(() =>
			expect(bot.commandRegistrations.length).toBeGreaterThan(1),
		);
		inventory = [];
		await bot.update(42, "/cost");
		expect(requests.some((request) => request.kind === "command_run")).toBe(
			false,
		);
		expect(bot.sent.at(-1)?.text).toContain("больше не обнаружена");
		await adapter.stop();
	});

	it("does not dispatch an extension command when selection changes during discovery", async () => {
		const bot = new MockBot();
		let discoveryCount = 0;
		let releaseDiscovery!: (value: TransportResult) => void;
		const held = new Promise<TransportResult>((resolve) => {
			releaseDiscovery = resolve;
		});
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "command_list") {
					discoveryCount += 1;
					if (discoveryCount === 2) return held;
					return {
						requestId: request.requestId,
						ok: true,
						value: [{ name: "cost", description: "Cost" }],
					};
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await vi.waitFor(() => expect(discoveryCount).toBeGreaterThanOrEqual(1));
		const command = bot.update(42, "/cost");
		await vi.waitFor(() => expect(discoveryCount).toBe(2));
		await bot.update(42, "/use other");
		releaseDiscovery({
			requestId: "held" as never,
			ok: true,
			value: [{ name: "cost", description: "Cost" }],
		});
		await command;
		expect(requests.some((request) => request.kind === "command_run")).toBe(
			false,
		);
		expect(bot.sent.at(-1)?.text).toContain("Выбор сессии изменился");
		await adapter.stop();
	});

	it("carries selection currency to the final write guard", async () => {
		const bot = new MockBot();
		let releaseWrite!: () => void;
		let writeStarted!: () => void;
		let finalGuard: boolean | undefined;
		const started = new Promise<void>((resolve) => {
			writeStarted = resolve;
		});
		const heldWrite = new Promise<void>((resolve) => {
			releaseWrite = resolve;
		});
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "command_list")
					return {
						requestId: request.requestId,
						ok: true,
						value: [{ name: "cost", description: "Cost" }],
					};
				if (request.kind === "command_run") {
					writeStarted();
					await heldWrite;
					const accepted = request.beforeDispatch?.() ?? false;
					finalGuard = accepted;
					return accepted
						? {
								requestId: request.requestId,
								ok: true,
								value: { disposition: "accepted" },
							}
						: {
								requestId: request.requestId,
								ok: false,
								error: {
									code: "COMMAND_SELECTION_CHANGED",
									message: "selection changed",
								},
							};
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		const command = bot.update(42, "/cost");
		await started;
		await bot.update(42, "/use other");
		releaseWrite();
		await command;
		expect(finalGuard).toBe(false);
		await adapter.stop();
	});

	it("spaces actual panel edit API calls by at least 500 ms", async () => {
		const bot = new MockBot();
		let now = 0;
		const editTimes: number[] = [];
		const originalEdit = bot.api.editMessageText.getMockImplementation();
		if (!originalEdit) throw new Error("Missing edit API mock");
		bot.api.editMessageText.mockImplementation(async (...args) => {
			editTimes.push(now);
			return originalEdit(...args);
		});
		const { adapter } = await startAdapter(bot, await temp(), {
			panelClock: () => now,
			panelSleep: async (milliseconds) => {
				now += milliseconds;
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		sessions.set("sid", sessionWith("sid", { name: "First change" }));
		await refreshPanel(adapter);
		sessions.set("sid", sessionWith("sid", { name: "Second change" }));
		await refreshPanel(adapter);
		expect(editTimes.length).toBeGreaterThanOrEqual(2);
		for (let index = 1; index < editTimes.length; index++)
			expect(editTimes[index] - editTimes[index - 1]).toBeGreaterThanOrEqual(
				500,
			);
		await adapter.stop();
	});

	it("refreshes live panel only for its preview on start and settlement", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "session:next", panelMessageId);
		const edits = bot.edited.length;
		emit(harnessEvent("sid", "status", "agent_start"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(bot.edited).toHaveLength(edits);
		emit(harnessEvent("other", "status", "agent_start"));
		await vi.waitFor(() => expect(bot.edited.length).toBeGreaterThan(edits));
		expect(bot.edited.at(-1)?.text).toContain("Просмотр: #other");
		expect(bot.edited.at(-1)?.text).toContain(
			"Статус: работает, выполняет ход",
		);
		const afterStart = bot.edited.length;
		emit(harnessEvent("sid", "status", "agent_settled"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(bot.edited).toHaveLength(afterStart);
		emit(harnessEvent("other", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(bot.edited.length).toBeGreaterThan(afterStart),
		);
		expect(bot.edited.at(-1)?.text).toContain(
			"Статус: работает, ожидает ввода",
		);
		await adapter.stop();
	});

	it("delivers completed messages in order while tools wait, without a settlement duplicate", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.sent = [];
		emit(harnessEvent("sid", "status", "agent_start"));
		for (const fragment of ["first answer", "second answer", "final answer"]) {
			emit(
				harnessEvent(
					"sid",
					"output",
					fragment === "first answer"
						? `${fragment}\n\nxx\nhidden.\nStop.\nNo.\nEnd.`
						: fragment,
				),
			);
			emit(harnessEvent("sid", "status", "message_end"));
			emit({
				sessionId: "sid" as SessionId,
				kind: "activity",
				activityEvent: {
					type: "tool_start",
					toolCallId: fragment,
					summary: "bg_wait · ждёт агентов",
				},
			});
		}
		await vi.waitFor(() => expect(bot.sent).toHaveLength(3));
		expect(bot.sent.map(({ text }) => telegramBody(text))).toEqual([
			"first answer",
			"second answer",
			"final answer",
		]);
		const buffer = (
			adapter as unknown as {
				turnBuffers: Map<string, { chunks: string[]; characters: number }>;
			}
		).turnBuffers.get("sid");
		expect(buffer?.chunks).toEqual([]);
		expect(buffer?.characters).toBe(0);
		emit(harnessEvent("sid", "status", "message_end"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await (
			adapter as unknown as {
				waitForEventQueue(chatId: number): Promise<boolean>;
			}
		).waitForEventQueue(42);
		expect(bot.sent).toHaveLength(3);
		await adapter.stop();
	});

	it("bounds backpressured completed-message delivery with queue omission notices", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.sent = [];
		emit(harnessEvent("sid", "status", "agent_start"));
		for (let index = 0; index < 4; index++) {
			emit(harnessEvent("sid", "output", `${index}:${"x".repeat(20_000)}`));
			emit(harnessEvent("sid", "status", "message_end"));
		}
		await (
			adapter as unknown as {
				waitForEventQueue(chatId: number): Promise<boolean>;
			}
		).waitForEventQueue(42);
		expect(
			bot.sent.some(({ text }) =>
				text.includes("omitted because the queue is full"),
			),
		).toBe(true);
		expect(
			bot.sent.every(({ text }) => telegramVisibleText(text).length <= 4096),
		).toBe(true);
		expect(
			(
				adapter as unknown as {
					turnBuffers: Map<string, { chunks: string[]; characters: number }>;
				}
			).turnBuffers.get("sid")?.characters,
		).toBe(0);
		const count = bot.sent.length;
		emit(harnessEvent("sid", "status", "agent_settled"));
		await (
			adapter as unknown as {
				waitForEventQueue(chatId: number): Promise<boolean>;
			}
		).waitForEventQueue(42);
		expect(bot.sent).toHaveLength(count);
		await adapter.stop();
	});

	it.each(["settlement", "stop", "recovery"])(
		"flushes only the partial tail after completed output on %s",
		async (ending) => {
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp());
			await bot.update(42, "/use sid");
			bot.sent = [];
			emit(harnessEvent("sid", "status", "agent_start"));
			emit(harnessEvent("sid", "output", "completed message"));
			emit(harnessEvent("sid", "status", "message_end"));
			await vi.waitFor(() =>
				expect(
					bot.sent.some(({ text }) => text.includes("completed message")),
				).toBe(true),
			);
			emit(harnessEvent("sid", "output", "remaining partial tail"));
			if (ending === "stop") await bot.update(42, "/stop");
			else
				emit(
					harnessEvent(
						"sid",
						"status",
						ending === "recovery" ? "harness_restarting" : "agent_settled",
					),
				);
			await vi.waitFor(() =>
				expect(
					bot.sent.some(({ text }) => text.includes("remaining partial tail")),
				).toBe(true),
			);
			const completed = bot.sent.filter(({ text }) =>
				text.includes("completed message"),
			);
			const partial = bot.sent.filter(({ text }) =>
				text.includes("remaining partial tail"),
			);
			expect(completed).toHaveLength(1);
			expect(completed[0]?.text).not.toContain("interrupted");
			expect(partial).toHaveLength(1);
			expect(partial[0]?.text.includes("interrupted")).toBe(
				ending !== "settlement",
			);
			// A second recovery/settlement boundary must not retain/replay the tail.
			emit(harnessEvent("sid", "status", "agent_settled"));
			await (
				adapter as unknown as {
					waitForEventQueue(chatId: number): Promise<boolean>;
				}
			).waitForEventQueue(42);
			expect(
				bot.sent.filter(({ text }) => text.includes("remaining partial tail")),
			).toHaveLength(1);
			await adapter.stop();
		},
	);

	it("retains already queued completed messages on cancel but suppresses the incomplete tail", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "run to cancel");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "pending" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const send = bot.api.sendMessage.getMockImplementation();
		if (!send) throw new Error("missing send mock");
		bot.api.sendMessage.mockImplementation(async (...args) => {
			if (args[1].includes("first completed before cancel")) await gate;
			return send(...args);
		});
		emit(harnessEvent("sid", "output", "first completed before cancel"));
		emit(harnessEvent("sid", "status", "message_end"));
		await vi.waitFor(() =>
			expect(
				bot.api.sendMessage.mock.calls.some(([, text]) =>
					text.includes("first completed before cancel"),
				),
			).toBe(true),
		);
		emit(harnessEvent("sid", "output", "second completed before cancel"));
		emit(harnessEvent("sid", "status", "message_end"));
		emit(harnessEvent("sid", "output", "incomplete canceled tail"));
		await bot.update(42, "/cancel");
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: {
				inputId: "input-1" as InputId,
				state: "failed",
				failure: { reason: "canceled" },
			},
		});
		release();
		await (
			adapter as unknown as {
				waitForEventQueue(chatId: number): Promise<boolean>;
			}
		).waitForEventQueue(42);
		expect(
			bot.sent
				.filter(({ text }) => text.includes("completed before cancel"))
				.map(({ text }) => telegramBody(text)),
		).toEqual([
			"first completed before cancel",
			"second completed before cancel",
		]);
		expect(
			bot.sent.some(({ text }) => text.includes("incomplete canceled tail")),
		).toBe(false);
		await adapter.stop();
	});

	it("does not attribute early answers to queued or handled steer submitters", async () => {
		let submitted = 0;
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit"
					? { ...result(request), value: `input-${++submitted}` as never }
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid");
		await bot.update(42, "origin input");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "pending" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		await bot.update(43, "handled extension or queued steer");
		for (const state of ["pending", "accepted"] as const)
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: { inputId: "input-2" as InputId, state },
			});
		await bot.update(42, "/use other");
		for (const message of [
			"answer while steer queued",
			"answer after steer handled",
		]) {
			emit(harnessEvent("sid", "output", message));
			emit(harnessEvent("sid", "status", "message_end"));
			await vi.waitFor(() =>
				expect(bot.sent.some(({ text }) => text.includes(message))).toBe(true),
			);
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: { inputId: "input-2" as InputId, state: "completed" },
			});
		}
		const answers = bot.sent.filter(
			({ text }) =>
				text.includes("answer while steer") ||
				text.includes("answer after steer"),
		);
		expect(answers).toHaveLength(2);
		expect(
			answers.every(
				({ chatId, text }) =>
					chatId === 42 && text.startsWith("Фоновая сессия"),
			),
		).toBe(true);
		expect(
			(
				adapter as unknown as {
					inputAttributions: Map<string, { terminal: boolean }>;
				}
			).inputAttributions.get("input-1")?.terminal,
		).toBe(false);
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "completed" },
		});
		await adapter.stop();
	});

	it.each(["accepted", "uncertain"] as const)(
		"defers a pending origin until its actual %s submit response and preserves a later selection change",
		async (outcome) => {
			let release!: (value: TransportResult) => void;
			let request: TransportEvent | undefined;
			const gate = new Promise<TransportResult>((resolve) => {
				release = resolve;
			});
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp(), {
				dispatch: async (next) => {
					if (next.kind === "submit") {
						request = next;
						return gate;
					}
					return result(next);
				},
			});
			await bot.update(42, "/use sid");
			await bot.update(43, "/use sid");
			const submitting = bot.update(42, "origin pending reply");
			await vi.waitFor(() => expect(request).toBeDefined());
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: { inputId: "input-1" as InputId, state: "pending" },
			});
			emit(harnessEvent("sid", "status", "agent_start"));
			await bot.update(42, "/use other");
			emit(
				harnessEvent("sid", "output", "early answer before submit response"),
			);
			emit(harnessEvent("sid", "status", "message_end"));
			await (
				adapter as unknown as {
					waitForEventQueue(chatId: number): Promise<boolean>;
				}
			).waitForEventQueue(43);
			expect(
				bot.sent.some(({ text }) =>
					text.includes("early answer before submit response"),
				),
			).toBe(false);
			if (!request) throw new Error("missing request");
			release(
				outcome === "accepted"
					? result(request)
					: {
							requestId: request.requestId,
							ok: false,
							error: {
								code: "UNCERTAIN_INPUT_DELIVERY",
								message: "ack lost",
								inputId: "input-1" as InputId,
							},
						},
			);
			await submitting;
			expect(
				(
					adapter as unknown as {
						turnBuffers: Map<string, { statusRecipients: Set<number> }>;
					}
				).turnBuffers
					.get("sid")
					?.statusRecipients.has(42),
			).toBe(true);
			expect(
				(
					adapter as unknown as {
						turnBuffers: Map<string, { statusRecipients: Set<number> }>;
					}
				).turnBuffers
					.get("sid")
					?.statusRecipients.has(43),
			).toBe(false);
			await vi.waitFor(() =>
				expect(
					bot.sent.filter(({ text }) =>
						text.includes("early answer before submit response"),
					),
				).toHaveLength(1),
			);
			emit(harnessEvent("sid", "status", "agent_settled"));
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: { inputId: "input-1" as InputId, state: "completed" },
			});
			await (
				adapter as unknown as {
					waitForEventQueue(chatId: number): Promise<boolean>;
				}
			).waitForEventQueue(42);
			const answers = bot.sent.filter(({ text }) =>
				text.includes("early answer before submit response"),
			);
			expect(answers).toHaveLength(1);
			expect(answers[0]).toMatchObject({ chatId: 42 });
			expect(answers[0]?.text).toContain("Фоновая сессия");
			await adapter.stop();
		},
	);

	it.each(
		[
			"normal origin",
			"uncertain origin",
			"canceled origin",
			"uncertain active steer",
			"queued next-run origin",
		].flatMap((source) =>
			[false, true].map((localOrigin) => ({ source, localOrigin })),
		),
	)(
		"does not let a foreign $source block completed output (local origin: $localOrigin)",
		async ({ source, localOrigin }) => {
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp(), {
				dispatch: async (request) =>
					request.kind === "submit"
						? { ...result(request), value: "local-input" as never }
						: result(request),
			});
			await bot.update(42, "/use sid");
			if (localOrigin) await bot.update(43, "/use sid");
			const foreignInput = (
				state: "pending" | "accepted" | "uncertain" | "completed" | "failed",
			) =>
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: {
						inputId: "foreign-input" as InputId,
						state,
						...(state === "failed"
							? { failure: { reason: "canceled" as const } }
							: {}),
					},
				});
			if (source === "queued next-run origin") {
				emit(harnessEvent("sid", "status", "agent_start"));
				foreignInput("pending");
				emit(harnessEvent("sid", "status", "agent_settled"));
			} else if (source !== "uncertain active steer") {
				foreignInput("pending");
				if (source === "uncertain origin") foreignInput("uncertain");
			}
			if (localOrigin)
				await bot.update(42, "local origin alongside foreign work");
			emit(harnessEvent("sid", "status", "agent_start"));
			if (source === "uncertain active steer") {
				foreignInput("pending");
				foreignInput("uncertain");
			}
			if (localOrigin) await bot.update(42, "/use other");
			emit(harnessEvent("sid", "output", "completed foreign-run answer"));
			emit(harnessEvent("sid", "status", "message_end"));
			await vi.waitFor(() =>
				expect(
					bot.sent.filter(({ text }) =>
						text.includes("completed foreign-run answer"),
					),
				).toHaveLength(1),
			);
			const answer = bot.sent.find(({ text }) =>
				text.includes("completed foreign-run answer"),
			);
			expect(answer?.chatId).toBe(42);
			expect(answer?.text.includes("Фоновая сессия")).toBe(localOrigin);
			const internals = adapter as unknown as {
				turnBuffers: Map<
					string,
					{ chunks: string[]; currentMessage: string; characters: number }
				>;
				inputAttributions: Map<string, { terminal: boolean }>;
				waitForEventQueue(chatId: number): Promise<boolean>;
			};
			expect(internals.turnBuffers.get("sid")).toMatchObject({
				chunks: [],
				currentMessage: "",
				characters: 0,
			});
			if (source === "canceled origin") foreignInput("failed");
			emit(harnessEvent("sid", "status", "agent_settled"));
			if (source !== "canceled origin") foreignInput("completed");
			if (localOrigin)
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: { inputId: "local-input" as InputId, state: "completed" },
				});
			emit(harnessEvent("sid", "status", "harness_restarting"));
			emit(harnessEvent("sid", "status", "agent_settled"));
			await Promise.all([
				internals.waitForEventQueue(42),
				internals.waitForEventQueue(43),
			]);
			expect(
				bot.sent.filter(({ text }) =>
					text.includes("completed foreign-run answer"),
				),
			).toHaveLength(1);
			expect(internals.turnBuffers.has("sid")).toBe(false);
			expect(internals.inputAttributions.size).toBeLessThanOrEqual(2);
			expect(
				[...internals.inputAttributions.values()].every(
					({ terminal }) => terminal,
				),
			).toBe(true);
			await adapter.stop();
		},
	);

	it.each(["stop", "recovery"])(
		"flushes a foreign run's partial tail on %s without retaining or replaying completed output",
		async (ending) => {
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp());
			await bot.update(42, "/use sid");
			const foreignInput = (state: "pending" | "completed") =>
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: { inputId: "foreign-input" as InputId, state },
				});
			foreignInput("pending");
			emit(harnessEvent("sid", "status", "agent_start"));
			emit(
				harnessEvent("sid", "output", "foreign completed before interruption"),
			);
			emit(harnessEvent("sid", "status", "message_end"));
			emit(harnessEvent("sid", "output", "foreign partial at interruption"));
			// Complete the input without settling the run, so interruption owns the tail.
			foreignInput("completed");
			if (ending === "stop") await bot.update(42, "/stop");
			else emit(harnessEvent("sid", "status", "harness_restarting"));
			const internals = adapter as unknown as {
				turnBuffers: Map<string, unknown>;
				waitForEventQueue(chatId: number): Promise<boolean>;
			};
			await internals.waitForEventQueue(42);
			expect(
				bot.sent.filter(({ text }) =>
					text.includes("foreign completed before interruption"),
				),
			).toHaveLength(1);
			const partial = bot.sent.filter(({ text }) =>
				text.includes("foreign partial at interruption"),
			);
			expect(partial).toHaveLength(1);
			expect(partial[0]?.text).toContain(
				"Response interrupted before completion",
			);
			expect(internals.turnBuffers.has("sid")).toBe(false);
			emit(harnessEvent("sid", "status", "agent_settled"));
			await internals.waitForEventQueue(42);
			expect(
				bot.sent.filter(({ text }) =>
					text.includes("foreign completed before interruption"),
				),
			).toHaveLength(1);
			expect(
				bot.sent.filter(({ text }) =>
					text.includes("foreign partial at interruption"),
				),
			).toHaveLength(1);
			await adapter.stop();
		},
	);

	it.each(
		["origin", "active steer"].flatMap((placement) =>
			[
				"accepted",
				"uncertain",
				"rejected with InputId",
				"rejected without InputId",
				"thrown",
			].flatMap((outcome) =>
				[false, true].map((settlesFirst) => ({
					placement,
					outcome,
					settlesFirst,
				})),
			),
		),
	)(
		"correlates concurrent foreign/local pending inputs: $placement, $outcome, settlement first: $settlesFirst",
		async ({ placement, outcome, settlesFirst }) => {
			let release!: (value: TransportResult) => void;
			let reject!: (error: Error) => void;
			let submitRequest: TransportEvent | undefined;
			const gate = new Promise<TransportResult>((resolve, rejectGate) => {
				release = resolve;
				reject = rejectGate;
			});
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp(), {
				dispatch: async (request) => {
					if (request.kind === "submit") {
						submitRequest = request;
						return gate;
					}
					return result(request);
				},
			});
			await bot.update(42, "/use sid");
			await bot.update(43, "/use sid");
			if (placement === "active steer")
				emit(harnessEvent("sid", "status", "agent_start"));
			const submitting = bot
				.update(42, "local prompt racing foreign input")
				.catch(() => undefined);
			await vi.waitFor(() => expect(submitRequest).toBeDefined());
			const input = (
				inputId: string,
				state: "pending" | "accepted" | "uncertain" | "completed" | "failed",
			) =>
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: { inputId: inputId as InputId, state },
				});
			// These events overlap a real local dispatch, but only its result identifies
			// which InputId (if any) is owned by that Telegram chat.
			input("foreign-overlap", "pending");
			if (placement === "active steer") input("foreign-overlap", "uncertain");
			input("actual-local", "pending");
			input("actual-local", "accepted");
			if (placement === "origin")
				emit(harnessEvent("sid", "status", "agent_start"));
			await bot.update(42, "/use other");
			emit(harnessEvent("sid", "output", "answer from concurrent inputs"));
			emit(harnessEvent("sid", "status", "message_end"));
			if (settlesFirst) emit(harnessEvent("sid", "status", "agent_settled"));
			const internals = adapter as unknown as {
				turnBuffers: Map<string, { characters: number }>;
				inFlightSubmissions: Map<string, unknown>;
				waitForEventQueue(chatId: number): Promise<boolean>;
			};
			await Promise.all([
				internals.waitForEventQueue(42),
				internals.waitForEventQueue(43),
			]);
			expect(
				bot.sent.some(({ text }) =>
					text.includes("answer from concurrent inputs"),
				),
			).toBe(false);
			expect(internals.turnBuffers.get("sid")?.characters).toBeLessThan(32_768);
			if (!submitRequest) throw new Error("missing local submit request");
			if (outcome === "thrown") reject(new Error("mock submit failure"));
			else if (outcome === "accepted")
				release({
					requestId: submitRequest.requestId,
					ok: true,
					value: "actual-local" as InputId,
				});
			else
				release({
					requestId: submitRequest.requestId,
					ok: false,
					error: {
						code:
							outcome === "uncertain"
								? "UNCERTAIN_INPUT_DELIVERY"
								: "INPUT_NOT_DELIVERED",
						message: "mock submit outcome",
						...(outcome === "rejected without InputId"
							? {}
							: { inputId: "actual-local" as InputId }),
					},
				});
			await submitting;
			await vi.waitFor(() =>
				expect(
					bot.sent.filter(({ text }) =>
						text.includes("answer from concurrent inputs"),
					),
				).toHaveLength(1),
			);
			const hasEligibleLocalRecipient =
				outcome === "uncertain" ||
				(outcome === "accepted" && placement === "origin");
			const answer = bot.sent.find(({ text }) =>
				text.includes("answer from concurrent inputs"),
			);
			expect(answer?.chatId).toBe(hasEligibleLocalRecipient ? 42 : 43);
			expect(answer?.text.includes("Фоновая сессия")).toBe(
				hasEligibleLocalRecipient,
			);
			if (!settlesFirst) emit(harnessEvent("sid", "status", "agent_settled"));
			input("foreign-overlap", "completed");
			input(
				"actual-local",
				outcome === "accepted" || outcome === "uncertain"
					? "completed"
					: "failed",
			);
			emit(harnessEvent("sid", "status", "harness_restarting"));
			await Promise.all([
				internals.waitForEventQueue(42),
				internals.waitForEventQueue(43),
			]);
			expect(
				bot.sent.filter(({ text }) =>
					text.includes("answer from concurrent inputs"),
				),
			).toHaveLength(1);
			expect(internals.turnBuffers.has("sid")).toBe(false);
			expect(internals.inFlightSubmissions.size).toBe(0);
			await adapter.stop();
		},
	);

	it.each(
		[
			"settlement",
			"fatal uncertainty",
			"recovery uncertainty",
			"stop",
			"canceled",
		].flatMap((ending) =>
			["accepted", "uncertain", "rejected", "thrown"].flatMap((outcome) =>
				[false, true]
					.filter(
						(knownPeer) =>
							outcome !== "thrown" || knownPeer || ending === "canceled",
					)
					.map((knownPeer) => ({ ending, outcome, knownPeer })),
			),
		),
	)(
		"guards partial-only output before local correlation: $ending, $outcome, known peer: $knownPeer",
		async ({ ending, outcome, knownPeer }) => {
			let release!: (value: TransportResult) => void;
			let reject!: (error: Error) => void;
			let submitRequest: TransportEvent | undefined;
			const gate = new Promise<TransportResult>((resolve, rejectGate) => {
				release = resolve;
				reject = rejectGate;
			});
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp(), {
				allowedUserIds: [42, 43, 44],
				dispatch: async (request) => {
					if (request.kind !== "submit") return result(request);
					if (request.principalId === "42") {
						submitRequest = request;
						return gate;
					}
					return {
						requestId: request.requestId,
						ok: true,
						value: "known-peer" as InputId,
					};
				},
			});
			for (const chatId of [42, 43, 44]) await bot.update(chatId, "/use sid");
			if (knownPeer) {
				await bot.update(43, "known peer input", { userId: 43 });
				await bot.update(43, "/use other");
			}
			const submitting = bot
				.update(42, "actual held local submission")
				.catch(() => undefined);
			await vi.waitFor(() => expect(submitRequest).toBeDefined());
			const input = (
				inputId: string,
				state: "pending" | "uncertain" | "completed" | "failed",
			) =>
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: {
						inputId: inputId as InputId,
						state,
						...(state === "failed"
							? { failure: { reason: "canceled" as const } }
							: {}),
					},
				});
			input("held-partial", "pending");
			emit(harnessEvent("sid", "status", "agent_start"));
			await bot.update(42, "/use other");
			// No completed chunk precedes this tail. Fatal cases also leave it in the
			// parser's unterminated physical line, matching Pi protocolFailure ordering.
			emit(
				harnessEvent(
					"sid",
					"output",
					`private partial-only tail${ending === "settlement" ? "\n" : ""}`,
				),
			);
			if (ending === "fatal uncertainty") {
				emit({
					sessionId: "sid" as SessionId,
					kind: "error",
					text: "protocol channel failed",
					fatal: true,
					stop: { reason: "stream_corrupted" },
				});
				input("held-partial", "uncertain");
			} else if (ending === "recovery uncertainty") {
				emit(harnessEvent("sid", "status", "harness_restarting"));
				input("held-partial", "uncertain");
			} else if (ending === "stop") {
				await bot.update(44, "/stop sid");
				input("held-partial", "completed");
			} else {
				input("held-partial", ending === "canceled" ? "failed" : "completed");
				emit(harnessEvent("sid", "status", "agent_settled"));
			}
			if (knownPeer) input("known-peer", "completed");
			const internals = adapter as unknown as {
				turnBuffers: Map<
					string,
					{ chunks: string[]; currentMessage: string; characters: number }
				>;
				inFlightSubmissions: Map<string, unknown>;
				waitForEventQueue(chatId: number): Promise<boolean>;
			};
			await Promise.all(
				[42, 43, 44].map((chatId) => internals.waitForEventQueue(chatId)),
			);
			expect(
				bot.sent.some(({ text }) => text.includes("private partial-only tail")),
			).toBe(false);
			const buffer = internals.turnBuffers.get("sid");
			expect(buffer).toBeDefined();
			expect(buffer?.chunks).toEqual([]);
			expect(buffer?.characters).toBeLessThanOrEqual(32_768);
			if (!submitRequest) throw new Error("missing local submit request");
			if (outcome === "thrown") reject(new Error("mock submit failure"));
			else if (outcome === "accepted")
				release({
					requestId: submitRequest.requestId,
					ok: true,
					value: "held-partial" as InputId,
				});
			else
				release({
					requestId: submitRequest.requestId,
					ok: false,
					error: {
						code:
							outcome === "uncertain"
								? "UNCERTAIN_INPUT_DELIVERY"
								: "INPUT_NOT_DELIVERED",
						message: "mock submit outcome",
						inputId: "held-partial" as InputId,
					},
				});
			await submitting;
			emit(harnessEvent("sid", "status", "harness_recovered"));
			emit(harnessEvent("sid", "status", "agent_settled"));
			await Promise.all(
				[42, 43, 44].map((chatId) => internals.waitForEventQueue(chatId)),
			);
			const tails = bot.sent.filter(({ text }) =>
				text.includes("private partial-only tail"),
			);
			const expectedChats =
				ending === "canceled"
					? []
					: [...(outcome === "thrown" ? [] : [42]), ...(knownPeer ? [43] : [])];
			expect(tails.map(({ chatId }) => chatId).sort()).toEqual(expectedChats);
			for (const tail of tails) {
				expect(tail.text).toContain("Фоновая сессия");
				expect(
					tail.text.includes("Response interrupted before completion"),
				).toBe(ending !== "settlement");
			}
			expect(internals.turnBuffers.has("sid")).toBe(false);
			expect(internals.inFlightSubmissions.size).toBe(0);
			expect(buffer).toMatchObject({
				chunks: [],
				currentMessage: "",
				characters: 0,
			});
			await adapter.stop();
		},
	);

	it.each(["accepted", "uncertain", "rejected", "thrown"])(
		"retains a terminal steer's partial-only recipient eligibility until its %s result",
		async (outcome) => {
			let release!: (value: TransportResult) => void;
			let reject!: (error: Error) => void;
			let submitRequest: TransportEvent | undefined;
			const gate = new Promise<TransportResult>((resolve, rejectGate) => {
				release = resolve;
				reject = rejectGate;
			});
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp(), {
				allowedUserIds: [42, 43, 44],
				dispatch: async (request) => {
					if (request.kind !== "submit") return result(request);
					if (request.principalId === "43") {
						submitRequest = request;
						return gate;
					}
					return {
						requestId: request.requestId,
						ok: true,
						value: "known-origin" as InputId,
					};
				},
			});
			for (const chatId of [42, 43, 44]) await bot.update(chatId, "/use sid");
			await bot.update(42, "known origin prompt");
			emit(harnessEvent("sid", "status", "agent_start"));
			const submitting = bot
				.update(43, "pending steer", { userId: 43 })
				.catch(() => undefined);
			await vi.waitFor(() => expect(submitRequest).toBeDefined());
			const input = (
				inputId: string,
				state: "pending" | "accepted" | "completed",
			) =>
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: { inputId: inputId as InputId, state },
				});
			input("held-steer", "pending");
			input("held-steer", "accepted");
			await bot.update(42, "/use other");
			await bot.update(43, "/use other");
			emit(harnessEvent("sid", "output", "partial-only terminal steer tail\n"));
			emit(harnessEvent("sid", "status", "agent_settled"));
			input("held-steer", "completed");
			input("known-origin", "completed");
			const internals = adapter as unknown as {
				turnBuffers: Map<string, unknown>;
				waitForEventQueue(chatId: number): Promise<boolean>;
			};
			await Promise.all(
				[42, 43, 44].map((chatId) => internals.waitForEventQueue(chatId)),
			);
			expect(
				bot.sent.some(({ text }) =>
					text.includes("partial-only terminal steer tail"),
				),
			).toBe(false);
			if (!submitRequest) throw new Error("missing steer submit request");
			if (outcome === "thrown") reject(new Error("mock submit failure"));
			else if (outcome === "accepted")
				release({
					requestId: submitRequest.requestId,
					ok: true,
					value: "held-steer" as InputId,
				});
			else
				release({
					requestId: submitRequest.requestId,
					ok: false,
					error: {
						code:
							outcome === "uncertain"
								? "UNCERTAIN_INPUT_DELIVERY"
								: "INPUT_NOT_DELIVERED",
						message: "mock submit outcome",
						inputId: "held-steer" as InputId,
					},
				});
			await submitting;
			emit(harnessEvent("sid", "status", "harness_restarting"));
			emit(harnessEvent("sid", "status", "agent_settled"));
			await Promise.all(
				[42, 43, 44].map((chatId) => internals.waitForEventQueue(chatId)),
			);
			expect(
				bot.sent
					.filter(({ text }) =>
						text.includes("partial-only terminal steer tail"),
					)
					.map(({ chatId }) => chatId)
					.sort(),
			).toEqual(outcome === "thrown" ? [42] : [42, 43]);
			expect(internals.turnBuffers.has("sid")).toBe(false);
			await adapter.stop();
		},
	);

	it.each(["settlement", "fatal", "recovery", "stop"])(
		"keeps foreign partial-only fallback available after %s",
		async (ending) => {
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp());
			await bot.update(42, "/use sid");
			const input = (state: "pending" | "uncertain" | "completed") =>
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: { inputId: "foreign-partial" as InputId, state },
				});
			input("pending");
			emit(harnessEvent("sid", "status", "agent_start"));
			emit(harnessEvent("sid", "output", "foreign partial-only fallback"));
			if (ending === "fatal") {
				emit({
					sessionId: "sid" as SessionId,
					kind: "error",
					text: "protocol channel failed",
					fatal: true,
				});
				input("uncertain");
			} else if (ending === "recovery") {
				emit(harnessEvent("sid", "status", "harness_restarting"));
				input("uncertain");
			} else if (ending === "stop") {
				input("completed");
				await bot.update(42, "/stop sid");
			} else {
				emit(harnessEvent("sid", "status", "agent_settled"));
				input("completed");
			}
			const internals = adapter as unknown as {
				turnBuffers: Map<string, unknown>;
				waitForEventQueue(chatId: number): Promise<boolean>;
			};
			await internals.waitForEventQueue(42);
			const tails = bot.sent.filter(({ text }) =>
				text.includes("foreign partial-only fallback"),
			);
			expect(tails).toHaveLength(1);
			expect(tails[0]?.chatId).toBe(42);
			expect(
				tails[0]?.text.includes("Response interrupted before completion"),
			).toBe(ending !== "settlement");
			emit(harnessEvent("sid", "status", "harness_recovered"));
			emit(harnessEvent("sid", "status", "agent_settled"));
			await internals.waitForEventQueue(42);
			expect(
				bot.sent.filter(({ text }) =>
					text.includes("foreign partial-only fallback"),
				),
			).toHaveLength(1);
			expect(internals.turnBuffers.has("sid")).toBe(false);
			await adapter.stop();
		},
	);

	it.each(
		["accepted", "uncertain"].flatMap((outcome) =>
			["live", "settlement", "recovery", "cancel"].map((ending) => ({
				outcome,
				ending,
			})),
		),
	)(
		"correlates an outstanding local $outcome result after $ending without selected-chat fallback",
		async ({ outcome, ending }) => {
			let release!: (value: TransportResult) => void;
			let submitRequest: TransportEvent | undefined;
			const gate = new Promise<TransportResult>((resolve) => {
				release = resolve;
			});
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp(), {
				dispatch: async (request) => {
					if (request.kind === "submit") {
						submitRequest = request;
						return gate;
					}
					return result(request);
				},
			});
			await bot.update(42, "/use sid");
			await bot.update(43, "/use sid");
			const submitting = bot.update(
				42,
				"local prompt awaiting its actual result",
			);
			await vi.waitFor(() => expect(submitRequest).toBeDefined());
			// An adapter may observe acceptance before a pending event. Only this actual
			// outstanding submit result can resolve the event's still-unknown chat.
			const input = (state: "accepted" | "completed" | "failed") =>
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: {
						inputId: "local-correlated" as InputId,
						state,
						...(state === "failed"
							? { failure: { reason: "canceled" as const } }
							: {}),
					},
				});
			input("accepted");
			emit(harnessEvent("sid", "status", "agent_start"));
			await bot.update(42, "/use other");
			emit(
				harnessEvent("sid", "output", "locally correlated completed answer"),
			);
			emit(harnessEvent("sid", "status", "message_end"));
			emit(harnessEvent("sid", "output", "locally correlated partial tail"));
			if (ending === "cancel") input("failed");
			if (ending === "settlement" || ending === "cancel")
				emit(harnessEvent("sid", "status", "agent_settled"));
			if (ending === "recovery")
				emit(harnessEvent("sid", "status", "harness_restarting"));
			const internals = adapter as unknown as {
				turnBuffers: Map<string, { characters: number }>;
				inFlightSubmissions: Map<string, unknown>;
				waitForEventQueue(chatId: number): Promise<boolean>;
			};
			await Promise.all([
				internals.waitForEventQueue(42),
				internals.waitForEventQueue(43),
			]);
			expect(
				bot.sent.some(({ text }) => text.includes("locally correlated")),
			).toBe(false);
			expect(internals.turnBuffers.get("sid")?.characters).toBeLessThan(32_768);
			if (!submitRequest) throw new Error("missing local submit request");
			release(
				outcome === "accepted"
					? {
							requestId: submitRequest.requestId,
							ok: true,
							value: "local-correlated" as InputId,
						}
					: {
							requestId: submitRequest.requestId,
							ok: false,
							error: {
								code: "UNCERTAIN_INPUT_DELIVERY",
								message: "ack lost",
								inputId: "local-correlated" as InputId,
							},
						},
			);
			await submitting;
			emit(harnessEvent("sid", "status", "agent_settled"));
			if (ending !== "cancel") input("completed");
			emit(harnessEvent("sid", "status", "harness_restarting"));
			await Promise.all([
				internals.waitForEventQueue(42),
				internals.waitForEventQueue(43),
			]);
			const completed = bot.sent.filter(({ text }) =>
				text.includes("locally correlated completed answer"),
			);
			expect(completed).toHaveLength(1);
			expect(completed[0]?.chatId).toBe(42);
			expect(completed[0]?.text).toContain("Фоновая сессия");
			const partial = bot.sent.filter(({ text }) =>
				text.includes("locally correlated partial tail"),
			);
			expect(partial).toHaveLength(ending === "cancel" ? 0 : 1);
			if (ending !== "cancel") expect(partial[0]?.chatId).toBe(42);
			expect(internals.turnBuffers.has("sid")).toBe(false);
			expect(internals.inFlightSubmissions.size).toBe(0);
			await adapter.stop();
		},
	);

	it.each(
		[
			"accepted with a different InputId",
			"rejected without an InputId",
		].flatMap((outcome) =>
			[false, true].map((partialOnly) => ({ outcome, partialOnly })),
		),
	)(
		"releases foreign output when a local result is $outcome (partial-only: $partialOnly)",
		async ({ outcome, partialOnly }) => {
			let release!: (value: TransportResult) => void;
			let submitRequest: TransportEvent | undefined;
			const gate = new Promise<TransportResult>((resolve) => {
				release = resolve;
			});
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp(), {
				dispatch: async (request) => {
					if (request.kind === "submit") {
						submitRequest = request;
						return gate;
					}
					return result(request);
				},
			});
			await bot.update(42, "/use sid");
			await bot.update(43, "/use sid");
			const submitting = bot.update(42, "local queued prompt");
			await vi.waitFor(() => expect(submitRequest).toBeDefined());
			// Public runtime events need not belong to the outstanding Telegram submit.
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: {
					inputId: "foreign-accepted" as InputId,
					state: "accepted",
				},
			});
			emit(harnessEvent("sid", "status", "agent_start"));
			await bot.update(42, "/use other");
			emit(
				harnessEvent(
					"sid",
					"output",
					"foreign answer after unrelated local result",
				),
			);
			if (partialOnly) {
				emit(harnessEvent("sid", "status", "agent_settled"));
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: {
						inputId: "foreign-accepted" as InputId,
						state: "completed",
					},
				});
			} else emit(harnessEvent("sid", "status", "message_end"));
			const internals = adapter as unknown as {
				turnBuffers: Map<string, unknown>;
				waitForEventQueue(chatId: number): Promise<boolean>;
			};
			await internals.waitForEventQueue(43);
			expect(
				bot.sent.some(({ text }) =>
					text.includes("foreign answer after unrelated local result"),
				),
			).toBe(false);
			if (!submitRequest) throw new Error("missing local submit request");
			release(
				outcome.startsWith("accepted")
					? {
							requestId: submitRequest.requestId,
							ok: true,
							value: "unrelated-local" as InputId,
						}
					: {
							requestId: submitRequest.requestId,
							ok: false,
							error: { code: "INVALID_INPUT", message: "not delivered" },
						},
			);
			await submitting;
			await vi.waitFor(() =>
				expect(
					bot.sent.filter(({ text }) =>
						text.includes("foreign answer after unrelated local result"),
					),
				).toHaveLength(1),
			);
			expect(
				bot.sent.find(({ text }) =>
					text.includes("foreign answer after unrelated local result"),
				)?.chatId,
			).toBe(43);
			emit(harnessEvent("sid", "status", "agent_settled"));
			for (const inputId of outcome.startsWith("accepted")
				? ["foreign-accepted", "unrelated-local"]
				: ["foreign-accepted"])
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: { inputId: inputId as InputId, state: "completed" },
				});
			emit(harnessEvent("sid", "status", "harness_restarting"));
			await Promise.all([
				internals.waitForEventQueue(42),
				internals.waitForEventQueue(43),
			]);
			expect(
				bot.sent.filter(({ text }) =>
					text.includes("foreign answer after unrelated local result"),
				),
			).toHaveLength(1);
			expect(internals.turnBuffers.has("sid")).toBe(false);
			await adapter.stop();
		},
	);

	it("caps a completed message and reports omissions before settlement without retaining delivered text", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.sent = [];
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(
			harnessEvent(
				"sid",
				"output",
				`oversized-BEGIN\n${"x".repeat(40_000)}\noversized-END`,
			),
		);
		emit(harnessEvent("sid", "status", "message_end"));
		await (
			adapter as unknown as {
				waitForEventQueue(chatId: number): Promise<boolean>;
			}
		).waitForEventQueue(42);
		expect(bot.sent.some(({ text }) => text.includes("oversized-BEGIN"))).toBe(
			true,
		);
		expect(bot.sent.some(({ text }) => text.includes("oversized-END"))).toBe(
			false,
		);
		expect(bot.sent.some(({ text }) => text.includes("omitted"))).toBe(true);
		const buffer = (
			adapter as unknown as {
				turnBuffers: Map<
					string,
					{ chunks: string[]; currentMessage: string; characters: number }
				>;
			}
		).turnBuffers.get("sid");
		expect(buffer).toMatchObject({
			chunks: [],
			currentMessage: "",
			characters: 0,
		});
		const count = bot.sent.length;
		emit(harnessEvent("sid", "status", "agent_settled"));
		await (
			adapter as unknown as {
				waitForEventQueue(chatId: number): Promise<boolean>;
			}
		).waitForEventQueue(42);
		expect(bot.sent).toHaveLength(count);
		await adapter.stop();
	});

	it("bounds completed messages waiting for recipient correlation and reports the evicted history once", async () => {
		const bot = new MockBot();
		let release!: (value: TransportResult) => void;
		let submitRequest: TransportEvent | undefined;
		const gate = new Promise<TransportResult>((resolve) => {
			release = resolve;
		});
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "submit") {
					submitRequest = request;
					return gate;
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid");
		const submitting = bot.update(42, "actual outstanding origin submission");
		await vi.waitFor(() => expect(submitRequest).toBeDefined());
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "accepted" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		for (const message of [
			`old-completed${"o".repeat(20_000)}`,
			longAssistantMessage("retained-completed"),
		]) {
			emit(harnessEvent("sid", "output", message));
			emit(harnessEvent("sid", "status", "message_end"));
		}
		expect(
			bot.sent.some(({ text }) => text.includes("retained-completed")),
		).toBe(false);
		await bot.update(42, "/use other");
		if (!submitRequest) throw new Error("missing local submit request");
		release(result(submitRequest));
		await submitting;
		await (
			adapter as unknown as {
				waitForEventQueue(chatId: number): Promise<boolean>;
			}
		).waitForEventQueue(42);
		const answers = bot.sent.filter(
			({ text }) =>
				text.includes("retained-completed") ||
				text.includes("response reached the queue limit"),
		);
		expect(answers.length).toBeGreaterThan(0);
		expect(answers.every(({ chatId }) => chatId === 42)).toBe(true);
		expect(bot.sent.some(({ text }) => text.includes("old-completed"))).toBe(
			false,
		);
		expect(
			bot.sent.filter(({ text }) =>
				text.includes("response reached the queue limit"),
			),
		).toHaveLength(1);
		const count = bot.sent.length;
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "completed" },
		});
		await (
			adapter as unknown as {
				waitForEventQueue(chatId: number): Promise<boolean>;
			}
		).waitForEventQueue(42);
		expect(bot.sent).toHaveLength(count);
		await adapter.stop();
	});

	it("delivers one 25,000-character completed assistant message without truncation", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.sent = [];
		const message = longAssistantMessage("single-completed");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", message));
		emit(harnessEvent("sid", "status", "message_end"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("single-completed-END")),
			).toBe(true),
		);
		const parts = bot.sent.map(({ text }) => telegramBody(text));
		expect(parts.join("")).toBe(message);
		expect(parts.length).toBeGreaterThan(1);
		await adapter.stop();
	});

	it("delivers successive long completed messages without retaining delivered history", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.sent = [];
		const older = `older-BEGIN${"o".repeat(20_000)}older-END`;
		const final = longAssistantMessage("final-after-eviction");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", older));
		emit(harnessEvent("sid", "status", "message_end"));
		await (
			adapter as unknown as {
				waitForEventQueue(chatId: number): Promise<boolean>;
			}
		).waitForEventQueue(42);
		emit(harnessEvent("sid", "output", final));
		emit(harnessEvent("sid", "status", "message_end"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("final-after-eviction-END")),
			).toBe(true),
		);
		const parts = bot.sent.map(({ text }) => telegramBody(text));
		expect(parts.join("")).toBe(`${older}${final}`);
		await adapter.stop();
	});

	it("preserves a 25,000-character unsettled assistant message at settlement", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.sent = [];
		const message = longAssistantMessage("unsettled-at-settlement");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", message));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) =>
					text.includes("unsettled-at-settlement-END"),
				),
			).toBe(true),
		);
		const parts = bot.sent.map(({ text }) => telegramBody(text));
		expect(parts.join("")).toBe(message);
		await adapter.stop();
	});

	it("preserves a 25,000-character message through interrupted flush", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.sent = [];
		const message = longAssistantMessage("interrupted-flush");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", message));
		await bot.update(42, "/stop");
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("interrupted-flush-END")),
			).toBe(true),
		);
		const parts = bot.sent
			.filter(
				({ text }) =>
					text.length > 1000 ||
					text.includes("interrupted-flush-END") ||
					text.includes("[Response interrupted before completion.]"),
			)
			.map(({ text }) => telegramBody(text));
		expect(parts.join("")).toBe(
			`${message}\n\n[Response interrupted before completion.]`,
		);
		await adapter.stop();
	});

	it("cleans each completed assistant garbage tail before settlement", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.sent = [];
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(
			harnessEvent(
				"sid",
				"output",
				"Русский ответ\n\nxx\nhidden.\nStop.\nNo.\nEnd.",
			),
		);
		emit(harnessEvent("sid", "status", "message_end"));
		await vi.waitFor(() =>
			expect(bot.sent.some(({ text }) => text.includes("Русский ответ"))).toBe(
				true,
			),
		);
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(bot.sent.some(({ text }) => text.includes("Русский ответ"))).toBe(
				true,
			),
		);
		const answer = bot.sent.find(({ text }) => text.includes("Русский ответ"));
		expect(telegramBody(answer?.text ?? "")).toBe("Русский ответ");
		expect(answer?.text).not.toMatch(/hidden\.|Stop\.|No\.|End\.|Done\./);

		emit(harnessEvent("sid", "status", "agent_start"));
		emit(
			harnessEvent(
				"sid",
				"output",
				"Fence LF\n```text\n```not-close\nxx\nhidden.\nStop.\nNo.\nEnd.",
			),
		);
		emit(harnessEvent("sid", "status", "message_end"));
		expect(bot.sent).toHaveLength(1);
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) =>
					telegramVisibleText(text).includes("Fence LF"),
				),
			).toBe(true),
		);
		const settledFence = bot.sent.find(({ text }) =>
			telegramVisibleText(text).includes("Fence LF"),
		);
		expect(settledFence).toBeDefined();
		expect(telegramVisibleText(settledFence?.text ?? "")).toContain(
			"xx\nhidden.\nStop.\nNo.\nEnd.",
		);

		emit(
			harnessEvent(
				"sid",
				"output",
				"Fence CRLF\r\n~~~text\r\n~~~not-close\r\nxx\r\nhidden.\r\nStop.\r\nNo.\r\nDone.",
			),
		);
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) =>
					telegramVisibleText(text).includes("Fence CRLF"),
				),
			).toBe(true),
		);
		const settledFenceCrlf = bot.sent.find(({ text }) =>
			telegramVisibleText(text).includes("Fence CRLF"),
		);
		expect(settledFenceCrlf).toBeDefined();
		expect(telegramVisibleText(settledFenceCrlf?.text ?? "")).toContain(
			"xx\nhidden.\nStop.\nNo.\nDone.",
		);
		await adapter.stop();
	});

	it("keeps settlement notices independent for garbage-only output", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const internals = adapter as unknown as {
			turnBuffers: Map<
				SessionId,
				{
					currentMessage: string;
					characters: number;
					overflow: boolean;
					recipients: Set<number>;
				}
			>;
			flushTurn(sessionId: SessionId, interrupted?: boolean): void;
		};
		const cases = [
			{ interrupted: false, overflow: false, expected: [] },
			{ interrupted: true, overflow: false, expected: ["interrupted"] },
			{ interrupted: false, overflow: true, expected: ["overflow"] },
			{
				interrupted: true,
				overflow: true,
				expected: ["interrupted", "overflow"],
			},
		];
		for (const [index, scenario] of cases.entries()) {
			emit(harnessEvent("sid", "status", "agent_start"));
			await vi.waitFor(() =>
				expect(internals.turnBuffers.has("sid" as SessionId)).toBe(true),
			);
			const buffer = internals.turnBuffers.get("sid" as SessionId);
			expect(buffer).toBeDefined();
			const garbage = ["xx", "hidden.", "Stop.", "No.", "Done."].join("\n");
			if (buffer) buffer.currentMessage = garbage;
			if (buffer) {
				buffer.characters = garbage.length;
				buffer.overflow = scenario.overflow;
			}
			if (index === 3) {
				buffer?.recipients.add(42);
				await bot.update(42, "/use other");
			}
			const before = bot.sent.length;
			internals.flushTurn("sid" as SessionId, scenario.interrupted);
			if (scenario.expected.length === 0)
				await new Promise((resolve) => setTimeout(resolve, 40));
			else
				await vi.waitFor(() =>
					expect(
						bot.sent
							.slice(before)
							.some(
								({ text }) =>
									text.includes("Response interrupted") ||
									text.includes("response reached the queue limit"),
							),
					).toBe(true),
				);
			const delivery = bot.sent
				.slice(before)
				.map(({ text }) => text)
				.join("\n");
			expect(delivery.includes("Response interrupted")).toBe(
				scenario.interrupted,
			);
			expect(delivery.includes("response reached the queue limit")).toBe(
				scenario.overflow,
			);
			if (index === 3) {
				expect(delivery).toContain("Фоновая сессия");
				expect(delivery.indexOf("Response interrupted")).toBeLessThan(
					delivery.indexOf("response reached the queue limit"),
				);
			}
		}
		await adapter.stop();
	});

	it("delivers buffered output as interrupted when the session is stopped mid-run", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "unfinished work"));
		await bot.update(42, "/stop");
		await vi.waitFor(() =>
			expect(
				bot.sent.some(
					({ text }) =>
						text.includes("unfinished work") &&
						text.includes("[Response interrupted before completion.]"),
				),
			).toBe(true),
		);
		await adapter.stop();
	});

	it("sends the persistent control keyboard before the welcome message", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/start");
		const keyboardIndex = bot.sent.findIndex(({ text }) =>
			text.includes("Кнопки управления"),
		);
		expect(keyboardIndex).toBeGreaterThanOrEqual(0);
		expect(bot.sendOptions[keyboardIndex]).toMatchObject({
			reply_markup: {
				is_persistent: true,
				keyboard: [
					[{ text: "📊 Ход" }, { text: "📋 Панель" }],
					[{ text: "✋ Прервать" }, { text: "🗂 Сессии" }],
				],
			},
		});
		expect(bot.sent.at(-1)?.text).toContain("Добро пожаловать");
		await adapter.stop();
	});

	it("publishes the panel at the bottom from the panel button and deletes the old one", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const oldPanel = bot.lastMessageId as number;
		await bot.update(42, "📋 Панель");
		const newPanel = bot.lastMessageId as number;
		expect(newPanel).toBeGreaterThan(oldPanel);
		expect(bot.sent.at(-1)?.text).toContain("📌 Панель сессий");
		expect(bot.api.deleteMessage).toHaveBeenCalledWith(
			42,
			oldPanel,
			expect.anything(),
		);
		expect(bot.api.pinChatMessage).not.toHaveBeenCalled();
		expect(requests.some(({ kind }) => kind === "submit")).toBe(false);
		await bot.callback(42, "session:next", oldPanel);
		expect(
			(
				adapter as unknown as { panelMessageIds: Map<number, number> }
			).panelMessageIds.get(42),
		).toBe(newPanel);
		await adapter.stop();
	});

	it("routes control buttons as commands and confirms before cancelling", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "🗂 Сессии");
		expect(bot.sent.at(-1)?.text).toContain("#sid");
		await bot.update(42, "✋ Прервать");
		expect(bot.sent.at(-1)?.text).toContain("Прервать текущий ход");
		const confirmId = bot.lastMessageId as number;
		const no = callbackData(bot.sendOptions.at(-1), "run-cancel:no:");
		const yes = callbackData(bot.sendOptions.at(-1), "run-cancel:yes:");
		await bot.callback(42, no, confirmId);
		expect(bot.edited.at(-1)?.text).toBe("Ход не прерывался.");
		await bot.callback(42, yes, confirmId);
		expect(bot.edited.at(-1)?.text).toBe(
			"Подтверждение устарело; ход не прерывался.",
		);
		expect(requests.some(({ kind }) => kind === "submit")).toBe(false);
		await adapter.stop();
	});

	it("handles control buttons sent as replies and guards cancel confirmations", async () => {
		let now = 0;
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			panelClock: () => now,
		});
		await bot.update(42, "/use sid");
		const answerId = bot.lastMessageId as number;
		await bot.update(42, "✋ Прервать", { replyToMessageId: answerId });
		expect(bot.sent.at(-1)?.text).toContain("Прервать текущий ход");
		expect(requests.some(({ kind }) => kind === "submit")).toBe(false);
		const confirmId = bot.lastMessageId as number;
		const yes = callbackData(bot.sendOptions.at(-1), "run-cancel:yes:");
		const editsBefore = bot.edited.length;
		await bot.callback(42, yes, confirmId, 43);
		expect(bot.edited).toHaveLength(editsBefore);
		now = 121_000;
		await bot.callback(42, yes, confirmId);
		expect(bot.edited.at(-1)?.text).toBe(
			"Подтверждение устарело; ход не прерывался.",
		);
		now = 0;
		await bot.update(42, "✋ Прервать");
		const second = callbackData(bot.sendOptions.at(-1), "run-cancel:yes:");
		const secondId = bot.lastMessageId as number;
		await bot.update(42, "/use other");
		await bot.callback(42, second, secondId);
		expect(bot.edited.at(-1)?.text).toBe(
			"Выбор сессии изменился; ход не прерывался.",
		);
		await bot.update(42, "/use sid");
		await bot.update(42, "✋ Прервать");
		const third = callbackData(bot.sendOptions.at(-1), "run-cancel:yes:");
		await bot.callback(42, third, bot.lastMessageId as number);
		expect(
			bot.edited.some(({ text }) => text === "Прерывание запрошено."),
		).toBe(true);
		await bot.update(42, "📊 Ход");
		expect(requests.some(({ kind }) => kind === "session_status")).toBe(true);
		await adapter.stop();
	});

	it("never uses a control button label as a session name", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		await bot.callback(42, "menu:new", bot.lastMessageId);
		const promptId = bot.lastForceReplyMessageId as number;
		await bot.update(42, "📋 Панель", { replyToMessageId: promptId });
		expect(requests.some(({ kind }) => kind === "create")).toBe(false);
		expect(bot.sent.at(-1)?.text).toContain("📌 Панель сессий");
		await adapter.stop();
	});

	it("keeps the old panel when publishing the bottom panel fails", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const oldPanel = bot.lastMessageId as number;
		await bot.update(42, "📋 Панель");
		const current = bot.lastMessageId as number;
		bot.api.sendMessage.mockRejectedValueOnce(new Error("deadline"));
		await bot.update(42, "📋 Панель");
		expect(
			(
				adapter as unknown as { panelMessageIds: Map<number, number> }
			).panelMessageIds.get(42),
		).toBe(current);
		expect(bot.api.deleteMessage).not.toHaveBeenCalledWith(
			42,
			current,
			expect.anything(),
		);
		expect(oldPanel).not.toBe(current);
		await adapter.stop();
	});

	it("publishes /menu at the bottom, deletes the old panel and the command, and refreshes the new one", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const oldPanel = bot.lastMessageId as number;
		const editsBefore = bot.edited.length;
		const commandId = bot.nextMessageId;
		await bot.update(42, "/menu");
		const newPanel = bot.lastMessageId as number;
		expect(newPanel).not.toBe(oldPanel);
		expect(bot.sent.at(-1)?.text).toContain("📌 Панель сессий");
		for (const deleted of [oldPanel, commandId])
			expect(bot.api.deleteMessage).toHaveBeenCalledWith(
				42,
				deleted,
				expect.anything(),
			);
		expect(bot.edited.slice(editsBefore)).toEqual([]);
		expect(panelIdOf(adapter)).toBe(newPanel);
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)).toMatchObject({
				messageId: newPanel,
				text: expect.stringContaining("выполняет ход"),
			}),
		);
		expect(bot.edited.some(({ messageId }) => messageId === oldPanel)).toBe(
			false,
		);
		expect(bot.pinned).toEqual([]);
		await adapter.stop();
	});

	it("turns a replaced panel that cannot be deleted into a note without buttons", async () => {
		for (const refusal of ["throws", "returns false"] as const) {
			const bot = new MockBot();
			const { adapter } = await startAdapter(bot, await temp());
			await bot.update(42, "/menu");
			const oldPanel = bot.lastMessageId as number;
			bot.api.deleteMessage.mockImplementation(async (_chatId, messageId) => {
				if (messageId !== oldPanel) return true;
				if (refusal === "returns false") return false;
				throw Object.assign(new Error("Telegram rejected delete"), {
					error_code: 400,
					description: "Bad Request: message can't be deleted for everyone",
				});
			});
			await bot.update(42, "/menu");
			const newPanel = bot.lastMessageId as number;
			expect(
				bot.edited.filter(({ messageId }) => messageId === oldPanel),
			).toEqual([
				{
					chatId: 42,
					messageId: oldPanel,
					text: "Панель перенесена ниже ↓",
					options: { reply_markup: { inline_keyboard: [] } },
				},
			]);
			expect(panelIdOf(adapter)).toBe(newPanel);
			await adapter.stop();
		}
	});

	it("keeps answering taps on a replaced panel that can be neither deleted nor edited", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const oldPanel = bot.lastMessageId as number;
		const refusal = () =>
			Object.assign(new Error("Telegram rejected"), {
				error_code: 400,
				description: "Bad Request: message can't be deleted",
			});
		bot.api.deleteMessage.mockImplementation(async (_chatId, messageId) => {
			if (messageId === oldPanel) throw refusal();
			return true;
		});
		const edit = bot.api.editMessageText.getMockImplementation();
		if (!edit) throw new Error("Missing edit API mock");
		bot.api.editMessageText.mockImplementation(async (...args) => {
			if (args[1] === oldPanel) throw refusal();
			return edit(...args);
		});
		await bot.update(42, "/menu");
		const newPanel = bot.lastMessageId as number;
		await bot.callback(42, "session:next", oldPanel);
		expect(bot.api.answerCallbackQuery).toHaveBeenLastCalledWith(
			"callback-id",
			{ text: "Эта панель устарела. Нажмите «📋 Панель» для актуальной." },
			expect.anything(),
		);
		expect(panelIdOf(adapter)).toBe(newPanel);
		expect(bot.edited.some(({ messageId }) => messageId === oldPanel)).toBe(
			false,
		);
		await adapter.stop();
	});

	it("keeps the old panel when /menu cannot publish a new one", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const oldPanel = bot.lastMessageId as number;
		bot.api.sendMessage.mockRejectedValueOnce(new Error("deadline"));
		await bot.update(42, "/menu");
		expect(panelIdOf(adapter)).toBe(oldPanel);
		expect(bot.api.deleteMessage).not.toHaveBeenCalledWith(
			42,
			oldPanel,
			expect.anything(),
		);
		expect(bot.edited.some(({ messageId }) => messageId === oldPanel)).toBe(
			false,
		);
		await adapter.stop();
	});

	for (const order of ["older first", "newer first"] as const)
		it(`leaves one bottom panel when /menu and 📋 overlap (${order} finishes)`, async () => {
			const bot = new MockBot();
			const gates: (() => void)[] = [];
			let blockLists = false;
			const directory = await temp();
			const { adapter } = await startAdapter(bot, directory, {
				dispatch: async (request) => {
					if (request.kind === "list" && blockLists)
						await new Promise<void>((resolve) => gates.push(resolve));
					return result(request);
				},
			});
			await bot.update(42, "/menu");
			const oldPanel = bot.lastMessageId as number;
			const editsBefore = bot.edited.length;
			const sentBefore = bot.sent.length;
			blockLists = true;
			const older = bot.update(42, "/menu");
			await vi.waitFor(() => expect(gates).toHaveLength(1));
			const newer = bot.update(42, "📋 Панель");
			await vi.waitFor(() => expect(gates).toHaveLength(2));
			blockLists = false;
			if (order === "older first") {
				gates[0]?.();
				await older;
				gates[1]?.();
				await newer;
			} else {
				gates[1]?.();
				await newer;
				gates[0]?.();
				await older;
			}
			const panels = bot.sent
				.slice(sentBefore)
				.filter(({ text }) => text.includes("📌 Панель сессий"));
			expect(panels).toHaveLength(1);
			expect(panelIdOf(adapter)).toBe(panels[0]?.message_id);
			expect(
				(await TelegramPanelStore.open(directory, "secret-token")).get(42),
			).toBe(panels[0]?.message_id);
			expect(
				bot.edited
					.slice(editsBefore)
					.some(({ messageId }) => messageId === oldPanel),
			).toBe(false);
			expect(bot.api.deleteMessage).toHaveBeenCalledWith(
				42,
				oldPanel,
				expect.anything(),
			);
			expect(bot.pinned).toEqual([]);
			await adapter.stop();
		});

	it("leaves one live panel when an overlapping publish starts while the first is being saved", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const oldPanel = bot.lastMessageId as number;
		const editsBefore = bot.edited.length;
		const store = (
			adapter as unknown as {
				panelStore: { set(chatId: number, messageId: number): Promise<void> };
			}
		).panelStore;
		const save = store.set.bind(store);
		let releaseSave!: () => void;
		let saving = false;
		// The store updates its in-memory reference at once; only the disk write is held.
		store.set = (chatId, messageId) => {
			const saved = save(chatId, messageId);
			if (saving || messageId === oldPanel) return saved;
			saving = true;
			return new Promise<void>((resolve) => (releaseSave = resolve)).then(
				() => saved,
			);
		};
		const older = bot.update(42, "/menu");
		await vi.waitFor(() => expect(saving).toBe(true));
		const firstNew = bot.lastMessageId as number;
		const newer = bot.update(42, "📋 Панель");
		await vi.waitFor(() => expect(bot.lastMessageId).not.toBe(firstNew));
		releaseSave();
		await Promise.all([older, newer]);
		const live = livePanels(bot);
		expect(live).toHaveLength(1);
		expect(panelIdOf(adapter)).toBe(live[0]);
		expect(live[0]).not.toBe(firstNew);
		for (const replaced of [oldPanel, firstNew])
			expect(bot.api.deleteMessage).toHaveBeenCalledWith(
				42,
				replaced,
				expect.anything(),
			);
		expect(
			bot.api.deleteMessage.mock.calls.filter(([, id]) => id === firstNew),
		).toHaveLength(1);
		expect(
			bot.edited
				.slice(editsBefore)
				.some(({ messageId }) => messageId === oldPanel),
		).toBe(false);
		await adapter.stop();
	});

	it("removes a panel whose send lands after the operator re-adopted the old panel", async () => {
		for (const deletion of ["succeeds", "fails"] as const) {
			const bot = new MockBot();
			const { adapter } = await startAdapter(bot, await temp());
			await bot.update(42, "/use sid");
			await bot.update(42, "/menu");
			const oldPanel = bot.lastMessageId as number;
			const send = bot.api.sendMessage.getMockImplementation();
			if (!send) throw new Error("Missing send API mock");
			let release!: () => void;
			let landed = false;
			bot.api.sendMessage.mockImplementationOnce(async (...args) => {
				const value = await send(...args);
				landed = true;
				await new Promise<void>((resolve) => (release = resolve));
				return value;
			});
			const menu = bot.update(42, "/menu");
			await vi.waitFor(() => expect(landed).toBe(true));
			const orphan = bot.lastMessageId as number;
			if (deletion === "fails")
				bot.api.deleteMessage.mockImplementation(async (_chatId, messageId) => {
					if (messageId === orphan) throw new Error("Telegram rejected delete");
					return true;
				});
			const tap = bot.callback(42, "menu:home", oldPanel);
			await new Promise((resolve) => setTimeout(resolve, 20));
			release();
			await Promise.all([menu, tap]);
			expect(panelIdOf(adapter)).toBe(oldPanel);
			expect(bot.api.deleteMessage).toHaveBeenCalledWith(
				42,
				orphan,
				expect.anything(),
			);
			expect(livePanels(bot)).toEqual([oldPanel]);
			if (deletion === "fails")
				expect(
					bot.edited.find(({ messageId }) => messageId === orphan),
				).toMatchObject({
					messageId: orphan,
					text: expect.stringContaining("📌 Панель сессий"),
					options: { reply_markup: { inline_keyboard: [] } },
				});
			await bot.callback(42, "session:next", orphan);
			expect(bot.api.answerCallbackQuery).toHaveBeenLastCalledWith(
				"callback-id",
				{ text: "Эта панель устарела. Нажмите «📋 Панель» для актуальной." },
				expect.anything(),
			);
			expect(panelIdOf(adapter)).toBe(oldPanel);
			await adapter.stop();
		}
	});

	it("sends the reply keyboard before the first 📋 panel but not for /menu", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		expect(bot.sent.map(({ text }) => text)).toEqual([
			expect.stringContaining("📌 Панель сессий"),
		]);
		await bot.update(42, "/menu");
		expect(
			bot.sent.some(({ text }) => text.includes("Кнопки управления")),
		).toBe(false);
		const sentBefore = bot.sent.length;
		await bot.update(42, "📋 Панель");
		expect(bot.sent.slice(sentBefore).map(({ text }) => text)).toEqual([
			"⌨️ Кнопки управления — внизу, у поля ввода.",
			expect.stringContaining("📌 Панель сессий"),
		]);
		expect(bot.sendOptions[sentBefore]).toMatchObject({
			reply_markup: { is_persistent: true },
		});
		await adapter.stop();
	});

	it("lays out the panel with separated selection, preview, and creation folder", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const text = bot.sent.at(-1)?.text ?? "";
		const lines = text.split("\n");
		expect(lines[1]).toBe("✉️ Сообщения → #sid");
		expect(lines[2]).toBe("━━━━━━━━━━━━");
		expect(lines[3]).toBe("👁 Просмотр: та же сессия");
		expect(lines.filter((line) => line === "━━━━━━━━━━━━")).toHaveLength(2);
		expect(text).toMatch(/━━━━━━━━━━━━\nНовые сессии создаются в: /);
		for (const legacy of [
			"Существует",
			"Выбрана для сообщений",
			"Состояние Pi",
			"Статус Pi",
			"(running)",
			"(stopped)",
		])
			expect(text).not.toContain(legacy);
		const buttons = JSON.stringify(bot.sendOptions.at(-1));
		expect(buttons).not.toContain("просмотр");
		await adapter.stop();
	});

	it("shows offline only when the successful session list confirms no sessions", async () => {
		const bot = new MockBot();
		const known = [...sessions.entries()];
		sessions.clear();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		expect(bot.sent.at(-1)?.text).toContain("Статус: нет сессий");
		await adapter.stop();
		for (const [id, session] of known) sessions.set(id, session);
	});

	it.each([
		{ status: "running", row: ["Модель", "Усилие", "Переименовать"] },
		{ status: "stopped", row: ["Модель", "Усилие", "Переименовать"] },
		{ status: "failed", row: ["Переименовать"] },
		{ status: "starting", row: ["Переименовать"] },
	] as const)(
		"offers the session-card rename flow for the $status panel preview",
		async ({ status, row }) => {
			sessions.set("sid", sessionWith("sid", { status }));
			const bot = new MockBot();
			const { adapter, requests } = await startAdapter(bot, await temp(), {
				dispatch: async (request) => {
					if (request.kind === "rename") {
						const renamed = sessionWith("sid", { name: request.name });
						sessions.set("sid", renamed);
					}
					return result(request);
				},
			});
			await bot.update(42, "/use sid");
			await bot.update(42, "/menu");
			const cardPanelId = bot.lastMessageId;
			await bot.callback(42, "session:details:sid", cardPanelId);
			await bot.callback(42, "session:rename:sid", cardPanelId);
			const cardPromptId = bot.lastForceReplyMessageId;
			const cardPrompt = bot.sent.find(
				({ message_id }) => message_id === cardPromptId,
			)?.text;
			expect(cardPrompt).toContain("Переименовать #sid (#sid)");

			await bot.update(42, "/menu");
			const panelId = bot.lastMessageId;
			const keyboard = (
				bot.sendOptions.at(-1) as {
					reply_markup: {
						inline_keyboard: readonly (readonly {
							text: string;
							callback_data: string;
						}[])[];
					};
				}
			).reply_markup.inline_keyboard;
			const renameRow = keyboard.find((buttons) =>
				buttons.some(({ text }) => text === "Переименовать"),
			);
			expect(renameRow?.map(({ text }) => text)).toEqual(row);
			expect(
				renameRow?.find(({ text }) => text === "Переименовать")?.callback_data,
			).toBe("session:rename:sid");

			await bot.callback(42, "session:rename:sid", panelId);
			const panelPromptId = bot.lastForceReplyMessageId;
			expect(panelPromptId).not.toBe(cardPromptId);
			const panelPrompt = bot.sent.find(
				({ message_id }) => message_id === panelPromptId,
			);
			expect(panelPrompt?.text).toBe(cardPrompt);
			expect(bot.sendOptions[bot.sent.indexOf(panelPrompt as never)]).toEqual(
				bot.sendOptions[
					bot.sent.findIndex(({ message_id }) => message_id === cardPromptId)
				],
			);

			await bot.update(42, "Panel name", { replyToMessageId: panelPromptId });
			expect(requests.filter(({ kind }) => kind === "rename")).toMatchObject([
				{ sessionId: "sid", name: "Panel name" },
			]);
			expect(bot.edited.at(-1)?.messageId).toBe(panelId);
			expect(bot.edited.at(-1)?.text).toContain("Panel name · #sid");
			await adapter.stop();
		},
	);

	it("applies rename not-found handling when the panel session was deleted", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId;
		expect(JSON.stringify(bot.sendOptions.at(-1))).toContain(
			"session:rename:sid",
		);
		sessions.delete("sid");
		await bot.callback(42, "session:rename:sid", panelId);
		expect(bot.lastForceReplyMessageId).toBeUndefined();
		expect(bot.sent.at(-1)?.text).toBe("Session was not found");
		expect(requests.some(({ kind }) => kind === "rename")).toBe(false);
		await adapter.stop();
	});

	it("omits the panel rename button when no session is shown", async () => {
		sessions.clear();
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		expect(bot.sent.at(-1)?.text).toContain("Статус: нет сессий");
		expect(JSON.stringify(bot.sendOptions.at(-1))).not.toContain(
			"Переименовать",
		);
		expect(JSON.stringify(bot.sendOptions.at(-1))).not.toContain(
			"session:rename:",
		);
		await adapter.stop();
	});

	it("shows stale unavailable live state and only advances update time on semantic changes", async () => {
		const bot = new MockBot();
		let time = 0;
		const { adapter } = await startAdapter(bot, await temp(), {
			activityClock: () => new Date(time * 1000),
			activityTimeFormatter: () => `00:00:0${time}`,
			dispatch: async (request) =>
				request.kind === "session_status"
					? {
							requestId: request.requestId,
							ok: true,
							value: {
								session: sessions.get(request.sessionId) as SessionSummary,
							},
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		expect(bot.sent.at(-1)?.text).toContain(
			"Статус: записана как работающая, живое состояние не подтверждено",
		);
		expect(bot.sent.at(-1)?.text).toContain("Обновлено: 00:00:00");
		time = 1;
		await refreshPanel(adapter);
		expect(bot.edited).toHaveLength(0);
		await adapter.stop();
	});

	it("discards a slow older live-status render after a newer generation commits", async () => {
		const bot = new MockBot();
		let statusCount = 0;
		let releaseOld!: (result: TransportResult) => void;
		const oldStatus = new Promise<TransportResult>(
			(resolve) => (releaseOld = resolve),
		);
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "session_status") return result(request);
				statusCount++;
				if (statusCount === 2) return oldStatus;
				return {
					requestId: request.requestId,
					ok: true,
					value: {
						session: sessions.get(request.sessionId) as SessionSummary,
						live: {
							model: {
								provider: "test",
								id: `model-${statusCount}`,
								name: `model-${statusCount}`,
							},
						},
					},
				};
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const olderRender = refreshPanel(adapter);
		await vi.waitFor(() => expect(statusCount).toBe(2));
		await refreshPanel(adapter);
		const committed = bot.edited.length;
		expect(bot.edited.at(-1)?.text).toContain("Модель: test/model-3");
		releaseOld({
			requestId: "old" as never,
			ok: true,
			value: {
				session: sessions.get("sid") as SessionSummary,
				live: {
					model: {
						provider: "test",
						id: "stale-model",
						name: "stale-model",
					},
				},
			},
		} as TransportResult);
		await olderRender;
		expect(bot.edited).toHaveLength(committed);
		expect(bot.edited.at(-1)?.text).not.toContain("stale-model");
		await adapter.stop();
	});

	it("keeps live-status time stable across selection and creation-directory UI changes", async () => {
		const bot = new MockBot();
		let time = 0;
		const { adapter } = await startAdapter(bot, await temp(), {
			activityTimeFormatter: () => `00:00:0${time}`,
			dispatch: async (request) =>
				request.kind === "session_status"
					? {
							requestId: request.requestId,
							ok: true,
							value: {
								session: sessions.get(request.sessionId) as SessionSummary,
								live: {},
							},
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const initial = bot.sent.at(-1)?.text?.match(/^Обновлено: .*$/m)?.[0];
		time = 1;
		await bot.update(42, "/use other");
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toContain("✉️ Сообщения → #other");
		expect(bot.edited.at(-1)?.text?.match(/^Обновлено: .*$/m)?.[0]).toBe(
			initial,
		);
		time = 2;
		await bot.update(42, "/cd /tmp");
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toContain("Новые сессии создаются в: /tmp");
		expect(bot.edited.at(-1)?.text?.match(/^Обновлено: .*$/m)?.[0]).toBe(
			initial,
		);
		(adapter as unknown as { queues: Map<number, unknown> }).queues.set(42, {
			messages: [],
			pendingCharacters: 0,
			failed: true,
			overflowNotices: new Set(),
			idleWaiters: [],
		});
		time = 3;
		await refreshPanel(adapter);
		expect(JSON.stringify(bot.edited.at(-1)?.options)).toContain(
			"Включить канал для новых событий",
		);
		expect(bot.edited.at(-1)?.text?.match(/^Обновлено: .*$/m)?.[0]).toBe(
			initial,
		);
		await adapter.stop();
	});

	it("advances panel update time for metric-only changes but not identical metrics", async () => {
		const bot = new MockBot();
		let tokens = 10;
		let time = 0;
		const { adapter } = await startAdapter(bot, await temp(), {
			activityClock: () => new Date(time * 1000),
			activityTimeFormatter: () => `00:00:0${time}`,
			dispatch: async (request) => {
				if (request.kind !== "session_status") return result(request);
				return {
					requestId: request.requestId,
					ok: true,
					value: {
						session: sessions.get(request.sessionId) as SessionSummary,
						live: { usage: { inputTokens: tokens } },
					},
				};
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const before = bot.sent.at(-1)?.text ?? "";
		tokens = 11;
		time = 1;
		await refreshPanel(adapter);
		const changed = bot.edited.at(-1)?.text ?? "";
		expect(changed).toContain("↑11");
		expect(changed).toContain("Обновлено: 00:00:01");
		time = 2;
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toBe(changed);
		expect(before).toContain("Обновлено: 00:00:00");
		await adapter.stop();
	});

	it("keeps panel update time stable for hidden and identically rendered status values", async () => {
		const bot = new MockBot();
		let time = 0;
		let name = "First hidden name";
		let totalTokens = 10_001;
		let costUsd = 1.2344;
		const { adapter } = await startAdapter(bot, await temp(), {
			activityTimeFormatter: () => `00:00:0${time}`,
			dispatch: async (request) => {
				if (request.kind !== "session_status") return result(request);
				return {
					requestId: request.requestId,
					ok: true,
					value: {
						session: sessions.get(request.sessionId) as SessionSummary,
						live: {
							model: { provider: "test", id: "m", name },
							usage: { totalTokens, costUsd },
						},
					},
				};
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const original = bot.sent.at(-1)?.text ?? "";
		const editCount = bot.edited.length;
		name = "Second hidden name";
		totalTokens = 99_999;
		costUsd = 1.23449;
		time = 1;
		await refreshPanel(adapter);
		expect(bot.edited).toHaveLength(editCount);
		expect(original).toContain("Обновлено: 00:00:00");
		await adapter.stop();
	});

	it("advances panel time when usage availability changes without metric values", async () => {
		const bot = new MockBot();
		let live: Record<string, unknown> = {};
		let time = 0;
		const { adapter } = await startAdapter(bot, await temp(), {
			activityTimeFormatter: () => `00:00:0${time}`,
			dispatch: async (request) =>
				request.kind === "session_status"
					? {
							requestId: request.requestId,
							ok: true,
							value: {
								session: sessions.get(request.sessionId) as SessionSummary,
								live,
							},
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		expect(bot.sent.at(-1)?.text).toContain("Использование: недоступно");
		live = { usage: {} };
		time = 1;
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).not.toContain("Использование: недоступно");
		expect(bot.edited.at(-1)?.text).toContain("Обновлено: 00:00:01");
		await adapter.stop();
	});

	it("discards pending event refreshes after navigation but honors later events", async () => {
		const bot = new MockBot();
		const directory = await temp();
		const { adapter, emit } = await startAdapter(bot, directory, {
			initialCwd: directory,
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		vi.useFakeTimers();
		emit(harnessEvent("sid", "status", "agent_start"));
		await bot.callback(42, "menu:folders", bot.lastMessageId);
		const folderText = bot.edited.at(-1)?.text;
		expect(folderText).toContain("Папки");
		await vi.advanceTimersByTimeAsync(500);
		expect(bot.edited.at(-1)?.text).toBe(folderText);

		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(500);
		expect(bot.edited.at(-1)?.text).toContain("📌 Панель сессий");
		await adapter.stop();
	});

	it("renders availability, individual missing fields, and recovery transitions", async () => {
		const bot = new MockBot();
		let live: Record<string, unknown> | undefined = {};
		let failStatus = false;
		let time = 0;
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			activityTimeFormatter: () => `00:00:0${time}`,
			dispatch: async (request) => {
				if (request.kind !== "session_status") return result(request);
				if (failStatus)
					return {
						requestId: request.requestId,
						ok: false,
						error: { code: "INTERNAL", message: "unavailable" },
					} as TransportResult;
				return {
					requestId: request.requestId,
					ok: true,
					value: {
						session: sessions.get(request.sessionId) as SessionSummary,
						...(live === undefined ? {} : { live }),
					},
				} as TransportResult;
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		let text = bot.sent.at(-1)?.text ?? "";
		expect(text).toContain("Статус: работает, ожидает ввода");
		expect(text).toContain("Модель: недоступна");
		expect(text).toContain("Усилие: недоступно");
		expect(text).toContain("Использование: недоступно");
		expect(text).toContain("Контекст: недоступен");
		live = {
			model: { provider: "test", id: "m", name: "M" },
			effort: "high",
			usage: { inputTokens: 1, contextTokens: 2 },
		};
		time = 1;
		await refreshPanel(adapter);
		text = bot.edited.at(-1)?.text ?? "";
		expect(text).toContain("Модель: test/m");
		expect(text).toContain("Усилие: high");
		const completeLive = { ...live };
		for (const [field, unavailable] of [
			["model", "Модель: недоступна"],
			["effort", "Усилие: недоступно"],
			["usage", "Использование: недоступно"],
			["context", "Контекст: недоступен"],
		] as const) {
			live = { ...completeLive };
			if (field === "context") live.usage = { inputTokens: 1 };
			else delete live[field];
			time++;
			await refreshPanel(adapter);
			expect(bot.edited.at(-1)?.text).toContain(unavailable);
		}
		live = {};
		time = 2;
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toContain("Обновлено: 00:00:02");
		failStatus = true;
		time = 3;
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toContain(
			"Статус: работает, живое состояние недоступно",
		);
		expect(bot.edited.at(-1)?.text).toContain("запрос завершился ошибкой");
		failStatus = false;
		live = undefined;
		time = 4;
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toContain(
			"Статус: записана как работающая, живое состояние не подтверждено",
		);
		vi.useFakeTimers();
		emit(harnessEvent("sid", "status", "harness_restarting"));
		await vi.advanceTimersByTimeAsync(500);
		expect(bot.edited.at(-1)?.text).toContain("Статус: восстанавливается");
		emit(harnessEvent("sid", "status", "harness_recovered"));
		await vi.advanceTimersByTimeAsync(2000);
		expect(
			(
				adapter as unknown as { recoveringSessions: Set<string> }
			).recoveringSessions.has("sid"),
		).toBe(false);
		await adapter.stop();
	});

	it("stops pending and in-flight live refreshes without post-stop queries or edits", async () => {
		const bot = new MockBot();
		let queryCount = 0;
		const { adapter, emit, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "session_status") queryCount++;
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		vi.useFakeTimers();
		const beforeQueries = queryCount;
		const beforeEdits = bot.api.editMessageText.mock.calls.length;
		emit(harnessEvent("sid", "status", "agent_start"));
		await adapter.stop();
		await vi.advanceTimersByTimeAsync(2500);
		expect(queryCount).toBe(beforeQueries);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(beforeEdits);
		expect(
			requests.filter((request) => request.kind === "session_status"),
		).toHaveLength(beforeQueries);

		vi.useRealTimers();
		const inFlightBot = new MockBot();
		let release!: () => void;
		let holdStatus = false;
		const inFlight = await startAdapter(inFlightBot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "session_status") return result(request);
				queryCount++;
				if (holdStatus)
					return new Promise((_resolve, reject) => {
						release = () => reject(new Error("late status failure"));
					});
				return result(request);
			},
		});
		await inFlightBot.update(42, "/use sid");
		await inFlightBot.update(42, "/menu");
		vi.useFakeTimers();
		const beforeInFlightEdits =
			inFlightBot.api.editMessageText.mock.calls.length;
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => unhandled.push(error);
		process.on("unhandledRejection", onUnhandled);
		holdStatus = true;
		inFlight.emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(500);
		const stopping = inFlight.adapter.stop();
		release();
		await stopping;
		process.off("unhandledRejection", onUnhandled);
		await vi.advanceTimersByTimeAsync(2500);
		expect(inFlightBot.api.editMessageText).toHaveBeenCalledTimes(
			beforeInFlightEdits,
		);
		expect(unhandled).toEqual([]);
		vi.useRealTimers();

		const listBot = new MockBot();
		let holdList = false;
		let releaseList!: () => void;
		const heldList = await startAdapter(listBot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "list" && holdList)
					return new Promise((resolve) => {
						releaseList = () => resolve(result(request));
					});
				return result(request);
			},
		});
		await listBot.update(42, "/use sid");
		await listBot.update(42, "/menu");
		holdList = true;
		heldList.emit(harnessEvent("sid", "status", "agent_start"));
		await vi.waitFor(() => expect(releaseList).toBeTypeOf("function"));
		const stoppingList = heldList.adapter.stop();
		releaseList();
		await stoppingList;
		expect(
			heldList.requests.filter((request) => request.kind === "session_status"),
		).toHaveLength(1);
	});

	it("refreshes the preview on recovery and fatal process-exit events", async () => {
		const bot = new MockBot();
		let statusQueries = 0;
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "session_status") statusQueries++;
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		for (const text of [
			"harness_restarting",
			"harness_recovered",
			"harness_recovery_failed",
		]) {
			const before = statusQueries;
			emit(harnessEvent("sid", "status", text));
			await vi.waitFor(() => expect(statusQueries).toBeGreaterThan(before));
		}
		const beforeFatal = statusQueries;
		emit({
			sessionId: "sid" as SessionId,
			kind: "error",
			message: "process exited",
			fatal: true,
		} as HarnessEvent);
		await vi.waitFor(() => expect(statusQueries).toBeGreaterThan(beforeFatal));
		await adapter.stop();
	});

	it("does not let a delayed startup session list replace a newer panel generation", async () => {
		const bot = new MockBot();
		let listCount = 0;
		let releaseOld!: (result: TransportResult) => void;
		const oldList = new Promise<TransportResult>(
			(resolve) => (releaseOld = resolve),
		);
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "list") return result(request);
				listCount++;
				if (listCount === 1) return oldList;
				return result(request);
			},
		});
		const startupRender = bot.update(42, "/menu");
		await vi.waitFor(() => expect(listCount).toBe(1));
		await bot.update(42, "/menu");
		releaseOld({
			requestId: "old" as never,
			ok: true,
			value: [sessions.get("other") as SessionSummary],
		} as TransportResult);
		await startupRender;
		await bot.update(42, "/menu");
		expect(bot.sent.at(-1)?.text).toContain("Просмотр: #sid");
		await adapter.stop();
	});

	it("does not let a slow main view overwrite newer folder navigation", async () => {
		const bot = new MockBot();
		const directory = await temp();
		let statusCount = 0;
		let releaseOld!: (result: TransportResult) => void;
		const oldStatus = new Promise<TransportResult>(
			(resolve) => (releaseOld = resolve),
		);
		const { adapter } = await startAdapter(bot, directory, {
			initialCwd: directory,
			dispatch: async (request) => {
				if (request.kind !== "session_status") return result(request);
				statusCount++;
				if (statusCount === 2) return oldStatus;
				return {
					requestId: request.requestId,
					ok: true,
					value: {
						session: sessions.get(request.sessionId) as SessionSummary,
						live: { model: { provider: "test", id: "fresh", name: "fresh" } },
					},
				};
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const stale = bot.update(42, "/menu");
		await vi.waitFor(() => expect(statusCount).toBe(2));
		await bot.callback(42, "menu:folders", bot.lastMessageId);
		releaseOld({
			requestId: "old" as never,
			ok: true,
			value: {
				session: sessions.get("sid") as SessionSummary,
				live: { model: { provider: "test", id: "stale", name: "stale" } },
			},
		} as TransportResult);
		await stale;
		expect(bot.edited.at(-1)?.text).toContain("Папки");
		expect(bot.edited.at(-1)?.text).not.toContain("Модель: test/stale");
		await adapter.stop();
	});

	it("discards stale panel updates queued behind an in-flight Telegram edit", async () => {
		const bot = new MockBot();
		let tokens = 10;
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "session_status") return result(request);
				return {
					requestId: request.requestId,
					ok: true,
					value: {
						session: sessions.get(request.sessionId) as SessionSummary,
						live: { usage: { inputTokens: tokens } },
					},
				};
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		let releaseEdit!: () => void;
		let editStarted!: () => void;
		const started = new Promise<void>((resolve) => (editStarted = resolve));
		const blocked = new Promise<void>((resolve) => (releaseEdit = resolve));
		bot.editMessageBehavior = async () => {
			editStarted();
			await blocked;
		};
		tokens = 11;
		const firstEdit = refreshPanel(adapter);
		await started;
		tokens = 12;
		const staleQueued = refreshPanel(adapter);
		tokens = 13;
		const newestQueued = refreshPanel(adapter);
		releaseEdit();
		await Promise.all([firstEdit, staleQueued, newestQueued]);
		expect(bot.edited).toHaveLength(2);
		expect(bot.edited.at(-1)?.text).toContain("↑13");
		expect(bot.edited.map((entry) => entry.text).join("\n")).not.toContain(
			"↑12",
		);
		await adapter.stop();
	});

	it("renders null live metrics unavailable and a transient status failure generically", async () => {
		const bot = new MockBot();
		let queryFails = false;
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "session_status") return result(request);
				if (queryFails)
					return {
						requestId: request.requestId,
						ok: false,
						error: { code: "TEMPORARY", message: "private transient detail" },
					};
				return {
					requestId: request.requestId,
					ok: true,
					value: {
						session: sessions.get(request.sessionId) as SessionSummary,
						live: {
							usage: {
								inputTokens: null,
								outputTokens: null,
								cacheReadTokens: null,
								cacheWriteTokens: null,
								costUsd: null,
								contextTokens: null,
								contextWindow: null,
								contextPercent: null,
							},
						},
					},
				} as unknown as TransportResult;
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		expect(bot.sent.at(-1)?.text).toContain("↑— ↓— R— CH— —");
		expect(bot.sent.at(-1)?.text).toContain("↑— ↓— R— CH— — ?/?/— (auto)");
		queryFails = true;
		await refreshPanel(adapter);
		const text = bot.edited.at(-1)?.text ?? "";
		expect(text).toContain("Живые данные: запрос завершился ошибкой.");
		expect(text).not.toContain("private transient detail");
		await adapter.stop();
	});

	it("shows session name and full identity with Pi-reported context in status", async () => {
		sessions.set("sid", sessionWith("sid", { name: "Focused task" }));
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/status");
		expect(
			bot.sent.some(({ text }) =>
				text.includes("Контекст: 53.3%/145k/272k (auto)"),
			),
		).toBe(true);
		expect(bot.sent.at(-1)?.text).toContain("Сессия: Focused task · sid");
		await adapter.stop();
	});

	it("reloads only the selected session and presents a fixed safe result", async () => {
		sessions.set("sid", sessionWith("sid", { name: "Focused task" }));
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/reload");
		const reload = requests.find((request) => request.kind === "reload");
		expect(reload).toMatchObject({ kind: "reload", sessionId: "sid" });
		if (reload?.kind === "reload") expect(reload.beforeDispatch()).toBe(true);
		expect(bot.sent.at(-1)?.text).toContain("Focused task · #sid");
		expect(bot.sent.at(-1)?.text).toContain("Выбор не изменился");
		await adapter.stop();

		const failedBot = new MockBot();
		const failed = await startAdapter(failedBot, await temp(), {
			dispatch: async (request) =>
				request.kind === "reload"
					? {
							requestId: request.requestId,
							ok: false,
							error: { code: "PI_CONTROL_FAILED", message: "secret detail" },
						}
					: result(request),
		});
		await failedBot.update(42, "/use sid");
		await failedBot.update(42, "/reload");
		expect(failedBot.sent.at(-1)?.text).toContain("Результат неизвестен");
		expect(failedBot.sent.at(-1)?.text).not.toContain("secret detail");
		await failed.adapter.stop();
	});

	it("keeps a matching panel reloading until its owning concurrent reload completes", async () => {
		sessions.set("sid", sessionWith("sid", {}));
		const bot = new MockBot();
		let started!: () => void;
		let finish!: () => void;
		const reloadStarted = new Promise<void>((resolve) => (started = resolve));
		const reloadFinished = new Promise<void>((resolve) => (finish = resolve));
		let reloadCount = 0;
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "reload") return result(request);
				reloadCount++;
				if (reloadCount === 1) {
					started();
					await reloadFinished;
					return result(request);
				}
				return {
					requestId: request.requestId,
					ok: false,
					error: { code: "RELOAD_ALREADY_RUNNING", message: "busy" },
				};
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const owner = bot.update(42, "/reload");
		await reloadStarted;
		await bot.update(42, "/reload");
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toContain("перезагружаются ресурсы");
		finish();
		await owner;
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).not.toContain("перезагружаются ресурсы"),
		);
		await adapter.stop();
	});

	it("reports the current message destination if selection changes during reload", async () => {
		sessions.set("sid", sessionWith("sid", { name: "Original" }));
		sessions.set("sid2", {
			...sessionWith("sid", { name: "New target" }),
			id: "sid2" as SessionSummary["id"],
		});
		const bot = new MockBot();
		let started!: () => void;
		let finish!: () => void;
		const reloadStarted = new Promise<void>((resolve) => (started = resolve));
		const reloadFinished = new Promise<void>((resolve) => (finish = resolve));
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "reload") {
					started();
					await reloadFinished;
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		const reload = bot.update(42, "/reload");
		await reloadStarted;
		await bot.update(42, "/use sid2");
		finish();
		await reload;
		const text = bot.sent.at(-1)?.text ?? "";
		expect(text).toContain("Перезагружена исходная сессия");
		expect(text).toContain(
			"Обычные сообщения направляются в New target · #sid2",
		);
		await adapter.stop();
	});

	it("labels an input sent during an active run as queued rather than started", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "agent_start"));
		await bot.update(42, "queue this input");
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) => text.includes("Input input-1: queued")),
			).toBe(true),
		);
		expect(bot.edited.some(({ text }) => text.includes("В очереди Pi"))).toBe(
			true,
		);
		expect(
			bot.edited.some(({ text }) => text.includes("Pi выполняет ход сессии")),
		).toBe(false);
		await adapter.stop();
	});

	it("reacts to the source message only after Pi accepts the input", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const sourceMessageId = bot.nextMessageId;
		await bot.update(42, "do the task");
		await vi.waitFor(() => expect(bot.reactions).toHaveLength(1));
		expect(bot.reactions).toEqual([
			{
				chatId: 42,
				messageId: sourceMessageId,
				reaction: [{ type: "emoji", emoji: "👀" }],
			},
		]);
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("Input input-1: accepted"),
		);
		await adapter.stop();
	});

	it("deletes activity after Pi reports a handled input complete without an agent_settled event", async () => {
		const bot = new MockBot();
		let emitInput: ((event: HarnessEvent) => void) | undefined;
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "submit") {
					emitInput?.({
						sessionId: request.sessionId,
						kind: "input",
						inputEvent: {
							inputId: "input-1" as never,
							state: "accepted",
						},
					});
					emitInput?.({
						sessionId: request.sessionId,
						kind: "input",
						inputEvent: {
							inputId: "input-1" as never,
							state: "completed",
						},
					});
				}
				return result(request);
			},
		});
		emitInput = emit;
		await bot.update(42, "/use sid");
		await bot.update(42, "Handle this command");
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) => text.startsWith("✅ Ход завершён")),
			).toBe(true),
		);
		expect(bot.sent.some(({ text }) => text.includes("Ход · "))).toBe(true);
		await adapter.stop();
	});

	it("retains an uncertain InputId when later completed inputs exceed the display history", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "Do not resend this");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "uncertain" },
		});
		for (let index = 2; index <= 10; index++)
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: {
					inputId: `input-${index}` as never,
					state: "completed",
				},
			});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(bot.api.deleteMessage).not.toHaveBeenCalled();
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) =>
					text.includes("Ввод input-1: uncertain (повторно не отправлялся)"),
				),
			).toBe(true),
		);
		await adapter.stop();
	});

	it("retains an untracked uncertain input after a large run settles", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "large queued batch");
		emit(harnessEvent("sid", "status", "agent_start"));
		for (let index = 2; index <= 180; index++)
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: {
					inputId: `input-${index}` as never,
					state: "pending",
				},
			});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-180" as never, state: "uncertain" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(bot.api.deleteMessage).not.toHaveBeenCalled();
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) =>
					text.includes("Ввод input-180: uncertain (повторно не отправлялся)"),
				),
			).toBe(true),
		);
		await adapter.stop();
	});

	it("keeps the acceptance reply if Telegram cannot add the eye reaction", async () => {
		const bot = new MockBot();
		bot.setMessageReactionBehavior = async () => {
			throw new Error("reaction API unavailable");
		};
		const journal = vi.spyOn(console, "error").mockImplementation(() => {});
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "do the task");
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("Input input-1: accepted"),
		);
		await vi.waitFor(() => expect(journal).toHaveBeenCalled());
		expect(journal.mock.calls.flat().join(" ")).toContain(
			"Telegram input acceptance reaction failed",
		);
		await adapter.stop();
	});

	it("delivers Claude output through generic settled-turn events", async () => {
		sessions.set("sid", sessionWith("sid", {}));
		const bot = new MockBot();
		const fake = fakeProvider();
		const claude = new ClaudeCodeHarnessAdapter(fake.provider, {
			executable: "claude",
		});
		const instance = await claude.launch({
			sessionId: "sid" as SessionId,
			cwd: "/work",
		});
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "submit") return result(request);
				const submission = instance.send({
					id: "claude-input" as InputId,
					sessionId: request.sessionId,
					text: request.text,
					createdAt: new Date(),
				});
				fake.record({ type: "system", subtype: "init", session_id: "sid" });
				fake.record({
					type: "user",
					isReplay: true,
					message: { role: "user", content: request.text },
				});
				await submission;
				return {
					requestId: request.requestId,
					ok: true,
					value: "claude-input" as InputId,
				};
			},
		});
		const pumping = (async () => {
			for await (const event of instance.events) emit(event);
		})();
		await bot.update(42, "/use sid");
		await bot.update(42, "answer this");
		fake.record({
			type: "user",
			isReplay: true,
			message: { role: "user", content: "answer this" },
		});
		fake.record({
			type: "stream_event",
			event: {
				type: "content_block_delta",
				delta: { type: "text_delta", text: "Claude final answer." },
			},
		});
		fake.record({
			type: "result",
			subtype: "success",
			session_id: "sid",
			is_error: false,
			result: "Claude final answer.",
		});
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("Claude final answer.")),
			).toBe(true),
		);
		fake.finish();
		await pumping;
		await adapter.stop();
	});

	it("does not start Telegram typing for a Claude result that precedes acknowledgement", async () => {
		sessions.set("sid", sessionWith("sid", {}));
		const bot = new MockBot();
		const fake = fakeProvider();
		const instance = await new ClaudeCodeHarnessAdapter(fake.provider, {
			executable: "claude",
		}).launch({ sessionId: "sid" as SessionId, cwd: "/work" });
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "submit") return result(request);
				const sent = instance.send({
					id: "late-ack" as InputId,
					sessionId: request.sessionId,
					text: request.text,
					createdAt: new Date(),
				});
				fake.record({ type: "system", subtype: "init", session_id: "sid" });
				fake.record({
					type: "result",
					subtype: "success",
					session_id: "sid",
					is_error: false,
					result: "done",
				});
				await expect(sent).rejects.toThrow();
				fake.record({
					type: "user",
					isReplay: true,
					message: { role: "user", content: request.text },
				});
				fake.finish();
				return {
					requestId: request.requestId,
					ok: false,
					error: {
						code: "INPUT_UNCERTAIN",
						message: "Claude acknowledgement missing",
					},
				};
			},
		});
		const pumping = (async () => {
			for await (const event of instance.events) emit(event);
		})();
		await bot.update(42, "/use sid");
		await bot.update(42, "answer this");
		await pumping;
		expect(bot.api.sendChatAction).not.toHaveBeenCalled();
		await adapter.stop();
	});

	it("shows context compaction on the turn card and returns to work after it", async () => {
		sessions.set("sid", sessionWith("sid", { name: "Review task" }));
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "Run the requested checks");
		await vi.waitFor(() =>
			expect(bot.sent.at(-1)?.text).toContain("Ход · Отправляю в Pi"),
		);
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "status", "compaction_start"));
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) => text.includes("сжимаю контекст…")),
			).toBe(true),
		);
		const editsBeforeEnd = bot.edited.length;
		emit(harnessEvent("sid", "status", "compaction_end"));
		await vi.waitFor(() =>
			expect(
				bot.edited
					.slice(editsBeforeEnd)
					.some(({ text }) => !text.includes("сжимаю контекст…")),
			).toBe(true),
		);
		expect(
			bot.sent.some(({ text }) => text.includes("Статус сессии изменился")),
		).toBe(false);
		await adapter.stop();
	});

	it("edits one reply card with Pi tool activity, sends the final answer separately, then collapses the card", async () => {
		sessions.set("sid", sessionWith("sid", { name: "Review task" }));
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const sourceMessageId = bot.nextMessageId;
		await bot.update(42, "Run the requested checks");
		await vi.waitFor(() =>
			expect(bot.sent.at(-1)?.text).toContain(
				"Ход · Отправляю в Pi · Review task · #sid",
			),
		);
		const bubbleId = bot.lastMessageId;
		emit(harnessEvent("sid", "status", "agent_start"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: {
				type: "tool_start",
				toolCallId: "tool-1",
				summary: "bash: npm test",
			},
		});
		await vi.waitFor(() =>
			expect(bot.edited.some(({ text }) => text.includes("$ npm test …"))).toBe(
				true,
			),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "tool_end", toolCallId: "tool-1", failed: false },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: {
				type: "tool_start",
				toolCallId: "tool-2",
				summary: "grep: secret token",
			},
		});
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) => text.includes("🔎 secret token …")),
			).toBe(true),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "tool_end", toolCallId: "tool-2", failed: true },
		});
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) => text.includes("🔎 secret token ❌")),
			).toBe(true),
		);
		emit(harnessEvent("sid", "output", "All checks passed."));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) => text.startsWith("✅ Ход завершён")),
			).toBe(true),
		);
		expect(bot.api.sendMessage).toHaveBeenCalledWith(
			42,
			expect.stringContaining("Ход · "),
			expect.objectContaining({
				reply_parameters: { message_id: sourceMessageId },
			}),
			expect.anything(),
		);
		expect(bot.edited.some(({ text }) => text.includes("$ npm test ✓"))).toBe(
			true,
		);
		expect(
			bot.edited.some(({ text }) => text.includes("🔎 secret token ❌")),
		).toBe(true);
		expect(
			bot.edited.some(({ text }) => text.includes("53.3%/145k/272k (auto)")),
		).toBe(true);
		await vi.waitFor(() =>
			expect(
				bot.edited.some(
					({ messageId, text }) =>
						messageId === bubbleId && text.startsWith("✅ Ход завершён"),
				),
			).toBe(true),
		);
		const answer = bot.sent.find(({ text }) =>
			text.includes("All checks passed."),
		);
		expect(answer?.text).toContain("All checks passed.");
		expect(answer?.text).not.toContain("Ход · ");
		await adapter.stop();
	});

	it("updates the local activity timestamp only for semantic tool-state changes", async () => {
		const bot = new MockBot();
		let ticks = 0;
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			activityClock: () => new Date(ticks++ * 1000),
			activityTimeFormatter: (date) => `12:00:0${date.getSeconds()}`,
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "track activity time");
		await vi.waitFor(() =>
			expect(bot.sent.at(-1)?.text).toContain("Обновлено: 12:00:00"),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: {
				type: "tool_start",
				toolCallId: "opaque",
				summary: "bash: test",
			},
		});
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("Обновлено: 12:00:01"),
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("53.3%/145k/272k (auto)"),
		);
		const changedTimestamp = bot.edited
			.at(-1)
			?.text?.match(/Обновлено: (\d{2}:\d{2}:\d{2})/)?.[1];
		expect(changedTimestamp).toBeDefined();
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: {
				type: "tool_start",
				toolCallId: "opaque",
				summary: "bash: test",
			},
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "tool_end", toolCallId: "missing", failed: false },
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(bot.edited.at(-1)?.text).toContain(`Обновлено: ${changedTimestamp}`);
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(bot.edited.at(-1)?.text).toContain(`Обновлено: ${changedTimestamp}`);
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "tool_end", toolCallId: "opaque", failed: false },
		});
		await vi.waitFor(() => {
			const terminalTimestamp = bot.edited
				.at(-1)
				?.text?.match(/Обновлено: (\d{2}:\d{2}:\d{2})/)?.[1];
			expect(terminalTimestamp).not.toBe(changedTimestamp);
		});
		await adapter.stop();
	});

	it("delivers a completed answer after switching away with a one-time session switch action", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "start background answer");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "Finished after switch."));
		emit(harnessEvent("sid", "status", "message_end"));
		await bot.update(42, "/use other");
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("Finished after switch.")),
			).toBe(true),
		);
		const answer = bot.sent.find(({ text }) =>
			text.includes("Finished after switch."),
		);
		expect(answer?.text).toContain("Фоновая сессия");
		expect(answer?.text).toContain("sid");
		expect(
			callbackData(
				bot.sendOptions[bot.sent.indexOf(answer as (typeof bot.sent)[number])],
				"action:select:",
			),
		).toMatch(/^action:select:/);
		await adapter.stop();
	});

	it("delivers mid-run messages only to the submitting chat while its input is active", async () => {
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid");
		await bot.update(42, "long task");
		await vi.waitFor(() =>
			expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(1),
		);
		await bot.update(42, "/use other");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "pending" },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "accepted" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "progress report"));
		emit(harnessEvent("sid", "status", "message_end"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("progress report")),
			).toBe(true),
		);
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		await vi.waitFor(() =>
			expect(
				bot.sent.some(
					({ chatId, text }) =>
						chatId === 42 &&
						text.includes("progress report") &&
						text.startsWith("Фоновая сессия"),
				),
			).toBe(true),
		);
		expect(
			bot.sent.filter(
				({ chatId, text }) => chatId === 43 && text.includes("progress report"),
			),
		).toHaveLength(0);
		await adapter.stop();
	});

	it("attributes only accepted submissions to a turn and retires recipients at settlement", async () => {
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit" && request.text.includes("reject me")
					? {
							requestId: request.requestId,
							ok: false,
							error: { code: "INVALID_INPUT", message: "rejected" },
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid");
		await bot.update(42, "accepted message");
		await vi.waitFor(() =>
			expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(1),
		);
		await bot.update(42, "/use other");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "pending" },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "accepted" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "owned by chat 42"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("owned by chat 42")),
			).toBe(true),
		);
		expect(
			bot.sent.filter(
				({ chatId, text }) =>
					chatId === 43 && text.includes("owned by chat 42"),
			),
		).toHaveLength(0);

		await bot.update(43, "reject me");
		await bot.update(43, "/use other");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "rejected input has no ownership"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(
			bot.sent.some(({ text }) =>
				text.includes("rejected input has no ownership"),
			),
		).toBe(false);
		expect(
			[
				...(
					adapter as unknown as {
						inputAttributions: Map<string, { terminal: boolean }>;
					}
				).inputAttributions.values(),
			].filter((record) => !record.terminal),
		).toHaveLength(0);
		await adapter.stop();
	});

	it("retains run ownership when settlement races an accepted submission reply", async () => {
		let accept!: (value: TransportResult) => void;
		let submitRequest: TransportEvent | undefined;
		const gate = new Promise<TransportResult>((resolve) => (accept = resolve));
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "submit") {
					submitRequest = request;
					return gate;
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		const sending = bot.update(42, "racing accepted input");
		await vi.waitFor(() => expect(submitRequest).toBeDefined());
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "pending" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "answer settled before ack"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await bot.update(42, "/use other");
		if (!submitRequest) throw new Error("missing submit request");
		accept(result(submitRequest));
		await sending;
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "accepted" },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("answer settled before ack")),
			).toBe(true),
		);
		expect(
			bot.sent.find(({ text }) => text.includes("answer settled before ack"))
				?.text,
		).toContain("Фоновая сессия");
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(1);
		await adapter.stop();
	});

	it("attributes uncertain submissions to the active queued turn", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit"
					? {
							requestId: request.requestId,
							ok: false,
							error: {
								code: "UNCERTAIN_INPUT_DELIVERY",
								message: "ack lost",
								inputId: "input-uncertain" as never,
							},
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "agent_start"));
		await bot.update(42, "queued uncertain message");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-uncertain" as never, state: "pending" },
		});
		await bot.update(42, "/use other");
		emit(harnessEvent("sid", "output", "uncertain run answer"));
		emit(harnessEvent("sid", "status", "message_end"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("uncertain run answer")),
			).toBe(true),
		);
		expect(
			bot.sent.find(({ text }) => text.includes("uncertain run answer"))?.text,
		).toContain("Фоновая сессия");
		await adapter.stop();
	});

	it("retires handled and canceled InputIds without inheriting later run output", async () => {
		let submission = 0;
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "submit") return result(request);
				submission++;
				return { ...result(request), value: `input-${submission}` as never };
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "handled without a run");
		for (const state of ["pending", "accepted", "completed"] as const)
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: { inputId: "input-1" as never, state },
			});
		await bot.update(42, "/use other");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "unrelated later run"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await bot.update(42, "/use sid");
		await bot.update(42, "input canceled during its run");
		await bot.update(42, "/use other");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-2" as never, state: "pending" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "canceled run output"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: {
				inputId: "input-2" as never,
				state: "failed",
				detail: "Input canceled",
				failure: { reason: "canceled" },
			},
		});
		const waitForEventQueue = (
			adapter as unknown as {
				waitForEventQueue: (chatId: number) => Promise<boolean>;
			}
		).waitForEventQueue.bind(adapter);
		await waitForEventQueue(42);
		expect(
			bot.sent.some(({ text }) => text.includes("unrelated later run")),
		).toBe(false);
		expect(
			bot.sent.some(({ text }) => text.includes("canceled run output")),
		).toBe(false);
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(2);
		await adapter.stop();
	});

	it("reassociates a steered pending input with the next run after settlement", async () => {
		let submission = 0;
		let releaseSecond!: (value: TransportResult) => void;
		let secondRequest: TransportEvent | undefined;
		const secondGate = new Promise<TransportResult>(
			(resolve) => (releaseSecond = resolve),
		);
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "submit") return result(request);
				submission++;
				if (submission === 2) {
					secondRequest = request;
					return secondGate;
				}
				return { ...result(request), value: "input-first" as never };
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "first run input");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-first" as never, state: "pending" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		await bot.update(43, "/use sid");
		const secondSend = bot.update(43, "held until cancellation settles");
		await vi.waitFor(() => expect(secondRequest).toBeDefined());
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-second" as never, state: "pending" },
		});
		await bot.update(42, "/use other");
		await bot.update(43, "/use other");
		emit(harnessEvent("sid", "output", "preceding run output"));
		emit(harnessEvent("sid", "status", "message_end"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-first" as never, state: "completed" },
		});
		const waitForEventQueue = (
			adapter as unknown as {
				waitForEventQueue: (chatId: number) => Promise<boolean>;
			}
		).waitForEventQueue.bind(adapter);
		await Promise.all([waitForEventQueue(42), waitForEventQueue(43)]);
		if (!secondRequest) throw new Error("missing second submit request");
		const acceptedSecond = result(secondRequest);
		if (!acceptedSecond.ok) throw new Error("second submission was rejected");
		releaseSecond({ ...acceptedSecond, value: "input-second" as never });
		await secondSend;
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "following run output"));
		emit(harnessEvent("sid", "status", "message_end"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-second" as never, state: "completed" },
		});
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("following run output")),
			).toBe(true),
		);
		await Promise.all([waitForEventQueue(42), waitForEventQueue(43)]);
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "unrelated subsequent run"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await Promise.all([waitForEventQueue(42), waitForEventQueue(43)]);
		expect(
			bot.sent.some(({ text }) => text.includes("unrelated subsequent run")),
		).toBe(false);
		expect(
			bot.sent.some(
				({ chatId, text }) =>
					chatId === 42 && text.includes("preceding run output"),
			),
		).toBe(true);
		expect(
			bot.sent.some(
				({ chatId, text }) =>
					chatId === 43 && text.includes("preceding run output"),
			),
		).toBe(false);
		expect(
			bot.sent.some(
				({ chatId, text }) =>
					chatId === 43 && text.includes("following run output"),
			),
		).toBe(true);
		expect(
			bot.sent.some(
				({ chatId, text }) =>
					chatId === 42 && text.includes("following run output"),
			),
		).toBe(false);
		expect(
			bot.sent.find(({ text }) => text.includes("following run output"))?.text,
		).toContain("Фоновая сессия");
		await adapter.stop();
	});

	it("queues input behind bg_wait and bare-cancels the selected session active input without replay", async () => {
		const bot = new MockBot();
		let submitCount = 0;
		const { adapter, requests, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "submit") {
					submitCount++;
					return { ...result(request), value: `input-${submitCount}` as never };
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "active input");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "pending" },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "accepted" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "notification", text: "bg_wait" },
		});
		await bot.update(42, "queued message");
		expect(submitCount).toBe(2);
		await vi.waitFor(() =>
			expect(
				[...bot.sent, ...bot.edited].some(({ text }) =>
					text.includes("queued"),
				),
			).toBe(true),
		);
		await bot.update(42, "/cancel");
		expect(bot.sent.at(-1)?.text).toContain("Запрошена отмена ввода");
		expect(
			requests.filter(({ kind }) => kind === "cancel_current"),
		).toHaveLength(1);
		expect(
			requests.find(({ kind }) => kind === "cancel_current"),
		).toMatchObject({
			sessionId: "sid",
		});
		expect(submitCount).toBe(2);
		await bot.update(42, "new message after cancel");
		expect(submitCount).toBe(3);
		await adapter.stop();
	});

	it("keeps a canceling input on its old run while a later prompt waits for the abort gate", async () => {
		let submitCount = 0;
		let releaseCancel!: (value: TransportResult) => void;
		let releaseNext!: (value: TransportResult) => void;
		let nextRequest: TransportEvent | undefined;
		const cancelGate = new Promise<TransportResult>(
			(resolve) => (releaseCancel = resolve),
		);
		const nextGate = new Promise<TransportResult>(
			(resolve) => (releaseNext = resolve),
		);
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "cancel") return cancelGate;
				if (request.kind !== "submit") return result(request);
				submitCount++;
				if (submitCount === 2) {
					nextRequest = request;
					return nextGate;
				}
				return { ...result(request), value: "cancel-owner" as never };
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "input that will be canceled");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "cancel-owner" as never, state: "pending" },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "cancel-owner" as never, state: "accepted" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		const cancel = bot.update(42, "/cancel cancel-owner");
		await vi.waitFor(() =>
			expect(requests.filter(({ kind }) => kind === "cancel")).toHaveLength(1),
		);
		const next = bot.update(42, "prompt after cancellation");
		await vi.waitFor(() => expect(nextRequest).toBeDefined());
		await bot.update(42, "/use other");
		emit(harnessEvent("sid", "output", "canceled run partial output"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		const canceled = result(
			requests.find(({ kind }) => kind === "cancel") as TransportEvent,
		);
		if (!canceled.ok) throw new Error("cancel fixture was rejected");
		releaseCancel(canceled);
		await cancel;
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: {
				inputId: "cancel-owner" as never,
				state: "failed",
				detail: "Input canceled",
				failure: { reason: "canceled" },
			},
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-after-cancel" as never, state: "pending" },
		});
		if (!nextRequest) throw new Error("missing queued submit request");
		const accepted = result(nextRequest);
		if (!accepted.ok) throw new Error("queued submission was rejected");
		releaseNext({ ...accepted, value: "input-after-cancel" as never });
		await next;
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "post-cancel run answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: {
				inputId: "input-after-cancel" as never,
				state: "completed",
			},
		});
		const waitForEventQueue = (
			adapter as unknown as {
				waitForEventQueue: (chatId: number) => Promise<boolean>;
			}
		).waitForEventQueue.bind(adapter);
		await waitForEventQueue(42);
		expect(
			bot.sent.some(({ text }) => text.includes("canceled run partial output")),
		).toBe(false);
		expect(
			bot.sent.some(({ text }) => text.includes("post-cancel run answer")),
		).toBe(true);
		expect(
			bot.sent.find(({ text }) => text.includes("post-cancel run answer"))
				?.text,
		).toContain("Фоновая сессия");
		await adapter.stop();
	});

	it("reattributes preserved queued input after bare cancellation without leaking canceled-run output", async () => {
		let submitCount = 0;
		let releaseCancel!: (value: TransportResult) => void;
		let cancelRequest: TransportEvent | undefined;
		const cancelGate = new Promise<TransportResult>(
			(resolve) => (releaseCancel = resolve),
		);
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "cancel_current") {
					cancelRequest = request;
					return cancelGate;
				}
				if (request.kind !== "submit") return result(request);
				submitCount++;
				return {
					...result(request),
					value: ["active-a", "queued-b", "continuation-a"][
						submitCount - 1
					] as never,
				};
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid");
		await bot.update(42, "active A input");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "active-a" as never, state: "pending" },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "active-a" as never, state: "accepted" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		await bot.update(43, "queued B input");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "queued-b" as never, state: "pending" },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "queued-b" as never, state: "accepted" },
		});
		emit(harnessEvent("sid", "output", "completed canceled-run answer"));
		emit(harnessEvent("sid", "status", "message_end"));
		const cancel = bot.update(42, "/cancel");
		await vi.waitFor(() => expect(cancelRequest).toBeDefined());
		emit(
			harnessEvent("sid", "output", "canceled-run output must be suppressed"),
		);
		emit(harnessEvent("sid", "status", "agent_settled"));
		const attributions = (
			adapter as unknown as {
				inputAttributions: Map<
					string,
					{ state: string; terminal: boolean; waitingForRun: boolean }
				>;
			}
		).inputAttributions;
		await vi.waitFor(() =>
			expect(attributions.get("queued-b")).toMatchObject({
				state: "accepted",
				terminal: false,
				waitingForRun: true,
			}),
		);
		await bot.update(43, "/use other");
		await bot.update(42, "A continuation");
		if (!cancelRequest) throw new Error("missing current-run cancellation");
		const cancelResult = result(cancelRequest);
		if (!cancelResult.ok) throw new Error("cancel fixture was rejected");
		releaseCancel(cancelResult);
		await cancel;
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: {
				inputId: "active-a" as never,
				state: "failed",
				detail: "Input canceled",
				failure: { reason: "canceled" },
			},
		});
		await vi.waitFor(() =>
			expect(attributions.get("queued-b")).toMatchObject({
				state: "accepted",
				terminal: false,
				waitingForRun: true,
			}),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "continuation-a" as never, state: "pending" },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "continuation-a" as never, state: "accepted" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "follow-on continuation answer"));
		emit(harnessEvent("sid", "status", "message_end"));
		await vi.waitFor(() =>
			expect(
				bot.sent.filter(({ text }) =>
					text.includes("follow-on continuation answer"),
				),
			).toHaveLength(2),
		);
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "queued-b" as never, state: "completed" },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "continuation-a" as never, state: "completed" },
		});
		const waitForEventQueue = (
			adapter as unknown as {
				waitForEventQueue: (chatId: number) => Promise<boolean>;
			}
		).waitForEventQueue.bind(adapter);
		await Promise.all([waitForEventQueue(42), waitForEventQueue(43)]);
		const answerForA = bot.sent.filter(
			(message) =>
				message.chatId === 42 &&
				message.text.includes("follow-on continuation answer"),
		);
		const answerForB = bot.sent.filter(
			(message) =>
				message.chatId === 43 &&
				message.text.includes("follow-on continuation answer"),
		);
		expect(answerForA).toHaveLength(1);
		expect(answerForB).toHaveLength(1);
		expect(answerForB[0]?.text).toContain("Фоновая сессия");
		expect(
			bot.sent.some(({ text }) =>
				text.includes("canceled-run output must be suppressed"),
			),
		).toBe(false);
		expect(
			bot.sent
				.filter(({ text }) => text.includes("completed canceled-run answer"))
				.map(({ chatId }) => chatId),
		).toEqual([42]);
		expect(submitCount).toBe(3);
		expect(
			requests.filter(({ kind }) => kind === "cancel_current"),
		).toHaveLength(1);
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(3);
		await adapter.stop();
	});

	it("bounds input history and reconciles overflow at run settlement", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "process a large queued batch");
		for (let index = 1; index <= 180; index++)
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: {
					inputId: `input-${index}` as never,
					state: "pending",
				},
			});
		emit(harnessEvent("sid", "status", "agent_settled"));
		for (let index = 1; index <= 180; index++)
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: {
					inputId: `input-${index}` as never,
					state: "completed",
				},
			});
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) => text.startsWith("✅ Ход завершён")),
			).toBe(true),
		);
		expect((bot.edited.at(-1)?.text.length ?? 0) < 4096).toBe(true);
		await adapter.stop();
	});

	it("keeps activity tracking for an older session while a chat works in another session", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "first session task");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const firstBubble = bot.lastMessageId;
		await bot.update(42, "/use other");
		await bot.update(42, "second session task");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const secondBubble = bot.lastMessageId;
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: {
				type: "notification",
				text: "first session still active",
			},
		});
		await vi.waitFor(() =>
			expect(
				bot.edited.some(
					({ messageId, text }) =>
						messageId === firstBubble &&
						text.includes("first session still active"),
				),
			).toBe(true),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.edited.some(
					({ messageId, text }) =>
						messageId === firstBubble && text.startsWith("✅ Ход завершён"),
				),
			).toBe(true),
		);
		expect(bot.api.deleteMessage).not.toHaveBeenCalledWith(
			42,
			secondBubble,
			expect.anything(),
		);
		await adapter.stop();
	});

	it("does not retry an activity-bubble send after an uncertain Telegram outcome", async () => {
		const bot = new MockBot();
		const journal = vi.spyOn(console, "error").mockImplementation(() => {});
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.sendMessageBehavior = async () => {
			throw new Error("Telegram send timed out");
		};
		await bot.update(42, "Run this once");
		await vi.waitFor(() => expect(journal).toHaveBeenCalled());
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "notification", text: "still working" },
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(
			bot.api.sendMessage.mock.calls.filter(([, text]) =>
				String(text).includes("Ход · "),
			),
		).toHaveLength(1);
		journal.mockRestore();
		await adapter.stop();
	});

	it("logs a safe diagnostic when final assistant output cannot be delivered", async () => {
		const bot = new MockBot();
		const journal = vi.spyOn(console, "error").mockImplementation(() => {});
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "Run this once");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		bot.sendMessageBehavior = async () => {
			if (
				String(bot.api.sendMessage.mock.calls.at(-1)?.[1]).includes(
					"Visible answer",
				)
			)
				throw new Error("Telegram rejected the message");
		};
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "Visible answer"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("Ответ не удалось доставить"),
		);
		expect(journal.mock.calls.flat().join(" ")).toContain(
			"Telegram message delivery failed",
		);
		expect(journal.mock.calls.flat().join(" ")).toContain(
			"Telegram rejected the message",
		);
		journal.mockRestore();
		await adapter.stop();
	});

	it("does not retry an activity edit after an uncertain Telegram outcome", async () => {
		const bot = new MockBot();
		const journal = vi.spyOn(console, "error").mockImplementation(() => {});
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.editMessageBehavior = async () => {
			throw new Error("Telegram edit timed out");
		};
		await bot.update(42, "Run this once");
		await vi.waitFor(() => expect(journal).toHaveBeenCalled());
		emit(harnessEvent("sid", "status", "agent_start"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		expect(
			bot.api.sendMessage.mock.calls.filter(([, text]) =>
				String(text).includes("Ход · "),
			),
		).toHaveLength(1);
		journal.mockRestore();
		await adapter.stop();
	});

	it("keeps a failed card collapse from resending the final answer", async () => {
		const bot = new MockBot();
		const journal = vi.spyOn(console, "error").mockImplementation(() => {});
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "Run this once");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		bot.editMessageBehavior = async () => {
			throw new Error("Telegram edit timed out");
		};
		emit(harnessEvent("sid", "output", "Only once"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.api.editMessageText.mock.calls.some(([, , text]) =>
					String(text).startsWith("✅ Ход завершён"),
				),
			).toBe(true),
		);
		emit(harnessEvent("sid", "status", "agent_settled"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(
			bot.sent.filter(({ text }) => text.includes("Only once")),
		).toHaveLength(1);
		expect(journal).toHaveBeenCalled();
		journal.mockRestore();
		await adapter.stop();
	});

	it("shows the runtime's safe operation reference in Telegram", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit"
					? {
							requestId: request.requestId,
							ok: false,
							error: {
								code: "OPERATION_FAILED",
								message:
									"Operation failed (ref deadbeef)\n\nError: unsafe <detail> secret-token Authorization: Bearer abc123-private\n    at test.ts:1:1",
							},
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "hello");
		expect(bot.sent.at(-1)?.text).toContain(
			"<pre><code>Operation failed (ref deadbeef)",
		);
		expect(bot.sent.at(-1)?.text).toContain("unsafe &lt;detail&gt;");
		expect(bot.reactions).toEqual([]);
		expect(bot.sent.at(-1)?.text).not.toContain("secret-token");
		expect(bot.sent.at(-1)?.text).not.toContain("abc123-private");
		expect(bot.sent.at(-1)?.text).not.toContain("Bearer");
		expect(bot.sendOptions.at(-1)).toEqual({ parse_mode: "HTML" });
		await adapter.stop();
	});

	it("creates one unpinned panel, browses sessions, selects explicitly, and guards callbacks", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const firstPanelId = bot.lastMessageId;
		expect(firstPanelId).toBeDefined();
		expect(bot.pinned).toEqual([]);
		expect(bot.sent.at(-1)?.text).toContain(
			"✉️ Сообщения → никуда (сессия не выбрана)",
		);
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		expect(panelMessageId).not.toBe(firstPanelId);
		expect(bot.sent.at(-1)?.text).toContain("📌 Панель сессий");
		expect(bot.api.deleteMessage).toHaveBeenCalledWith(
			42,
			firstPanelId,
			expect.anything(),
		);
		expect(bot.api.editMessageText).not.toHaveBeenCalled();
		expect(bot.api.pinChatMessage).not.toHaveBeenCalled();

		await bot.callback(42, "session:next", panelMessageId);
		expect(bot.edited.at(-1)?.text).toContain("Просмотр: #other");
		expect(bot.edited.at(-1)?.text).toContain(
			"✉️ Сообщения → никуда (сессия не выбрана)",
		);
		await bot.callback(42, "session:choose", panelMessageId);
		await bot.update(42, "/model");
		expect(requests.at(-1)).toMatchObject({
			kind: "model_list",
			sessionId: "other",
		});
		await bot.callback(42, "menu:models", panelMessageId);
		expect(bot.edited.at(-1)?.text).toContain("Модель · other");
		await bot.callback(42, "model:select:0", panelMessageId);
		expect(
			requests.some(
				(request) =>
					request.kind === "model_set" && request.sessionId === "other",
			),
		).toBe(true);

		const callsBeforeUnauthorized = requests.length;
		const answersBeforeUnauthorized =
			bot.api.answerCallbackQuery.mock.calls.length;
		await bot.callback(42, "session:prev", panelMessageId, 7);
		expect(requests).toHaveLength(callsBeforeUnauthorized);
		expect(bot.api.answerCallbackQuery).toHaveBeenCalledTimes(
			answersBeforeUnauthorized,
		);
		await bot.callback(42, "session:select:missing", panelMessageId);
		await bot.callback(42, "session:select:bad/id", panelMessageId);
		await bot.callback(42, "session:select:sid", panelMessageId, 42, "group");
		expect(requests).toHaveLength(callsBeforeUnauthorized);
		await adapter.stop();
	});

	it("distinguishes similarly named sessions by short ID and marks selection", async () => {
		sessions.set("sid", sessionWith("sid", { name: "Shared name" }));
		sessions.set("other", sessionWith("other", { name: "Shared name" }));
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/sessions");
		const text = bot.sent.at(-1)?.text ?? "";
		expect(text).toContain("✓ Shared name · #sid · running (работает) · /work");
		expect(text).toContain(
			"Shared name · #other · running (работает) · /other",
		);
		await adapter.stop();
	});

	it("clears the selected label after a successful list omits the session", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		sessions.delete("sid");
		await bot.update(42, "/menu");
		const panelText = bot.edited.at(-1)?.text ?? bot.sent.at(-1)?.text ?? "";
		expect(panelText).toContain("✉️ Сообщения → никуда (сессия не выбрана)");
		expect(panelText).not.toContain("✉️ Сообщения → #sid");
		await bot.update(42, "must not submit to the removed session");
		expect(requests.at(-1)?.kind).not.toBe("submit");
		await adapter.stop();
	});

	it("truncates compact cwd without splitting Unicode code points", async () => {
		sessions.set(
			"sid",
			sessionWith("sid", { cwd: `${"a".repeat(3)}😀${"b".repeat(69)}` }),
		);
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/sessions");
		expect(bot.sent.at(-1)?.text).toContain("😀");
		expect(
			[...(bot.sent.at(-1)?.text ?? "")].some(
				(character) =>
					character.length === 1 &&
					character.charCodeAt(0) >= 0xdc00 &&
					character.charCodeAt(0) <= 0xdfff,
			),
		).toBe(false);
		await adapter.stop();
	});

	it("preserves the selected session after a transient panel list failure", async () => {
		const bot = new MockBot();
		const stateDirectory = await temp();
		let failList = false;
		const { adapter, requests } = await startAdapter(bot, stateDirectory, {
			dispatch: async (request) => {
				if (failList && request.kind === "list") {
					failList = false;
					return {
						requestId: request.requestId,
						ok: false,
						error: {
							code: "INTERNAL_ERROR",
							message: "Temporary list failure",
						},
					};
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		failList = true;
		await bot.update(42, "/menu");
		expect(bot.sent.at(-1)?.text).toContain("Temporary list failure");
		expect(bot.sent.at(-1)?.text).toContain("✉️ Сообщения → #sid");
		await bot.update(42, "still for selected");
		expect(requests.at(-1)).toMatchObject({ kind: "submit", sessionId: "sid" });
		await adapter.stop();
		const restartedBot = new MockBot();
		const restarted = await startAdapter(restartedBot, stateDirectory);
		await restartedBot.update(42, "still selected after restart");
		expect(restarted.requests.at(-1)).toMatchObject({
			kind: "submit",
			sessionId: "sid",
		});
		await restarted.adapter.stop();
	});

	it("targets preview controls independently from the selected session", async () => {
		sessions.set("other", sessionWith("other", { status: "running" }));
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "session:next", panelMessageId);
		const panel = bot.edited.at(-1)?.text ?? "";
		expect(panel).toContain("✉️ Сообщения → #sid");
		expect(panel).toContain("Просмотр: #other");
		await bot.callback(42, "menu:models", panelMessageId);
		expect(requests.at(-1)).toMatchObject({
			kind: "model_list",
			sessionId: "other",
		});
		await bot.callback(42, "model:select:0", panelMessageId);
		expect(
			requests.findLast((request) => request.kind === "model_set"),
		).toMatchObject({ kind: "model_set", sessionId: "other" });
		await bot.callback(42, "menu:efforts", panelMessageId);
		expect(requests.at(-1)).toMatchObject({
			kind: "effort_list",
			sessionId: "other",
		});
		await bot.callback(42, "effort:select:0", panelMessageId);
		expect(
			requests.findLast((request) => request.kind === "effort_set"),
		).toMatchObject({ kind: "effort_set", sessionId: "other" });
		await bot.callback(42, "session:stop:other", panelMessageId);
		expect(bot.edited.at(-1)?.text).toContain("Остановить #other?");
		const stopConfirm = callbackData(
			bot.edited.at(-1)?.options,
			"action:confirm:",
		);
		await bot.callback(42, stopConfirm, panelMessageId);
		expect(
			requests.findLast((request) => request.kind === "stop"),
		).toMatchObject({ kind: "stop", sessionId: "other" });
		await bot.callback(42, "session:delete:other", panelMessageId);
		expect(bot.edited.at(-1)?.text).toContain("Удалить запись #other?");
		const deleteConfirm = callbackData(
			bot.edited.at(-1)?.options,
			"action:confirm:",
		);
		await bot.callback(42, deleteConfirm, panelMessageId);
		expect(
			requests.findLast((request) => request.kind === "delete"),
		).toMatchObject({
			kind: "delete",
			sessionId: "other",
		});
		await bot.update(42, "still selected sid");
		expect(requests.at(-1)).toMatchObject({ kind: "submit", sessionId: "sid" });
		await adapter.stop();
	});

	it("invalidates deleted previews and cached controls across chats", async () => {
		sessions.set("other", sessionWith("other", { status: "stopped" }));
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(43, "/use sid");
		await bot.update(43, "/menu");
		const stalePanelId = bot.lastMessageId;
		await bot.callback(43, "session:next", stalePanelId);
		await bot.callback(43, "menu:models", stalePanelId);
		await bot.callback(43, "menu:efforts", stalePanelId);
		await bot.update(42, "/delete other");
		const afterDeletion = requests.length;
		for (const data of [
			"model:select:0",
			"effort:select:0",
			"session:resume:other",
			"session:stop:other",
			"session:delete:other",
			"action:confirm-delete:other",
		]) {
			await bot.callback(43, data, stalePanelId);
		}
		expect(requests.slice(afterDeletion)).toEqual([]);
		expect(
			requests.some(
				(request) => request.kind === "delete" && request.sessionId === "other",
			),
		).toBe(true);
		await adapter.stop();
	});

	it("shows the exact new-session folder in the creation prompt", async () => {
		const directory = await temp();
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp(), {
			initialCwd: directory,
		});
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		expect(bot.sent.at(-1)?.text).toContain(
			`Новые сессии создаются в: ${directory}`,
		);
		await bot.callback(42, "menu:new", panelMessageId);
		expect(bot.sent.at(-1)?.text).toContain(
			`Новая сессия будет создана в ${directory}`,
		);
		await adapter.stop();
	});

	it("preserves repeated spaces and escapes controls in creation paths", async () => {
		const cwd = "/work/repeated  spaces/line\nbreak\\t\tend";
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			initialCwd: cwd,
		});
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		expect(bot.sent.at(-1)?.text).toContain("repeated  spaces");
		await bot.callback(42, "menu:new", panelMessageId);
		const prompt = bot.sent.at(-1)?.text ?? "";
		expect(prompt).toContain("repeated  spaces");
		expect(prompt).toContain("\\u{000A}");
		expect(prompt).toContain("\\u{0009}");
		expect(prompt).toContain("\\\\t");
		await bot.update(42, "/skip", { replyToMessageId: bot.lastMessageId });
		expect(requests.find((request) => request.kind === "create")).toMatchObject(
			{
				cwd,
			},
		);
		await adapter.stop();
	});

	it("bounds panel and ForceReply text while presenting the full long creation path", async () => {
		const cwd = `/work/${"segment  ".repeat(700)}`;
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp(), {
			initialCwd: cwd,
		});
		await bot.update(42, "/menu");
		expect(bot.sent.at(-1)?.text.length).toBeLessThanOrEqual(4096);
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "menu:new", panelMessageId);
		const pathMessages = bot.sent.slice(1, -1).map((message) => message.text);
		expect(pathMessages.join("")).toContain(cwd);
		expect(bot.sent.every((message) => message.text.length <= 4096)).toBe(true);
		expect(bot.sendOptions.at(-1)).toMatchObject({
			reply_markup: { force_reply: true, selective: true },
		});
		expect(bot.sent.at(-1)?.text.length).toBeLessThanOrEqual(4096);
		await adapter.stop();
	});

	it("presents diagnostic-looking creation path chunks literally and creates the exact cwd", async () => {
		const marker = "Invalid api_key=folder/";
		const cwd = `/${"a".repeat(2999)}${marker}${"x".repeat(1000)}`;
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			initialCwd: cwd,
		});
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "menu:new", panelMessageId);
		const pathChunks = bot.sent
			.map((message) => message.text)
			.filter(
				(text) =>
					text.startsWith("/") || text.startsWith("Invalid api_key=folder"),
			);
		expect(pathChunks[1]).toMatch(/^Invalid api_key=folder/);
		expect(pathChunks.join("")).toBe(cwd);
		await bot.update(42, "/skip", { replyToMessageId: bot.lastMessageId });
		expect(requests.find((request) => request.kind === "create")).toMatchObject(
			{
				cwd,
			},
		);
		await adapter.stop();
	});

	it("caps the folder panel independently and explains how to reach other paths", async () => {
		const directory = await temp();
		for (let index = 0; index < 105; index++) {
			await writeFile(path.join(directory, `a-file-${index}.txt`), "");
			await mkdir(path.join(directory, `z-folder-${index}`));
		}
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp(), {
			initialCwd: directory,
		});
		await bot.update(42, "/menu");
		await bot.callback(42, "menu:folders", bot.lastMessageId);
		expect(bot.edited.at(-1)?.text).toContain(
			"Показаны первые 100 папок из 105",
		);
		expect(bot.edited.at(-1)?.text).toContain("/cd <путь>");
		await adapter.stop();
	});

	it("browses folders and creates a named session in the selected folder", async () => {
		const directory = await temp();
		const childDirectory = path.join(directory, "child folder");
		await mkdir(childDirectory);
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			initialCwd: directory,
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "menu:folders", panelMessageId);
		expect(bot.edited.at(-1)?.text).toContain(directory);
		const folderCallback = callbackData(bot.edited.at(-1)?.options, "folder:");
		expect(folderCallback.length).toBeLessThanOrEqual(64);
		await mkdir(path.join(directory, "a inserted later"));
		await bot.callback(42, folderCallback, panelMessageId);
		expect(bot.edited.at(-1)?.text).toContain(childDirectory);
		await bot.callback(42, folderCallback, panelMessageId);
		expect(bot.edited.at(-1)?.text).toContain("действие устарело");
		expect(bot.edited.at(-1)?.text).not.toContain("Папки\n");
		await bot.update(42, "/inspect");
		expect(requests.at(-1)).toMatchObject({
			kind: "inspect",
			sessionId: "sid",
		});
		expect(bot.sent.at(-1)?.text).toContain("/work");
		await bot.callback(42, "folder:new", panelMessageId);
		expect(bot.sent.at(-1)?.text).toContain(
			`Новая сессия будет создана в ${childDirectory}`,
		);
		const promptMessageId = bot.lastMessageId;
		await bot.update(42, "nested task", { replyToMessageId: promptMessageId });
		expect(requests.find((request) => request.kind === "create")).toMatchObject(
			{
				cwd: childDirectory,
				name: "nested task",
			},
		);
		await adapter.stop();
	});

	it("renames and clears the selected session using the slash command", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/rename other Explicit target");
		expect(requests.at(-1)).toMatchObject({
			kind: "rename",
			sessionId: "other",
			name: "Explicit target",
		});
		await bot.update(42, "/rename A name with spaces");
		expect(requests.at(-1)).toMatchObject({
			kind: "rename",
			sessionId: "sid",
			name: "A name with spaces",
		});
		await bot.update(42, "/rename --clear");
		expect(requests.at(-1)).toMatchObject({ kind: "rename", sessionId: "sid" });
		expect(requests.at(-1)).not.toHaveProperty("name");
		await adapter.stop();
	});

	it("keeps slash resume unselected and offers an explicit Select action", async () => {
		sessions.set("other", {
			...sessionWith("sid", { status: "stopped" }),
			id: "other" as SessionId,
		});
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/resume other");
		const select = callbackData(bot.sendOptions.at(-1), "action:select:");
		const selectMessageId = bot.lastMessageId as number;
		expect(
			requests.findLast((request) => request.kind === "resume"),
		).toMatchObject({
			kind: "resume",
			sessionId: "other",
		});
		expect(bot.sent.at(-1)?.text).toContain("не выбрана");
		expect(bot.sendOptions.at(-1)).toMatchObject({
			reply_markup: {
				inline_keyboard: [
					[
						expect.objectContaining({
							text: "Выбрать",
							callback_data: expect.stringMatching(/^action:select:/),
						}),
					],
				],
			},
		});
		await bot.update(42, "still goes to sid");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({
			kind: "submit",
			sessionId: "sid",
		});
		await bot.callback(42, select, selectMessageId + 1);
		await bot.update(42, "wrong-message callback changed nothing");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({ sessionId: "sid" });
		await bot.callback(42, select, selectMessageId);
		await bot.update(42, "bound Select callback changed target");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({ sessionId: "other" });
		await adapter.stop();
	});

	it("keeps slash resume selection unchanged and omits Select when target already matches", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/resume");
		expect(bot.sent.at(-1)?.text).toContain("Выбор не изменён");
		expect(bot.sent.at(-1)?.text).toContain(
			"обычные сообщения по-прежнему направляются в эту сессию",
		);
		expect(bot.sendOptions.at(-1)).toBeUndefined();
		await bot.update(42, "after selected resume");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({
			kind: "submit",
			sessionId: "sid",
		});
		await adapter.stop();
	});

	it("panel resume fans out only to stored panels previewing the transitioned session", async () => {
		sessions.set("sid", sessionWith("sid", { status: "stopped" }));
		const bot = new MockBot();
		const statusQueries = new Map<string, number>();
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "session_status")
					statusQueries.set(
						request.sessionId,
						(statusQueries.get(request.sessionId) ?? 0) + 1,
					);
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid");
		await bot.update(44, "/use other");
		const previews = (
			adapter as unknown as { previews: Map<number, SessionId> }
		).previews;
		previews.set(42, "sid" as SessionId);
		previews.set(43, "sid" as SessionId);
		previews.set(44, "other" as SessionId);
		await bot.update(42, "/menu");
		const initiatingPanel = bot.lastMessageId as number;
		await bot.update(43, "/menu");
		const otherMatchingPanel = bot.lastMessageId as number;
		await bot.update(44, "/menu");
		const nonmatchingPanel = bot.lastMessageId as number;
		const beforeSid = statusQueries.get("sid") ?? 0;
		const beforeOther = statusQueries.get("other") ?? 0;
		const selection = (
			adapter as unknown as { selected: Map<number, SessionId> }
		).selected;
		const previewSnapshot = [...previews];
		await bot.callback(42, "session:resume:sid", initiatingPanel);
		await vi.waitFor(() =>
			expect(statusQueries.get("sid") ?? 0).toBeGreaterThanOrEqual(
				beforeSid + 2,
			),
		);
		await vi.waitFor(() =>
			expect(
				bot.edited.some((edit) => edit.messageId === otherMatchingPanel),
			).toBe(true),
		);
		expect(statusQueries.get("other") ?? 0).toBe(beforeOther);
		expect(selection.get(42)).toBe("sid");
		expect(selection.get(43)).toBe("sid");
		expect(selection.get(44)).toBe("other");
		expect([...previews]).toEqual(previewSnapshot);
		expect(bot.edited.some((edit) => edit.messageId === nonmatchingPanel)).toBe(
			false,
		);
		await adapter.stop();
	});

	it("confirmed panel stop and delete refresh matching chats but not other previews", async () => {
		sessions.set("other", sessionWith("other", { status: "running" }));
		const bot = new MockBot();
		const statusQueries = new Map<string, number>();
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "session_status")
					statusQueries.set(
						request.sessionId,
						(statusQueries.get(request.sessionId) ?? 0) + 1,
					);
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid");
		await bot.update(44, "/use other");
		await bot.update(42, "/menu");
		const initiatingPanel = bot.lastMessageId as number;
		await bot.update(43, "/menu");
		const otherMatchingPanel = bot.lastMessageId as number;
		await bot.update(44, "/menu");
		const nonmatchingPanel = bot.lastMessageId as number;
		const beforeStop = statusQueries.get("sid") ?? 0;
		await bot.callback(42, "session:stop:sid", initiatingPanel);
		const stop = callbackData(bot.edited.at(-1)?.options, "action:confirm:");
		await bot.callback(42, stop, initiatingPanel);
		await vi.waitFor(() =>
			expect(statusQueries.get("sid") ?? 0).toBeGreaterThanOrEqual(
				beforeStop + 2,
			),
		);
		await vi.waitFor(() =>
			expect(
				bot.edited.some((edit) => edit.messageId === otherMatchingPanel),
			).toBe(true),
		);
		expect(bot.edited.some((edit) => edit.messageId === nonmatchingPanel)).toBe(
			false,
		);

		const editsBeforeDelete = bot.edited.length;
		await bot.callback(42, "session:delete:sid", initiatingPanel);
		const remove = callbackData(bot.edited.at(-1)?.options, "action:confirm:");
		await bot.callback(42, remove, initiatingPanel);
		await vi.waitFor(() =>
			expect(
				bot.edited
					.slice(editsBeforeDelete)
					.some((edit) => edit.messageId === otherMatchingPanel),
			).toBe(true),
		);
		expect(bot.edited.some((edit) => edit.messageId === nonmatchingPanel)).toBe(
			false,
		);
		expect(
			(adapter as unknown as { selected: Map<number, SessionId> }).selected.has(
				43,
			),
		).toBe(false);
		await adapter.stop();
	});

	it("panel Resume distinguishes an already-selected session from a different target", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		sessions.set("sid", sessionWith("sid", { status: "stopped" }));
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId as number;
		await bot.callback(42, "session:resume:sid", panelId);
		expect(bot.sent.at(-1)?.text).toContain(
			"Выбор не изменён; обычные сообщения по-прежнему направляются в эту сессию.",
		);
		expect(bot.sent.at(-1)?.text).not.toContain("not selected");
		sessions.set("sid", sessionWith("sid", { status: "stopped" }));
		await bot.update(42, "/use other");
		await bot.callback(42, "session:resume:sid", panelId);
		expect(bot.sent.at(-1)?.text).toContain(
			"обычные сообщения направляются в #other",
		);
		expect(bot.sent.at(-1)?.text).toContain("не выбрана");
		await adapter.stop();
	});

	it("gates stopped controls and offers chat-scoped resume and select", async () => {
		sessions.set("sid", sessionWith("sid", { status: "stopped" }));
		sessions.set("other", {
			...sessionWith("sid", { status: "running" }),
			id: "other" as SessionId,
		});
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(43, "/use other");
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "menu:models", panelMessageId);
		expect(bot.edited.at(-1)?.text).toContain("Pi is stopped");
		expect(requests.some((request) => request.kind === "model_list")).toBe(
			false,
		);
		await bot.update(42, "/use other");
		await bot.callback(42, "session:resume-select:sid", panelMessageId);
		expect(
			requests.findLast((request) => request.kind === "resume"),
		).toMatchObject({
			kind: "resume",
			sessionId: "sid",
		});
		await bot.update(42, "message routed to resumed session");
		await bot.update(43, "other chat remains selected");
		expect(requests.filter((request) => request.kind === "submit")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ sessionId: "sid" }),
				expect.objectContaining({ sessionId: "other" }),
			]),
		);
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(2);
		await adapter.stop();
	});

	it("offers a one-time stopped-session resume-and-select action after slash stop", async () => {
		const bot = new MockBot();
		const directory = await temp();
		const { adapter, requests } = await startAdapter(bot, directory);
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId as number;
		await bot.update(42, "/use sid");
		await bot.update(42, "/stop");
		const action = callbackData(
			bot.sendOptions.at(-1),
			"action:resume-select:",
		);
		const actionMessageId = bot.lastMessageId as number;
		expect(bot.sent.at(-1)?.text).toContain(
			"Возобновите её кнопкой ниже с выбором",
		);
		await bot.callback(43, action, actionMessageId);
		expect(
			requests.filter((request) => request.kind === "resume"),
		).toHaveLength(0);
		const pinsBeforeAction = bot.pinned.length;
		await bot.callback(42, action, actionMessageId);
		expect(bot.sent.at(-1)?.text).toContain("возобновлена и выбрана");
		expect(bot.edited.at(-1)?.messageId).toBe(panelMessageId);
		expect(bot.pinned).toHaveLength(pinsBeforeAction);
		const stateFile = (await readdir(directory)).find((name) =>
			name.startsWith("telegram-panels-"),
		);
		if (!stateFile) throw new Error("Missing Telegram state file");
		const panelState = await readFile(path.join(directory, stateFile), "utf8");
		expect(panelState).toContain(String(panelMessageId));
		expect(panelState).not.toContain(String(actionMessageId));
		await bot.callback(42, action, actionMessageId);
		expect(
			requests.filter((request) => request.kind === "resume"),
		).toHaveLength(1);
		await bot.update(42, "message goes to resumed target");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({
			kind: "submit",
			sessionId: "sid",
		});
		await adapter.stop();
	});

	it("warns when resume succeeds but saving the new selection fails", async () => {
		const directory = await temp();
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, directory);
		await bot.update(42, "/use other");
		await bot.update(42, "/stop sid");
		const action = callbackData(
			bot.sendOptions.at(-1),
			"action:resume-select:",
		);
		const stateFile = (await readdir(directory)).find((name) =>
			name.startsWith("telegram-panels-"),
		);
		if (!stateFile) throw new Error("Missing Telegram state file");
		const statePath = path.join(directory, stateFile);
		await rm(statePath);
		await mkdir(statePath);
		await writeFile(path.join(statePath, "occupied"), "x");
		await bot.callback(42, action, bot.lastMessageId as number);
		expect(bot.sent.at(-1)?.text).toContain("возобновлена и выбрана");
		expect(bot.sent.at(-1)?.text).toContain(
			"сохранить выбор для следующего запуска не удалось",
		);
		await bot.update(42, "still targets resumed session");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({
			kind: "submit",
			sessionId: "sid",
		});
		await adapter.stop();
	});

	it("offers callback Stop a one-time bound Resume-and-select action", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId as number;
		await bot.callback(42, "menu:sessions", panelId);
		await bot.callback(42, "session:details:sid", panelId);
		await bot.callback(42, "session:stop:sid", panelId);
		const confirm = callbackData(bot.edited.at(-1)?.options, "action:confirm:");
		await bot.callback(42, confirm, panelId);
		const resume = callbackData(
			bot.sendOptions.at(-1),
			"action:resume-select:",
		);
		const actionMessageId = bot.lastMessageId as number;
		await bot.callback(43, resume, actionMessageId);
		await bot.callback(42, resume, actionMessageId);
		expect(bot.sent.at(-1)?.text).toContain("возобновлена и выбрана");
		expect(
			requests.filter((request) => request.kind === "resume"),
		).toHaveLength(1);
		expect(bot.sent.at(-1)?.text).toContain("возобновлена и выбрана");
		await adapter.stop();
	});

	it("does not select or claim success when resume-select resume fails", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: (request) =>
				request.kind === "resume"
					? Promise.resolve({
							requestId: request.requestId,
							ok: false,
							error: { code: "FAILED", message: "resume failed" },
						})
					: Promise.resolve(result(request)),
		});
		await bot.update(42, "/use other");
		await bot.update(42, "/stop sid");
		const action = callbackData(
			bot.sendOptions.at(-1),
			"action:resume-select:",
		);
		await bot.callback(42, action, bot.lastMessageId as number);
		expect(bot.sent.at(-1)?.text).toContain("resume failed");
		expect(bot.sent.at(-1)?.text).toContain("Selection is unchanged");
		expect(bot.sent.at(-1)?.text).not.toContain("resumed and selected");
		await bot.update(42, "still targets other");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({ sessionId: "other" });
		await adapter.stop();
	});

	it("keeps resume-select epoch alive while inspect is in flight", async () => {
		let releaseInspect: ((value: TransportResult) => void) | undefined;
		let deferInspect = false;
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: (request) => {
				if (deferInspect && request.kind === "inspect")
					return new Promise((resolve) => {
						releaseInspect = resolve;
					});
				return Promise.resolve(result(request));
			},
		});
		await bot.update(42, "/use other");
		await bot.update(42, "/stop sid");
		const action = callbackData(
			bot.sendOptions.at(-1),
			"action:resume-select:",
		);
		deferInspect = true;
		const callback = bot.callback(42, action, bot.lastMessageId as number);
		await vi.waitFor(() => expect(releaseInspect).toBeDefined());
		deferInspect = false;
		await bot.update(42, "/resume sid");
		const inspected = sessions.get("sid");
		if (!inspected) throw new Error("Missing session fixture");
		releaseInspect?.({
			requestId: "deferred",
			ok: true,
			value: { ...inspected, status: "stopped" },
		});
		await callback;
		expect(
			requests.filter((request) => request.kind === "resume"),
		).toHaveLength(1);
		await bot.update(42, "selection remains other");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({ sessionId: "other" });
		await adapter.stop();
	});

	it("does not dispatch resume when stop invalidates it while waiting for the inbox lock", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use other");
		await bot.update(42, "/stop sid");
		const action = callbackData(
			bot.sendOptions.at(-1),
			"action:resume-select:",
		);
		const inspectBaseline = requests.filter(
			(request) => request.kind === "inspect",
		).length;
		let releaseLock!: () => void;
		let announceLock!: () => void;
		let announceCallbackQueued!: () => void;
		let lockHeld = false;
		const lockStarted = new Promise<void>(
			(resolve) => (announceLock = resolve),
		);
		const callbackQueued = new Promise<void>(
			(resolve) => (announceCallbackQueued = resolve),
		);
		const lockGate = new Promise<void>((resolve) => (releaseLock = resolve));
		const inbox = (
			adapter as unknown as {
				inbox: {
					withSessionLock: (
						id: SessionId,
						fn: () => Promise<void>,
					) => Promise<void>;
				};
			}
		).inbox;
		const withSessionLock = inbox.withSessionLock.bind(inbox);
		inbox.withSessionLock = (id, operation) => {
			const queued = withSessionLock(id, operation);
			if (lockHeld && id === ("sid" as SessionId)) announceCallbackQueued();
			return queued;
		};
		const heldLock = inbox.withSessionLock("sid" as SessionId, async () => {
			lockHeld = true;
			announceLock();
			await lockGate;
		});
		await lockStarted;
		const callback = bot.callback(42, action, bot.lastMessageId as number);
		await vi.waitFor(() =>
			expect(
				requests.filter((request) => request.kind === "inspect"),
			).toHaveLength(inspectBaseline + 1),
		);
		await callbackQueued;
		expect(
			requests.filter((request) => request.kind === "inspect"),
		).toHaveLength(inspectBaseline + 1);
		await bot.update(42, "/stop sid");
		releaseLock();
		await Promise.all([heldLock, callback]);
		expect(
			requests.filter((request) => request.kind === "resume"),
		).toHaveLength(0);
		await bot.update(42, "still targets other");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({
			sessionId: "other",
		});
		await adapter.stop();
	});

	it("does not dispatch resume if lifecycle state changes while waiting for the inbox lock", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use other");
		await bot.update(42, "/stop sid");
		const action = callbackData(
			bot.sendOptions.at(-1),
			"action:resume-select:",
		);
		const inspectBaseline = requests.filter(
			(request) => request.kind === "inspect",
		).length;
		let releaseLock!: () => void;
		let announceLock!: () => void;
		let announceCallbackQueued!: () => void;
		let lockHeld = false;
		const lockStarted = new Promise<void>(
			(resolve) => (announceLock = resolve),
		);
		const callbackQueued = new Promise<void>(
			(resolve) => (announceCallbackQueued = resolve),
		);
		const lockGate = new Promise<void>((resolve) => (releaseLock = resolve));
		const inbox = (
			adapter as unknown as {
				inbox: {
					withSessionLock: (
						id: SessionId,
						fn: () => Promise<void>,
					) => Promise<void>;
				};
			}
		).inbox;
		const withSessionLock = inbox.withSessionLock.bind(inbox);
		inbox.withSessionLock = (id, operation) => {
			const queued = withSessionLock(id, operation);
			if (lockHeld && id === ("sid" as SessionId)) announceCallbackQueued();
			return queued;
		};
		const heldLock = inbox.withSessionLock("sid" as SessionId, async () => {
			lockHeld = true;
			announceLock();
			await lockGate;
		});
		await lockStarted;
		const callback = bot.callback(42, action, bot.lastMessageId as number);
		await vi.waitFor(() =>
			expect(
				requests.filter((request) => request.kind === "inspect"),
			).toHaveLength(inspectBaseline + 1),
		);
		await callbackQueued;
		expect(
			requests.filter((request) => request.kind === "inspect"),
		).toHaveLength(inspectBaseline + 1);
		const current = sessions.get("sid");
		if (!current) throw new Error("Missing session fixture");
		sessions.set("sid", { ...current, status: "running" });
		releaseLock();
		await Promise.all([heldLock, callback]);
		expect(
			requests.filter((request) => request.kind === "resume"),
		).toHaveLength(0);
		await bot.update(42, "still targets other");
		expect(
			requests.findLast((request) => request.kind === "submit"),
		).toMatchObject({
			sessionId: "other",
		});
		await adapter.stop();
	});

	it("rejects a stopped-session resume action after the session state changes", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/stop");
		const action = callbackData(
			bot.sendOptions.at(-1),
			"action:resume-select:",
		);
		const current = sessions.get("sid");
		if (!current) throw new Error("Missing session fixture");
		sessions.set("sid", { ...current, status: "running" });
		await bot.callback(42, action, bot.lastMessageId as number);
		expect(
			requests.filter((request) => request.kind === "resume"),
		).toHaveLength(0);
		expect(bot.sent.at(-1)?.text).toContain("no longer stopped");
		await adapter.stop();
	});

	it("invalidates stop confirmation across stop and resume", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "menu:sessions", panelMessageId);
		await bot.callback(42, "session:details:sid", panelMessageId);
		await bot.callback(42, "session:stop:sid", panelMessageId);
		const confirm = callbackData(bot.edited.at(-1)?.options, "action:confirm:");
		await bot.update(42, "/stop sid");
		await bot.update(42, "/resume sid");
		const stopsBeforeStaleTap = requests.filter(
			(request) => request.kind === "stop",
		).length;
		await bot.callback(42, confirm, panelMessageId);
		expect(requests.filter((request) => request.kind === "stop")).toHaveLength(
			stopsBeforeStaleTap,
		);
		expect(bot.edited.at(-1)?.text).toContain("устарело");
		await adapter.stop();
	});

	it("requires confirmation before callback stop and delete operations", async () => {
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.waitFor(() => expect(bot.api.sendChatAction).toHaveBeenCalled());
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "menu:sessions", panelMessageId);
		await bot.callback(42, "session:details:sid", panelMessageId);
		await bot.callback(42, "session:stop:sid", panelMessageId);
		expect(requests.some((request) => request.kind === "stop")).toBe(false);
		expect(bot.edited.at(-1)?.text).toContain("Остановить #sid?");
		await bot.callback(42, "action:cancel", panelMessageId);
		await bot.callback(42, "session:details:sid", panelMessageId);
		await bot.callback(42, "session:delete:sid", panelMessageId);
		expect(bot.sent.at(-1)?.text).toContain("not stopped");
		expect(requests.some((request) => request.kind === "delete")).toBe(false);
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
		await bot.callback(42, "session:stop:sid", panelMessageId);
		const stopToken = callbackData(
			bot.edited.at(-1)?.options,
			"action:confirm:",
		);
		await bot.callback(42, stopToken, panelMessageId);
		await bot.callback(42, "session:details:sid", panelMessageId);
		await bot.callback(42, "session:delete:sid", panelMessageId);
		const deleteToken = callbackData(
			bot.edited.at(-1)?.options,
			"action:confirm:",
		);
		await bot.callback(43, deleteToken, panelMessageId);
		expect(requests.some((request) => request.kind === "delete")).toBe(false);
		await bot.callback(42, deleteToken, panelMessageId);
		expect(clearIntervalSpy).toHaveBeenCalled();
		clearIntervalSpy.mockRestore();
		expect(requests.some((request) => request.kind === "delete")).toBe(true);
		const requestsAfterDelete = requests.length;
		await bot.callback(42, deleteToken, panelMessageId);
		await bot.callback(42, "session:details:sid", panelMessageId);
		expect(requests).toHaveLength(requestsAfterDelete);
		await adapter.stop();
	});

	it("does not dispatch a stop when a lifecycle event invalidates an in-flight confirmation", async () => {
		const bot = new MockBot();
		let deferInspect = false;
		let releaseInspect!: () => void;
		let inspectStarted!: () => void;
		const started = new Promise<void>((resolve) => (inspectStarted = resolve));
		const gate = new Promise<void>((resolve) => (releaseInspect = resolve));
		const { adapter, requests, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (deferInspect && request.kind === "inspect") {
					inspectStarted();
					await gate;
				}
				return result(request);
			},
		});
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "menu:sessions", panelMessageId);
		await bot.callback(42, "session:details:sid", panelMessageId);
		await bot.callback(42, "session:stop:sid", panelMessageId);
		const token = callbackData(bot.edited.at(-1)?.options, "action:confirm:");
		deferInspect = true;
		const confirmation = bot.callback(42, token, panelMessageId);
		await started;
		expect(
			(
				adapter as unknown as {
					inFlightConfirmationRefs: Map<SessionId, number>;
				}
			).inFlightConfirmationRefs.get("sid" as SessionId),
		).toBe(1);
		emit(harnessEvent("sid", "status", "agent_start"));
		expect(
			(
				adapter as unknown as { confirmationEpochs: Map<SessionId, number> }
			).confirmationEpochs.has("sid" as SessionId),
		).toBe(true);
		releaseInspect();
		await confirmation;
		expect(requests.some((request) => request.kind === "stop")).toBe(false);
		expect(
			(
				adapter as unknown as { confirmationEpochs: Map<SessionId, number> }
			).confirmationEpochs.has("sid" as SessionId),
		).toBe(false);
		await adapter.stop();
	});

	it("does not dispatch delete when lifecycle invalidates an in-flight confirmation", async () => {
		sessions.set("sid", sessionWith("sid", { status: "stopped" }));
		const bot = new MockBot();
		let deferInspect = false;
		let releaseInspect!: () => void;
		let inspectStarted!: () => void;
		const started = new Promise<void>((resolve) => (inspectStarted = resolve));
		const gate = new Promise<void>((resolve) => (releaseInspect = resolve));
		const { adapter, requests, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (deferInspect && request.kind === "inspect") {
					inspectStarted();
					await gate;
				}
				return result(request);
			},
		});
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "menu:sessions", panelMessageId);
		await bot.callback(42, "session:details:sid", panelMessageId);
		await bot.callback(42, "session:delete:sid", panelMessageId);
		const token = callbackData(bot.edited.at(-1)?.options, "action:confirm:");
		deferInspect = true;
		const confirmation = bot.callback(42, token, panelMessageId);
		await started;
		emit(harnessEvent("sid", "status", "harness_restarting"));
		releaseInspect();
		await confirmation;
		expect(requests.some((request) => request.kind === "delete")).toBe(false);
		await adapter.stop();
	});

	it("retires volatile turn and confirmation state during lifecycle churn", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		for (let index = 0; index < 200; index++) {
			emit(harnessEvent(`churn-${index}`, "status", "agent_start"));
			emit(harnessEvent(`churn-${index}`, "status", "agent_settled"));
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(
			(adapter as unknown as { confirmationEpochs: Map<SessionId, number> })
				.confirmationEpochs.size,
		).toBe(0);
		expect(
			(adapter as unknown as { turnBuffers: Map<SessionId, unknown> })
				.turnBuffers.size,
		).toBe(0);
		expect(
			(adapter as unknown as { inputAttributions: Map<string, unknown> })
				.inputAttributions.size,
		).toBe(0);
		await adapter.stop();
	});

	it("discards a slow main list query when a newer folder view renders", async () => {
		const bot = new MockBot();
		let releaseList!: () => void;
		let enteredList!: () => void;
		const entered = new Promise<void>((resolve) => {
			enteredList = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			releaseList = resolve;
		});
		let delayNextList = false;
		const directory = await temp();
		await mkdir(path.join(directory, "child"));
		const { adapter } = await startAdapter(bot, directory, {
			initialCwd: directory,
			dispatch: async (request) => {
				if (delayNextList && request.kind === "list") {
					delayNextList = false;
					enteredList();
					await gate;
				}
				return result(request);
			},
		});
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId;
		delayNextList = true;
		const oldMain = bot.update(42, "/menu");
		await entered;
		await bot.callback(42, "menu:folders", panelId);
		releaseList();
		await oldMain;
		expect(bot.edited.at(-1)?.text).toContain("Папки");
		await adapter.stop();
	});

	it("reconciles a successful superseded edit before rendering a reverted view", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		sessions.set("sid", sessionWith("sid", { name: "Original panel name" }));
		await bot.update(42, "/menu");
		const originalText = bot.sent.at(-1)?.text;
		if (!originalText) throw new Error("Initial panel was not sent");

		let releaseEdit!: () => void;
		let enteredEdit!: () => void;
		const entered = new Promise<void>((resolve) => (enteredEdit = resolve));
		const gate = new Promise<void>((resolve) => (releaseEdit = resolve));
		bot.api.editMessageText.mockImplementationOnce(async (...args) => {
			enteredEdit();
			await gate;
			bot.edited.push({
				chatId: args[0],
				messageId: args[1],
				text: args[2],
				options: args[3],
			});
			return { message_id: args[1] };
		});
		sessions.set("sid", sessionWith("sid", { name: "Temporary panel name" }));
		const obsolete = refreshPanel(adapter);
		await entered;
		sessions.set("sid", sessionWith("sid", { name: "Original panel name" }));
		const priorIntent = (
			adapter as unknown as {
				panelIntents: { current(chatId: number): number };
			}
		).panelIntents.current(42);
		const newest = (
			adapter as unknown as {
				renderPanel(chatId: number, sender: number): Promise<void>;
			}
		).renderPanel(42, 42);
		await vi.waitFor(() =>
			expect(
				(
					adapter as unknown as {
						panelIntents: { current(chatId: number): number };
					}
				).panelIntents.current(42),
			).toBeGreaterThan(priorIntent),
		);
		releaseEdit();
		await Promise.all([obsolete, newest]);

		expect(bot.api.editMessageText).toHaveBeenCalledTimes(2);
		expect(bot.edited.at(-1)?.text).toBe(originalText);
		await adapter.stop();
	});

	it("retains a successful replacement sent after its intent is invalidated", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		sessions.set("sid", sessionWith("sid", { name: "Original panel name" }));
		await bot.update(42, "/menu");
		const originalText = bot.sent.at(-1)?.text;
		if (!originalText) throw new Error("Initial panel was not sent");
		const pinCount = bot.pinned.length;
		let releaseSend!: () => void;
		let enteredSend!: () => void;
		const entered = new Promise<void>((resolve) => (enteredSend = resolve));
		const gate = new Promise<void>((resolve) => (releaseSend = resolve));
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("panel missing"), {
				description: "Bad Request: message to edit not found",
			}),
		);
		bot.api.sendMessage.mockImplementationOnce(async (...args) => {
			enteredSend();
			await gate;
			const message_id = 700;
			bot.sent.push({ chatId: args[0], text: args[1], message_id });
			bot.sendOptions.push(args[2]);
			return { message_id };
		});
		sessions.set("sid", sessionWith("sid", { name: "Temporary panel name" }));
		const obsolete = refreshPanel(adapter);
		await entered;
		sessions.set("sid", sessionWith("sid", { name: "Original panel name" }));
		const priorIntent = (
			adapter as unknown as {
				panelIntents: { current(chatId: number): number };
			}
		).panelIntents.current(42);
		const newest = (
			adapter as unknown as {
				renderPanel(chatId: number, sender: number): Promise<void>;
			}
		).renderPanel(42, 42);
		await vi.waitFor(() =>
			expect(
				(
					adapter as unknown as {
						panelIntents: { current(chatId: number): number };
					}
				).panelIntents.current(42),
			).toBeGreaterThan(priorIntent),
		);
		releaseSend();
		await Promise.all([obsolete, newest]);

		expect(bot.api.sendMessage).toHaveBeenCalledTimes(2);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(2);
		expect(bot.edited.at(-1)).toMatchObject({
			messageId: 700,
			text: originalText,
		});
		expect(bot.pinned).toHaveLength(pinCount);
		await adapter.stop();
	});

	it("keeps held restored startup refresh from replacing newer folder navigation", async () => {
		const directory = await temp();
		await mkdir(path.join(directory, "child"));
		const firstBot = new MockBot();
		const first = await startAdapter(firstBot, directory, {
			initialCwd: directory,
		});
		await firstBot.update(42, "/menu");
		await first.adapter.stop();

		const bot = new MockBot();
		let activeEdits = 0;
		let maximumActiveEdits = 0;
		let releaseStartupEdit!: () => void;
		let enteredStartupEdit!: () => void;
		const entered = new Promise<void>(
			(resolve) => (enteredStartupEdit = resolve),
		);
		const gate = new Promise<void>((resolve) => (releaseStartupEdit = resolve));
		const edit = bot.api.editMessageText.getMockImplementation();
		if (!edit) throw new Error("Missing edit API mock");
		bot.api.editMessageText.mockImplementation(async (...args) => {
			activeEdits += 1;
			maximumActiveEdits = Math.max(maximumActiveEdits, activeEdits);
			try {
				if (activeEdits === 1) {
					enteredStartupEdit();
					await gate;
				}
				return await edit(...args);
			} finally {
				activeEdits -= 1;
			}
		});
		let listener: ((event: HarnessEvent) => unknown) | undefined;
		const adapter = new TelegramTransportAdapter({
			token: "secret-token",
			allowedUserIds: [42],
			stateDirectory: directory,
			initialCwd: directory,
			botFactory: () => bot as never,
		});
		const started = adapter.start(
			async (request) => result(request),
			(subscribe) => {
				listener = subscribe;
				return () => (listener = undefined);
			},
			async () => [...sessions.values()],
		);
		await vi.waitFor(() => expect(bot.startOptions).toBeDefined());
		bot.ready();
		await entered;
		sessions.set("sid", sessionWith("sid", { name: "Newest startup race" }));
		listener?.(harnessEvent("sid", "status", "agent_start"));
		const priorIntent = (
			adapter as unknown as {
				panelIntents: { current(chatId: number): number };
			}
		).panelIntents.current(42);
		const folderNavigation = bot.callback(
			42,
			"menu:folders",
			bot.lastMessageId,
		);
		await vi.waitFor(() =>
			expect(
				(
					adapter as unknown as {
						panelIntents: { current(chatId: number): number };
					}
				).panelIntents.current(42),
			).toBeGreaterThan(priorIntent),
		);
		releaseStartupEdit();
		await Promise.all([started, folderNavigation]);

		expect(maximumActiveEdits).toBe(1);
		expect(bot.edited.at(-1)?.text).toContain("Папки");
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toContain("Newest startup race");
		await adapter.stop();
	});

	it("does not replace a panel after a delayed not-found edit is superseded", async () => {
		const bot = new MockBot();
		const directory = await temp();
		await mkdir(path.join(directory, "child"));
		const { adapter } = await startAdapter(bot, directory, {
			initialCwd: directory,
		});
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId;
		await bot.callback(42, "menu:folders", panelId);
		let releaseEdit!: () => void;
		let enteredEdit!: () => void;
		const entered = new Promise<void>((resolve) => {
			enteredEdit = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			releaseEdit = resolve;
		});
		bot.api.editMessageText.mockImplementationOnce(async () => {
			enteredEdit();
			await gate;
			throw Object.assign(new Error("panel missing"), {
				description: "Bad Request: message to edit not found",
			});
		});
		const oldRefresh = refreshPanel(adapter);
		await entered;
		const newerView = bot.callback(42, "menu:folders", panelId);
		releaseEdit();
		await Promise.all([oldRefresh, newerView]);
		expect(
			bot.api.sendMessage.mock.calls.filter(([, text]) =>
				String(text).includes("📌 Панель сессий"),
			),
		).toHaveLength(1);
		expect(bot.edited.at(-1)?.text).toContain("Папки");
		await adapter.stop();
	});

	it("does not create a replacement when the stored panel ID changes during edit", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const panelIds = (
			adapter as unknown as { panelMessageIds: Map<number, number> }
		).panelMessageIds;
		const panelId = panelIds.get(42);
		if (panelId === undefined) throw new Error("Panel ID missing");
		sessions.set("sid", sessionWith("sid", { name: "changed before edit" }));
		let releaseEdit!: () => void;
		let enteredEdit!: () => void;
		const entered = new Promise<void>((resolve) => {
			enteredEdit = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			releaseEdit = resolve;
		});
		bot.api.editMessageText.mockImplementationOnce(async () => {
			enteredEdit();
			await gate;
			throw Object.assign(new Error("panel missing"), {
				description: "Bad Request: message to edit not found",
			});
		});
		const refresh = refreshPanel(adapter);
		await entered;
		panelIds.set(42, panelId + 100);
		releaseEdit();
		await refresh;
		expect(
			bot.api.sendMessage.mock.calls.filter(([, text]) =>
				String(text).includes("📌 Панель сессий"),
			),
		).toHaveLength(1);
		await adapter.stop();
	});

	it("retries transient panel edit failures silently and never resends after an uncertain edit", async () => {
		const bot = new MockBot();
		const delays: number[] = [];
		const { adapter } = await startAdapter(bot, await temp(), {
			panelSleep: async (milliseconds) => {
				delays.push(milliseconds);
			},
		});
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId;
		const sendsAfterCreate = bot.api.sendMessage.mock.calls.length;
		sessions.set("sid", sessionWith("sid", { name: "changed once" }));
		bot.api.editMessageText.mockRejectedValueOnce(new Error("deadline"));
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.messageId).toBe(panelId);
		expect(bot.edited.at(-1)?.text).toContain("changed once");
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(sendsAfterCreate);

		sessions.set("sid", sessionWith("sid", { name: "rate limited" }));
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Too Many Requests"), {
				error_code: 429,
				description: "Too Many Requests: retry after 3",
				parameters: { retry_after: 3 },
			}),
		);
		await refreshPanel(adapter);
		expect(delays).toContain(3000);
		expect(bot.edited.at(-1)?.text).toContain("rate limited");

		sessions.set("sid", sessionWith("sid", { name: "network down" }));
		const editsBefore = bot.api.editMessageText.mock.calls.length;
		bot.api.editMessageText
			.mockRejectedValueOnce(new Error("deadline"))
			.mockRejectedValueOnce(new Error("deadline"))
			.mockRejectedValueOnce(new Error("deadline"));
		await refreshPanel(adapter);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(editsBefore + 3);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(sendsAfterCreate);
		expect(
			bot.sent.some(({ text }) => text.includes("Telegram отклонил")),
		).toBe(false);
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toContain("network down");
		expect(bot.edited.at(-1)?.text).not.toContain("обновление не удалось");
		expect(JSON.stringify(bot.edited.at(-1)?.options)).not.toContain(
			"panel:refresh",
		);
		await adapter.stop();
	});

	it("retries 5xx edits, skips over-long rate limits, and never deduplicates after a superseded failed edit", async () => {
		const bot = new MockBot();
		let onSleep: (() => void) | undefined;
		const delays: number[] = [];
		const { adapter } = await startAdapter(bot, await temp(), {
			panelSleep: async (milliseconds) => {
				delays.push(milliseconds);
				onSleep?.();
			},
		});
		await bot.update(42, "/menu");
		sessions.set("sid", sessionWith("sid", { name: "server error" }));
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Bad Gateway"), {
				error_code: 502,
				description: "Bad Gateway",
			}),
		);
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toContain("server error");

		sessions.set("sid", sessionWith("sid", { name: "long limit" }));
		const editsBefore = bot.api.editMessageText.mock.calls.length;
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Too Many Requests"), {
				error_code: 429,
				description: "Too Many Requests: retry after 60",
				parameters: { retry_after: 60 },
			}),
		);
		await refreshPanel(adapter);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(editsBefore + 1);
		expect(delays).not.toContain(60_000);
		await refreshPanel(adapter);
		expect(bot.edited.at(-1)?.text).toContain("long limit");

		const panel = adapter as unknown as {
			updatePanel(
				chatId: number,
				text: string,
				markup: unknown,
			): Promise<boolean>;
			panelIntents: { begin(chatId: number): number };
		};
		expect(await panel.updatePanel(42, "published text", undefined)).toBe(true);
		let editFailed = false;
		bot.api.editMessageText.mockImplementationOnce(async () => {
			editFailed = true;
			throw new Error("deadline");
		});
		onSleep = () => {
			if (!editFailed) return;
			onSleep = undefined;
			panel.panelIntents.begin(42);
		};
		expect(await panel.updatePanel(42, "landed maybe", undefined)).toBe(false);
		const beforeRepaint = bot.api.editMessageText.mock.calls.length;
		await panel.updatePanel(42, "published text", undefined);
		expect(bot.api.editMessageText.mock.calls.length).toBe(beforeRepaint + 1);
		await adapter.stop();
	});

	it("publishes a render built during a retry sleep without a failure warning", async () => {
		const bot = new MockBot();
		let concurrent: Promise<void> | undefined;
		let editFailed = false;
		const { adapter } = await startAdapter(bot, await temp(), {
			panelSleep: async () => {
				if (editFailed && !concurrent) concurrent = refreshPanel(adapter);
			},
		});
		await bot.update(42, "/menu");
		sessions.set("sid", sessionWith("sid", { name: "glitch once" }));
		bot.api.editMessageText.mockImplementationOnce(async () => {
			editFailed = true;
			throw new Error("deadline");
		});
		await refreshPanel(adapter);
		await concurrent;
		await refreshPanel(adapter);
		const published = bot.edited.filter(({ text }) =>
			text.includes("glitch once"),
		);
		expect(published.length).toBeGreaterThan(0);
		for (const { text, options } of published) {
			expect(text).not.toContain("обновление не удалось");
			expect(JSON.stringify(options)).not.toContain("panel:refresh");
		}
		await adapter.stop();
	});

	it("does not re-adopt a replaced panel when its old buttons are tapped", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const oldPanel = bot.lastMessageId as number;
		sessions.set("sid", sessionWith("sid", { name: "frozen" }));
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Telegram rejected edit"), {
				error_code: 400,
				description: "Bad Request: message can't be edited",
			}),
		);
		await refreshPanel(adapter);
		const newPanel = bot.lastMessageId as number;
		expect(newPanel).not.toBe(oldPanel);
		const sends = bot.api.sendMessage.mock.calls.length;
		const pins = bot.api.pinChatMessage.mock.calls.length;
		await bot.callback(42, "session:next", oldPanel);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(sends);
		expect(bot.api.pinChatMessage).toHaveBeenCalledTimes(pins);
		expect(
			(
				adapter as unknown as { panelMessageIds: Map<number, number> }
			).panelMessageIds.get(42),
		).toBe(newPanel);
		expect(bot.api.answerCallbackQuery).toHaveBeenLastCalledWith(
			"callback-id",
			{ text: "Эта панель устарела. Нажмите «📋 Панель» для актуальной." },
			expect.anything(),
		);
		await adapter.stop();
	});

	it("keeps the stale notice for other definite edit rejections instead of replacing the panel", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const sendsAfterCreate = bot.api.sendMessage.mock.calls.length;
		sessions.set("sid", sessionWith("sid", { name: "bad markup" }));
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Telegram rejected edit"), {
				error_code: 400,
				description: "Bad Request: BUTTON_DATA_INVALID",
			}),
		);
		await refreshPanel(adapter);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(sendsAfterCreate + 1);
		expect(bot.sent.at(-1)?.text).toContain("Telegram отклонил");
		expect(bot.api.pinChatMessage).not.toHaveBeenCalled();
		await adapter.stop();
	});

	it("publishes a fresh pinned panel when Telegram definitively rejects editing the old one", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const sendsAfterCreate = bot.api.sendMessage.mock.calls.length;
		for (const description of [
			"Bad Request: message to edit not found",
			"Bad Request: message can't be edited",
		]) {
			sessions.set("sid", sessionWith("sid", { name: description }));
			bot.api.editMessageText.mockRejectedValueOnce(
				Object.assign(new Error("Telegram rejected edit"), {
					error_code: 400,
					description,
				}),
			);
			await refreshPanel(adapter);
		}
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(sendsAfterCreate + 2);
		expect(bot.api.pinChatMessage).not.toHaveBeenCalled();
		expect(bot.api.unpinChatMessage).toHaveBeenCalledOnce();
		expect(
			bot.sent.some(({ text }) => text.includes("Telegram отклонил")),
		).toBe(false);
		await bot.update(42, "/sessions");
		expect(bot.sent.at(-1)?.text).toContain("#sid");
		await adapter.stop();
	});

	it("refreshes a stale panel from its notice without adopting or repinning the notice", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const panelId = (
			adapter as unknown as { panelMessageIds: Map<number, number> }
		).panelMessageIds.get(42);
		const pinCount = bot.pinned.length;
		sessions.set("sid", sessionWith("sid", { name: "changed before failure" }));
		const rejected = (description: string) =>
			Object.assign(new Error("Telegram rejected"), {
				error_code: 400,
				description,
			});
		bot.api.editMessageText.mockRejectedValueOnce(
			rejected("Bad Request: message can't be edited"),
		);
		bot.api.sendMessage.mockRejectedValueOnce(
			rejected("Bad Request: not enough rights to send text messages"),
		);
		await refreshPanel(adapter);
		const noticeId = bot.lastMessageId;
		expect(bot.sent.at(-1)?.text).toContain("Telegram отклонил");
		expect(noticeId).not.toBe(panelId);
		const sentBeforeRefresh = bot.api.sendMessage.mock.calls.length;
		await bot.callback(42, "panel:refresh", noticeId);
		expect(bot.edited.at(-1)?.messageId).toBe(panelId);
		expect(bot.pinned).toHaveLength(pinCount);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(sentBeforeRefresh);
		expect(JSON.stringify(bot.edited.at(-1)?.options)).not.toContain(
			"panel:refresh",
		);
		await adapter.stop();
	});

	it("rebinds folder intents before publishing a replacement panel keyboard", async () => {
		const bot = new MockBot();
		const directory = await temp();
		await mkdir(path.join(directory, "child"));
		const { adapter } = await startAdapter(bot, directory, {
			initialCwd: directory,
		});
		await bot.update(42, "/menu");
		const originalId = bot.lastMessageId;
		await bot.callback(42, "menu:folders", originalId);
		const staleFolder = callbackData(bot.edited.at(-1)?.options, "folder:");
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("edit target gone"), {
				description: "Bad Request: message to edit not found",
			}),
		);
		await bot.callback(42, "menu:folders", originalId);
		const replacementId = bot.lastMessageId;
		const replacementToken = callbackData(
			bot.edited.at(-1)?.options,
			"folder:",
		);
		expect(replacementId).not.toBe(originalId);
		expect(bot.sendOptions.at(-1)).not.toHaveProperty("reply_markup");
		await bot.callback(42, replacementToken, replacementId);
		expect(bot.edited.at(-1)?.text).toContain("Папки");
		await bot.callback(42, staleFolder, originalId);
		expect(bot.api.answerCallbackQuery).toHaveBeenLastCalledWith(
			"callback-id",
			{ text: "Эта панель устарела. Нажмите «📋 Панель» для актуальной." },
			expect.anything(),
		);
		expect(
			(
				adapter as unknown as { panelMessageIds: Map<number, number> }
			).panelMessageIds.get(42),
		).toBe(replacementId);
		await adapter.stop();
	});

	it("keeps a replacement panel reference when keyboard publication fails", async () => {
		const bot = new MockBot();
		const directory = await temp();
		await mkdir(path.join(directory, "child"));
		const { adapter } = await startAdapter(bot, directory, {
			initialCwd: directory,
		});
		await bot.update(42, "/menu");
		const originalId = bot.lastMessageId;
		bot.api.editMessageText
			.mockRejectedValueOnce(
				Object.assign(new Error("edit target gone"), {
					description: "Bad Request: message to edit not found",
				}),
			)
			.mockRejectedValueOnce(new Error("keyboard publication timed out"));
		await bot.callback(42, "menu:folders", originalId);
		const replacementId = bot.lastMessageId;
		const sendsAfterReplacement = bot.api.sendMessage.mock.calls.length;
		expect(replacementId).not.toBe(originalId);
		const publicationAttempt = bot.api.editMessageText.mock.calls.find(
			([, messageId]) => messageId === replacementId,
		);
		expect(publicationAttempt).toBeDefined();
		const unpublishedFolderToken = callbackData(
			publicationAttempt?.[3],
			"folder:",
		);
		await refreshPanel(adapter);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(sendsAfterReplacement);
		expect(bot.api.editMessageText).toHaveBeenLastCalledWith(
			42,
			replacementId,
			expect.any(String),
			expect.any(Object),
			expect.any(AbortSignal),
		);

		await bot.callback(42, unpublishedFolderToken, replacementId);
		expect(bot.edited.at(-1)?.text).toContain("устарело");
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(sendsAfterReplacement);
		await adapter.stop();
	});

	it("rebinds confirmation intents to a replacement panel before keyboard publication", async () => {
		sessions.set("sid", sessionWith("sid", { status: "stopped" }));
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const originalId = bot.lastMessageId;
		await bot.callback(42, "menu:sessions", originalId);
		await bot.callback(42, "session:details:sid", originalId);
		await bot.callback(42, "session:delete:sid", originalId);
		const staleConfirmation = callbackData(
			bot.edited.at(-1)?.options,
			"action:confirm:",
		);
		await bot.callback(42, "action:cancel", originalId);
		await bot.callback(42, "session:details:sid", originalId);
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("edit target gone"), {
				description: "Bad Request: message to edit not found",
			}),
		);
		await bot.callback(42, "session:delete:sid", originalId);
		const replacementId = bot.lastMessageId;
		const replacementToken = callbackData(
			bot.edited.at(-1)?.options,
			"action:confirm:",
		);
		expect(replacementId).not.toBe(originalId);
		expect(bot.sendOptions.at(-1)).not.toHaveProperty("reply_markup");
		await bot.callback(42, replacementToken, replacementId);
		expect(requests.some((request) => request.kind === "delete")).toBe(true);
		const actions = requests.filter(
			(request) => request.kind === "delete",
		).length;
		await bot.callback(42, staleConfirmation, originalId);
		expect(
			requests.filter((request) => request.kind === "delete"),
		).toHaveLength(actions);
		await adapter.stop();
	});

	it("reuses the saved panel message after a transport restart", async () => {
		const directory = await temp();
		const firstBot = new MockBot();
		const first = await startAdapter(firstBot, directory);
		await firstBot.update(42, "/menu");
		const panelMessageId = firstBot.lastMessageId;
		expect(panelMessageId).toBeDefined();
		await first.adapter.stop();

		const secondBot = new MockBot();
		secondBot.nextMessageId = 2000;
		const second = await startAdapter(secondBot, directory);
		// Startup restores the saved panel in place.
		expect(secondBot.edited[0]?.messageId).toBe(panelMessageId);
		const editsBeforeMenu = secondBot.edited.length;
		await secondBot.update(42, "/menu");
		const bottomPanel = secondBot.lastMessageId;
		expect(bottomPanel).not.toBe(panelMessageId);
		expect(secondBot.sent.at(-1)?.text).toContain("📌 Панель сессий");
		expect(
			secondBot.edited
				.slice(editsBeforeMenu)
				.some(({ messageId }) => messageId === panelMessageId),
		).toBe(false);
		expect(secondBot.api.deleteMessage).toHaveBeenCalledWith(
			42,
			panelMessageId,
			expect.anything(),
		);
		expect(
			(await TelegramPanelStore.open(directory, "secret-token")).get(42),
		).toBe(bottomPanel);
		expect(secondBot.pinned).toHaveLength(0);
		await second.adapter.stop();
	});

	it("restores each chat's selected stopped session after a transport restart", async () => {
		const directory = await temp();
		const sessionCwd = await temp();
		const sid = sessions.get("sid");
		if (!sid) throw new Error("Missing session fixture");
		sessions.set("sid", { ...sid, cwd: sessionCwd });
		const fetchFile = stubFileDownload();
		const firstBot = new MockBot();
		const first = await startAdapter(firstBot, directory);
		await firstBot.update(42, "/use sid");
		await firstBot.update(42, "/menu");
		await firstBot.update(43, "/use other");
		await first.adapter.stop();

		const sidAfterStop = sessions.get("sid");
		const other = sessions.get("other");
		if (!sidAfterStop || !other) throw new Error("Missing session fixture");
		sessions.set("sid", { ...sidAfterStop, status: "stopped" });
		sessions.set("other", { ...other, status: "stopped" });

		const secondBot = new MockBot();
		const second = await startAdapter(secondBot, directory);
		expect(secondBot.edited.at(-1)?.text).toContain(
			"проверяется после перезапуска",
		);
		expect(second.requests).toEqual([]);
		await secondBot.update(42, "/use");
		expect(secondBot.sent.at(-1)?.text).toContain("Выбрана");
		expect(secondBot.sent.at(-1)?.text).toContain(
			"Новое сообщение возобновит её",
		);
		await secondBot.update(42, "continue sid");
		await secondBot.update(43, "continue other");
		await secondBot.updatePhoto(42, "describe image");
		await secondBot.updateDocument(42, { caption: "review document" });
		expect(
			second.requests.filter((request) => request.kind === "submit"),
		).toMatchObject([
			{ kind: "submit", sessionId: "sid", text: "continue sid" },
			{ kind: "submit", sessionId: "other", text: "continue other" },
			{
				kind: "submit",
				sessionId: "sid",
				text: expect.stringContaining("describe image"),
			},
			{
				kind: "submit",
				sessionId: "sid",
				text: expect.stringContaining("review document"),
			},
		]);
		expect(fetchFile).toHaveBeenCalledTimes(2);
		await second.adapter.stop();
	});

	it("reports an unresumable selected session without creating a replacement", async () => {
		const stopped = sessions.get("sid");
		if (!stopped) throw new Error("Missing session fixture");
		sessions.set("sid", { ...stopped, status: "stopped" });
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit"
					? {
							requestId: request.requestId,
							ok: false,
							error: {
								code: "SESSION_NOT_RESUMABLE",
								message: "Session cannot be resumed",
							},
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "new work");
		expect(requests.map(({ kind }) => kind)).toEqual(["inspect", "submit"]);
		expect(bot.sent.at(-1)?.text).toContain("This message was not submitted");
		expect(bot.sent.at(-1)?.text).toContain("did not create a replacement");
		expect(bot.sent.at(-1)?.text).toContain("/sessions or /menu");
		expect(bot.reactions).toEqual([]);
		await adapter.stop();
	});

	it("reports an unavailable saved Pi session without resending or creating a replacement", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit"
					? {
							requestId: request.requestId,
							ok: false,
							error: {
								code: "SESSION_NOT_FOUND",
								message: "Session was not found",
							},
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "do not replay this text");
		expect(requests.map(({ kind }) => kind)).toEqual([
			"inspect",
			"submit",
			"inspect",
		]);
		expect(bot.sent.at(-1)?.text).toContain("no live Pi process is attached");
		expect(bot.sent.at(-1)?.text).toContain("This message was not sent");
		expect(bot.sent.at(-1)?.text).toContain("/menu");
		expect(bot.sent.at(-1)?.text).toContain("do not replay this text");
		expect(bot.reactions).toEqual([]);
		await adapter.stop();
	});

	it("clears stale saved selections and guides the chat to choose a session", async () => {
		const directory = await temp();
		const store = await TelegramPanelStore.open(directory, "secret-token");
		await store.setSelected(42, "deleted-session");
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, directory);
		await bot.update(42, "do not submit");
		expect(requests.some((request) => request.kind === "submit")).toBe(false);
		expect(bot.sent.at(-1)?.text).toContain("/sessions");
		expect(bot.sent.at(-1)?.text).toContain("/menu");
		expect(
			(await TelegramPanelStore.open(directory, "secret-token")).getSelected(
				42,
			),
		).toBeUndefined();
		await adapter.stop();
	});

	it("persists selection clearing after stop and deletion", async () => {
		sessions.set("other", {
			...sessionWith("sid", { status: "stopped" }),
			id: "other" as SessionId,
		});
		const directory = await temp();
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, directory);
		await bot.update(42, "/use sid");
		await bot.update(43, "/use other");
		await bot.update(42, "/stop");
		await bot.update(43, "/delete other");
		await adapter.stop();
		const store = await TelegramPanelStore.open(directory, "secret-token");
		expect(store.getSelected(42)).toBeUndefined();
		expect(store.getSelected(43)).toBeUndefined();
	});

	it("makes bare /use explain how to select a session when none is remembered", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use");
		expect(requests).toEqual([]);
		expect(bot.sent.at(-1)?.text).toContain("/sessions");
		expect(bot.sent.at(-1)?.text).toContain("/menu");
		expect(bot.sent.at(-1)?.text).not.toContain("Invalid command");
		await adapter.stop();
	});

	it("routes correlated text and media replies safely across selected sessions", async () => {
		const fetchFile = stubFileDownload();
		const bot = new MockBot();
		const cwd = await temp();
		const otherCwd = await temp();
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd,
			name: `session ${"Name this session (harnessd name prompt):"} label`,
		});
		sessions.set("other", {
			...(sessions.get("other") as SessionSummary),
			cwd: otherCwd,
		});
		const { adapter, requests, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "create a reply target");
		await vi.waitFor(() =>
			expect(bot.sent.some(({ text }) => text.includes("Ход · "))).toBe(true),
		);
		const sourceId = bot.sent.find(({ text }) =>
			text.includes("Ход · "),
		)?.message_id;
		expect(sourceId).toBeDefined();
		await bot.updateDocument(42, {
			replyToMessageId: sourceId,
			replyToMessageText:
				"assistant output includes Name this session (harnessd name prompt): inline",
		});
		await vi.waitFor(() =>
			expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(2),
		);
		expect(
			requests.filter(({ kind }) => kind === "submit").at(-1),
		).toMatchObject({ sessionId: "sid" });
		await bot.update(42, "text reply stays on source", {
			replyToMessageId: sourceId,
			replyToMessageText:
				"assistant output includes Name this session (harnessd name prompt): inline",
		});
		expect(
			requests.filter(({ kind }) => kind === "submit").at(-1),
		).toMatchObject({ sessionId: "sid" });

		await bot.update(42, "/use other");
		await bot.update(42, "text reply routes directly to source", {
			replyToMessageId: sourceId,
		});
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(4);
		expect(
			requests.filter(({ kind }) => kind === "submit").at(-1),
		).toMatchObject({
			sessionId: "sid",
		});
		await bot.update(42, "/use other");
		fetchFile.mockClear();

		await bot.updatePhoto(42, undefined, 42, sourceId);
		await vi.waitFor(() => expect(fetchFile).toHaveBeenCalledTimes(1));
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(5);
		expect(
			requests.filter(({ kind }) => kind === "submit").at(-1),
		).toMatchObject({
			sessionId: "sid",
		});

		await bot.updateDocument(42, { replyToMessageId: 999999 });
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(5);
		const unknownReply = bot.sent.at(-1);
		const selectedTarget = callbackData(
			bot.sendOptions.at(-1),
			"reply:",
		).replace(/:[sx]$/, ":c");
		await bot.callback(42, selectedTarget, unknownReply?.message_id);
		await vi.waitFor(() =>
			expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(6),
		);
		expect(
			requests.filter(({ kind }) => kind === "submit").at(-1),
		).toMatchObject({ sessionId: "other" });
		emit(harnessEvent("other", "status", "agent_settled"));
		await adapter.stop();
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: "/work",
		});
		sessions.set("other", {
			...(sessions.get("other") as SessionSummary),
			cwd: "/other",
		});
	});

	it("does not mistake a marker inside actual assistant output for a stale name prompt", async () => {
		stubFileDownload();
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "kick off a turn");
		emit(
			harnessEvent(
				"sid",
				"output",
				"Assistant says Name this session (harnessd name prompt): inline.",
			),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) =>
					text.includes(
						"Assistant says Name this session (harnessd name prompt): inline.",
					),
				),
			).toBe(true),
		);
		const output = bot.sent.find(({ text }) =>
			text.includes(
				"Assistant says Name this session (harnessd name prompt): inline.",
			),
		);
		expect(output).toBeDefined();
		await bot.update(42, "text reply", {
			replyToMessageId: output?.message_id,
			replyToMessageText: output?.text,
		});
		await vi.waitFor(() =>
			expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(2),
		);
		await adapter.stop();
	});

	it("routes ordinary output beginning with a prompt marker after restart for text and media", async () => {
		const fetchFile = stubFileDownload();
		const bot = new MockBot();
		const stateDirectory = await temp();
		const sessionCwd = await temp();
		const previousSession = sessions.get("sid");
		sessions.set("sid", {
			...(previousSession as SessionSummary),
			cwd: sessionCwd,
		});
		const first = await startAdapter(bot, stateDirectory);
		await bot.update(42, "/use sid");
		const outputText =
			"Name this session (harnessd name prompt):\nordinary assistant second line";
		first.emit(harnessEvent("sid", "output", outputText));
		first.emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(bot.sent.some(({ text }) => text.startsWith(outputText))).toBe(
				true,
			),
		);
		const output = bot.sent.find(({ text }) => text.startsWith(outputText));
		expect(output).toBeDefined();
		await first.adapter.stop();

		const restartedBot = new MockBot();
		const restarted = await startAdapter(restartedBot, stateDirectory);
		await restartedBot.update(42, "reply to own message", {
			replyToMessageId: output?.message_id,
			replyToMessageText: output?.text,
			replySenderIsBot: false,
		});
		await vi.waitFor(() =>
			expect(
				restarted.requests.filter(({ kind }) => kind === "submit"),
			).toMatchObject([{ sessionId: "sid", text: "reply to own message" }]),
		);
		expect(restartedBot.sent.at(-1)?.text).not.toContain(
			"Источник ответа неизвестен",
		);
		const submitsBeforeSpoof = restarted.requests.filter(
			({ kind }) => kind === "submit",
		).length;
		await restartedBot.update(42, "spoofed bot text", {
			replyToMessageId: output?.message_id,
			replyToMessageText: output?.text,
			replySenderId: 998,
		});
		expect(
			restarted.requests.filter(({ kind }) => kind === "submit"),
		).toHaveLength(submitsBeforeSpoof);
		expect(restartedBot.sent.at(-1)?.text).toContain(
			"Источник ответа неизвестен",
		);
		await restartedBot.update(42, "text after restart", {
			replyToMessageId: output?.message_id,
			replyToMessageText: output?.text,
		});
		await restartedBot.updateDocument(42, {
			replyToMessageId: output?.message_id,
			replyToMessageText: output?.text,
		});
		await vi.waitFor(() => expect(fetchFile).toHaveBeenCalledTimes(1));
		expect(
			restarted.requests.filter(({ kind }) => kind === "submit"),
		).toMatchObject([
			{ sessionId: "sid", text: "reply to own message" },
			{ sessionId: "sid", text: "text after restart" },
			{ sessionId: "sid", text: expect.stringContaining("inbox") },
		]);
		expect(restartedBot.sent.at(-1)?.text).not.toContain(
			"name prompt has expired",
		);
		await restarted.adapter.stop();
		if (previousSession) sessions.set("sid", previousSession);
	});

	it.each([undefined, "Named session"])(
		"routes %s multipart assistant footers after restart",
		async (name) => {
			const previous = sessions.get("sid");
			if (!previous) throw new Error("missing session fixture");
			sessions.set("sid", {
				...previous,
				...(name ? { name } : { name: undefined }),
			});
			const stateDirectory = await temp();
			const firstBot = new MockBot();
			const first = await startAdapter(firstBot, stateDirectory);
			await firstBot.update(42, "/use sid");
			first.emit(harnessEvent("sid", "status", "agent_start"));
			first.emit(
				harnessEvent("sid", "output", `Large answer ${"x".repeat(10_000)}`),
			);
			first.emit(harnessEvent("sid", "status", "agent_settled"));
			await vi.waitFor(() =>
				expect(firstBot.sent.some(({ text }) => / · 1\/\d+$/.test(text))).toBe(
					true,
				),
			);
			const part = firstBot.sent.find(({ text }) => / · 1\/\d+$/.test(text));
			expect(part).toBeDefined();
			await first.adapter.stop();

			const restartedBot = new MockBot();
			const restarted = await startAdapter(restartedBot, stateDirectory);
			await restartedBot.update(42, "reply to first part", {
				replyToMessageId: part?.message_id,
				replyToMessageText: part?.text,
			});
			expect(
				restarted.requests.filter(({ kind }) => kind === "submit"),
			).toHaveLength(1);
			await restarted.adapter.stop();
			sessions.set("sid", previous);
		},
	);

	it.each([
		{ oldName: "Previous name", currentName: "Renamed session" },
		{ oldName: undefined, currentName: "Named after reply" },
	])(
		"routes historical footer after name changes from $oldName",
		async ({ oldName, currentName }) => {
			const previous = sessions.get("sid");
			if (!previous) throw new Error("missing session fixture");
			sessions.set("sid", {
				...previous,
				...(oldName ? { name: oldName } : { name: undefined }),
			});
			const stateDirectory = await temp();
			const firstBot = new MockBot();
			const first = await startAdapter(firstBot, stateDirectory);
			await firstBot.update(42, "/use sid");
			first.emit(harnessEvent("sid", "status", "agent_start"));
			first.emit(harnessEvent("sid", "output", "historical name answer"));
			first.emit(harnessEvent("sid", "status", "agent_settled"));
			await vi.waitFor(() =>
				expect(
					firstBot.sent.some(({ text }) =>
						text.includes("historical name answer"),
					),
				).toBe(true),
			);
			const answer = firstBot.sent.find(({ text }) =>
				text.includes("historical name answer"),
			);
			await first.adapter.stop();
			sessions.set("sid", { ...previous, name: currentName });
			const restartedBot = new MockBot();
			const restarted = await startAdapter(restartedBot, stateDirectory);
			await restartedBot.update(42, "reply to old generated footer", {
				replyToMessageId: answer?.message_id,
				replyToMessageText: answer?.text,
			});
			expect(
				restarted.requests.filter(({ kind }) => kind === "submit"),
			).toHaveLength(1);
			if (oldName && answer?.text) {
				await restartedBot.update(42, "reject malformed historical name", {
					replyToMessageId: answer.message_id,
					replyToMessageText: answer.text.replace(
						oldName,
						"Previous\u0085name",
					),
				});
				expect(
					restarted.requests.filter(({ kind }) => kind === "submit"),
				).toHaveLength(1);
			}
			await restarted.adapter.stop();
			sessions.set("sid", previous);
		},
	);

	it("rejects restarted text and media replies to the generated long-path create prompt", async () => {
		const cwd = `/workspace/${"long".repeat(1100)}`;
		const stateDirectory = await temp();
		const fetchFile = stubFileDownload();
		const firstBot = new MockBot();
		const first = await startAdapter(firstBot, stateDirectory, {
			initialCwd: cwd,
		});
		await firstBot.update(42, "/menu");
		await firstBot.callback(42, "menu:new", firstBot.lastMessageId);
		const promptId = firstBot.lastForceReplyMessageId;
		const prompt = firstBot.sent.find(
			({ message_id }) => message_id === promptId,
		);
		expect(cwd.length).toBeGreaterThan(4096);
		expect(prompt?.text).toBe(
			"Назовите сессию (запрос имени harnessd):\nТочная папка указана в предыдущих сообщениях. Ответьте названием. Ниже есть кнопки «Создать без имени» и «Отмена».",
		);
		await first.adapter.stop();

		const restartedBot = new MockBot();
		const restarted = await startAdapter(restartedBot, stateDirectory);
		await restartedBot.update(42, "stale text", {
			replyToMessageId: promptId,
			replyToMessageText: prompt?.text,
		});
		await restartedBot.updateDocument(42, {
			replyToMessageId: promptId,
			replyToMessageText: prompt?.text,
		});
		expect(restarted.requests.some(({ kind }) => kind === "submit")).toBe(
			false,
		);
		expect(fetchFile).not.toHaveBeenCalled();
		expect(
			restartedBot.sent.some(({ text }) =>
				text.includes("Запрос имени устарел"),
			),
		).toBe(true);
		await restarted.adapter.stop();
	});

	it.each([
		{ label: "unnamed", name: undefined },
		{ label: "named", name: "A named session" },
	])(
		"rejects restarted replies to generated $label rename prompts",
		async ({ name }) => {
			for (const [cwdCase, cwd] of [
				["Unicode separators", `/workspace\u2028subdir\u2029end`],
				["long fallback", `/workspace/${"long".repeat(1000)}`],
			] as const) {
				const fetchFile = stubFileDownload();
				const stateDirectory = await temp();
				const previousSession = sessions.get("sid");
				sessions.set("sid", sessionWith("sid", { cwd, name }));
				const firstBot = new MockBot();
				const first = await startAdapter(firstBot, stateDirectory);
				await firstBot.update(42, "/use sid");
				await firstBot.update(42, "/menu");
				await firstBot.callback(
					42,
					"session:rename:sid",
					firstBot.lastMessageId,
				);
				const promptId = firstBot.lastForceReplyMessageId;
				const prompt = firstBot.sent.find(
					({ message_id }) => message_id === promptId,
				);
				const label = name ? `${name} · #sid` : "#sid";
				expect(prompt?.text).toContain(`Переименовать ${label} (#sid)`);
				if (cwdCase === "long fallback")
					expect(prompt?.text).toContain(
						"точной папке из предыдущих сообщений",
					);
				else expect(prompt?.text).toContain(cwd);
				await first.adapter.stop();

				const restartedBot = new MockBot();
				const restarted = await startAdapter(restartedBot, stateDirectory);
				await restartedBot.update(42, "stale text", {
					replyToMessageId: promptId,
					replyToMessageText: prompt?.text,
				});
				await restartedBot.updateDocument(42, {
					replyToMessageId: promptId,
					replyToMessageText: prompt?.text,
				});
				expect(restarted.requests.some(({ kind }) => kind === "submit")).toBe(
					false,
				);
				expect(fetchFile).not.toHaveBeenCalled();
				expect(
					restartedBot.sent.some(({ text }) =>
						text.includes("Запрос имени устарел"),
					),
				).toBe(true);
				await restarted.adapter.stop();
				if (previousSession) sessions.set("sid", previousSession);
			}
		},
	);

	it.each([
		{
			label: "create exact path",
			body: "New session will be created in /work/project. Reply with a name. Create unnamed and Cancel buttons are below.",
		},
		{
			label: "create multipart fallback",
			body: "The exact folder is shown in the preceding messages. Reply with a name. Create unnamed and Cancel buttons are below.",
		},
		{
			label: "unnamed rename exact path",
			body: "Rename #sid (#sid) in /work/project. Reply with a name; use Cancel below.",
		},
		{
			label: "named rename exact path",
			body: "Rename A named session · #sid (#sid) in /work/project. Reply with a name; use Cancel below.",
		},
		{
			label: "named rename multipart fallback",
			body: "Rename A named session · #sid (#sid) in the exact folder shown in the preceding messages. Reply with a name; use Cancel below.",
		},
	])(
		"rejects stale text and media for legacy English $label prompts after restart",
		async ({ body }) => {
			const fetchFile = stubFileDownload();
			const bot = new MockBot();
			const { adapter, requests } = await startAdapter(bot, await temp());
			await bot.update(42, "/use sid");
			const envelope = `Name this session (harnessd name prompt):\n${body}`;
			await bot.update(42, "stale name", {
				replyToMessageId: 9876,
				replyToMessageText: envelope,
			});
			await bot.updateDocument(42, {
				replyToMessageId: 9876,
				replyToMessageText: envelope,
			});
			expect(fetchFile).not.toHaveBeenCalled();
			expect(
				requests.some(({ kind }) =>
					["submit", "create", "rename"].includes(kind),
				),
			).toBe(false);
			expect(bot.sent.at(-2)?.text).toBe(
				"Запрос имени устарел. Начните действие заново.",
			);
			expect(bot.sent.at(-1)?.text).toBe(
				"Запрос имени устарел или требует текстового ответа; вложение не отправлено.",
			);
			expect(
				bot.sent.some(({ text }) => text.includes("Выберите, куда отправить")),
			).toBe(false);
			await adapter.stop();
		},
	);

	it("supersedes one name prompt per chat, expires stale media, and restores no prompt after restart", async () => {
		stubFileDownload();
		const bot = new MockBot();
		const stateDirectory = await temp();
		const { adapter, requests } = await startAdapter(bot, stateDirectory);
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId;
		await bot.callback(42, "menu:new", panelId);
		const firstPrompt = bot.lastForceReplyMessageId;
		await bot.callback(42, "menu:new", panelId);
		const currentPrompt = bot.lastForceReplyMessageId;
		expect(currentPrompt).not.toBe(firstPrompt);
		await bot.update(42, "stale name", {
			replyToMessageId: firstPrompt,
			replyToMessageText:
				"Name this session (harnessd name prompt):\nNew session will be created in /work. Reply with a name. Create unnamed and Cancel buttons are below.",
		});
		await bot.updateDocument(42, {
			replyToMessageId: firstPrompt,
			replyToMessageText:
				"Name this session (harnessd name prompt):\nNew session will be created in /work. Reply with a name. Create unnamed and Cancel buttons are below.",
		});
		expect(
			requests.some(({ kind }) => kind === "submit" || kind === "create"),
		).toBe(false);
		await bot.update(42, "current name", { replyToMessageId: currentPrompt });
		expect(requests.some(({ kind }) => kind === "create")).toBe(true);
		await adapter.stop();

		const restartedBot = new MockBot();
		const restarted = await startAdapter(restartedBot, stateDirectory);
		await restartedBot.update(42, "reply to expired prompt", {
			replyToMessageId: currentPrompt,
			replyToMessageText:
				"Name this session (harnessd name prompt):\nNew session will be created in /work. Reply with a name. Create unnamed and Cancel buttons are below.",
		});
		expect(restarted.requests.some(({ kind }) => kind === "submit")).toBe(
			false,
		);
		await restarted.adapter.stop();
	});

	it("keeps naming prompts isolated between authorized chats", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const panel42 = bot.lastMessageId;
		await bot.update(43, "/menu");
		const panel43 = bot.lastMessageId;
		await bot.callback(42, "menu:new", panel42);
		const prompt42 = bot.lastForceReplyMessageId;
		await bot.callback(43, "menu:new", panel43);
		const prompt43 = bot.lastForceReplyMessageId;
		await bot.update(43, "chat forty-three", { replyToMessageId: prompt43 });
		await bot.update(42, "chat forty-two", { replyToMessageId: prompt42 });
		expect(requests.filter(({ kind }) => kind === "create")).toMatchObject([
			{ kind: "create", name: "chat forty-three" },
			{ kind: "create", name: "chat forty-two" },
		]);
		await adapter.stop();
	});

	it("reissues invalid name flows and provides unnamed and cancel buttons", async () => {
		const bot = new MockBot();
		let rejectFirstName = true;
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "create" && request.name && rejectFirstName) {
					rejectFirstName = false;
					return {
						requestId: request.requestId,
						ok: false,
						error: { code: "VALIDATION", message: "Name is too long" },
					};
				}
				return result(request);
			},
		});
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId;
		await bot.callback(42, "menu:new", panelId);
		const firstPrompt = bot.lastForceReplyMessageId;
		await bot.update(42, "invalid name", { replyToMessageId: firstPrompt });
		const retryPrompt = bot.lastForceReplyMessageId;
		expect(retryPrompt).not.toBe(firstPrompt);
		await bot.update(42, "corrected name", { replyToMessageId: retryPrompt });
		expect(requests.filter(({ kind }) => kind === "create")).toHaveLength(2);

		await bot.callback(42, "menu:new", panelId);
		const unnamedChoice = callbackData(bot.sendOptions.at(-2), "name:unnamed");
		const unnamedChoiceId = bot.sent.at(-2)?.message_id;
		await bot.callback(42, unnamedChoice, unnamedChoiceId);
		const unnamedRequest = requests
			.filter(({ kind }) => kind === "create")
			.at(-1);
		expect(unnamedRequest).toMatchObject({ kind: "create", cwd: "/work" });
		expect(unnamedRequest).not.toHaveProperty("name");
		await bot.callback(42, "menu:new", panelId);
		const cancelData = callbackData(bot.sendOptions.at(-2), "name:cancel");
		const cancelId = bot.sent.at(-2)?.message_id;
		const creates = requests.filter(({ kind }) => kind === "create").length;
		await bot.callback(42, cancelData, cancelId);
		expect(requests.filter(({ kind }) => kind === "create")).toHaveLength(
			creates,
		);
		await adapter.stop();
	});

	it("bounds exact control-heavy rename paths on initial and invalid-name retry prompts", async () => {
		const cwd = `/${"\n".repeat(700)}`;
		const presentedCwd = `/${"\\u{000A}".repeat(700)}`;
		const targetName = "Exact rename target";
		sessions.set("sid", sessionWith("sid", { cwd, name: targetName }));
		const bot = new MockBot();
		let rejectFirstRename = true;
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "rename" && request.name && rejectFirstRename) {
					rejectFirstRename = false;
					return {
						requestId: request.requestId,
						ok: false,
						error: { code: "VALIDATION", message: "Invalid name" },
					};
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		await bot.callback(42, "session:rename:sid");
		const firstPrompt = bot.lastForceReplyMessageId;
		const firstMessages = bot.sent.map(({ text }) => text);
		expect(firstMessages.every((text) => text.length <= 4096)).toBe(true);
		const firstForceReply = bot.sent.find(
			({ message_id }) => message_id === firstPrompt,
		)?.text;
		expect(firstForceReply).toContain(`${targetName} · #sid`);
		expect(firstForceReply).toContain("#sid");
		const firstPathChunks = firstMessages.filter((text) =>
			text.includes("\\u{000A}"),
		);
		expect(firstPathChunks.length).toBeGreaterThan(1);
		expect(firstPathChunks.join("")).toBe(presentedCwd);
		await bot.update(42, "invalid name", { replyToMessageId: firstPrompt });
		const retryPrompt = bot.lastForceReplyMessageId;
		expect(retryPrompt).not.toBe(firstPrompt);
		const retryMessages = bot.sent
			.slice(firstMessages.length)
			.map(({ text }) => text);
		expect(retryMessages.every((text) => text.length <= 4096)).toBe(true);
		const retryForceReply = bot.sent.at(-1)?.text;
		expect(retryForceReply).toContain(`${targetName} · #sid`);
		expect(retryForceReply).toContain("#sid");
		const retryPathChunks = retryMessages.filter((text) =>
			text.includes("\\u{000A}"),
		);
		expect(retryPathChunks.length).toBeGreaterThan(1);
		expect(retryPathChunks.join("")).toBe(presentedCwd);
		expect(bot.sendOptions.at(-1)).toMatchObject({
			reply_markup: { force_reply: true, selective: true },
		});
		await bot.update(42, "valid name", { replyToMessageId: retryPrompt });
		expect(requests.filter(({ kind }) => kind === "rename")).toMatchObject([
			{ sessionId: "sid", name: "invalid name" },
			{ sessionId: "sid", name: "valid name" },
		]);
		await adapter.stop();
	});

	it("uses ForceReply to create named sessions and consumes only replies to its prompt", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		await bot.callback(42, "menu:new");
		const promptMessageId = bot.lastMessageId;
		expect(bot.sendOptions.at(-1)).toMatchObject({
			reply_markup: { force_reply: true },
		});
		await bot.update(42, "A named task", { replyToMessageId: promptMessageId });
		expect(requests.find((request) => request.kind === "create")).toMatchObject(
			{
				kind: "create",
				name: "A named task",
				cwd: "/work",
			},
		);
		expect(requests.some((request) => request.kind === "submit")).toBe(false);
		await bot.update(42, "stale prompt response", { replyToMessageId: 999999 });
		expect(requests.some((request) => request.kind === "submit")).toBe(false);
		const unknownSourceChoice = bot.sent.at(-1);
		const targetChoice = callbackData(bot.sendOptions.at(-1), "reply:").replace(
			/:[sx]$/,
			":c",
		);
		await bot.callback(42, targetChoice, unknownSourceChoice?.message_id);
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(1);
		await bot.update(42, "old name reply", {
			replyToMessageId: 999998,
			replyToMessageText:
				"Name this session (harnessd name prompt):\nNew session will be created in /work. Reply with a name. Create unnamed and Cancel buttons are below.",
		});
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(1);
		await adapter.stop();
	});

	it("rechecks confirmed-current media selection after inspection before saving", async () => {
		stubFileDownload();
		const previousSession = sessions.get("sid");
		if (!previousSession) throw new Error("missing session fixture");
		sessions.set("sid", { ...previousSession, cwd: await temp() });
		let releaseInspect!: () => void;
		let signalInspect!: () => void;
		let deferInspect = false;
		const inspectGate = new Promise<void>(
			(resolve) => (releaseInspect = resolve),
		);
		const inspectStarted = new Promise<void>(
			(resolve) => (signalInspect = resolve),
		);
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (
					deferInspect &&
					request.kind === "inspect" &&
					request.sessionId === "sid"
				) {
					signalInspect();
					await inspectGate;
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		deferInspect = true;
		const upload = bot.updateDocument(42);
		await inspectStarted;
		await bot.update(42, "/use other");
		releaseInspect();
		await upload;
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(0);
		const inbox = (adapter as unknown as { inbox: { rootDirectory: string } })
			.inbox;
		await expect(
			readdir(path.join(inbox.rootDirectory, "sid")),
		).rejects.toThrow();
		await adapter.stop();
		if (previousSession) sessions.set("sid", previousSession);
	});

	it("removes a just-saved attachment if current selection changes during save", async () => {
		stubFileDownload();
		const previousSession = sessions.get("sid");
		if (!previousSession) throw new Error("missing session fixture");
		sessions.set("sid", { ...previousSession, cwd: await temp() });
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const inbox = (
			adapter as unknown as {
				inbox: {
					rootDirectory: string;
					saveUnderLock: (
						id: SessionId,
						name: string,
						data: Buffer,
						removeExpired: boolean,
						workspacePath: string,
					) => Promise<{ path: string }>;
				};
			}
		).inbox;
		let savedDuringUpload = false;
		const save = inbox.saveUnderLock.bind(inbox);
		inbox.saveUnderLock = async (
			id,
			name,
			data,
			removeExpired,
			workspacePath,
		) => {
			const saved = await save(id, name, data, removeExpired, workspacePath);
			savedDuringUpload = true;
			await bot.update(42, "/use other");
			return saved;
		};
		await bot.updateDocument(42);
		expect(savedDuringUpload).toBe(true);
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(0);
		const files = await readdir(path.join(inbox.rootDirectory, "sid")).catch(
			(error: unknown) => {
				if (
					typeof error === "object" &&
					error !== null &&
					"code" in error &&
					error.code === "ENOENT"
				)
					return [];
				throw error;
			},
		);
		expect(files).toEqual([]);
		await adapter.stop();
		sessions.set("sid", previousSession);
	});

	it("revalidates a confirmed-current media route after its download", async () => {
		let finishDownload!: (response: Response) => void;
		const fetchGate = new Promise<Response>(
			(resolve) => (finishDownload = resolve),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(() => fetchGate),
		);
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.updateDocument(42, {
			replyToMessageId: 777,
			replyToMessageText: "unknown user-authored message",
		});
		const notice = bot.sent.at(-1);
		const currentChoice = callbackData(
			bot.sendOptions.at(-1),
			"reply:",
		).replace(/:[sx]$/, ":c");
		const choice = bot.callback(42, currentChoice, notice?.message_id);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
		await bot.update(42, "/use other");
		finishDownload(new Response(Buffer.from("media")));
		await choice;
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(0);
		expect(
			bot.sent.some(({ text }) =>
				text.includes(
					"Выбранная сессия изменилась во время получения вложения",
				),
			),
		).toBe(true);
		await adapter.stop();
	});

	it("keeps a reliable media reply on its source session after selection changes", async () => {
		let finishDownload!: (response: Response) => void;
		const fetchGate = new Promise<Response>(
			(resolve) => (finishDownload = resolve),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(() => fetchGate),
		);
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "create reply route");
		await vi.waitFor(() =>
			expect(bot.sent.some(({ text }) => text.includes("Ход · "))).toBe(true),
		);
		const source = bot.sent.find(({ text }) => text.includes("Ход · "));
		await bot.update(42, "/use other");
		const upload = bot.updateDocument(42, {
			replyToMessageId: source?.message_id,
			replyToMessageText: source?.text,
		});
		await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
		finishDownload(new Response(Buffer.from("media")));
		await upload;
		expect(requests.findLast(({ kind }) => kind === "submit")).toMatchObject({
			sessionId: "sid",
		});
		await adapter.stop();
	});

	it("rechecks a disabled event channel at text dispatch after waiting for the inbox lock", async () => {
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "initialize queue"));
		await vi.waitFor(() =>
			expect(
				(adapter as unknown as { queues: Map<number, unknown> }).queues.has(42),
			).toBe(true),
		);
		const inbox = (
			adapter as unknown as {
				inbox: {
					withSessionLock: (
						id: SessionId,
						fn: () => Promise<void>,
					) => Promise<void>;
				};
			}
		).inbox;
		const withSessionLock = inbox.withSessionLock.bind(inbox);
		let release!: () => void;
		let announce!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const started = new Promise<void>((resolve) => (announce = resolve));
		const lock = withSessionLock("sid" as SessionId, async () => {
			announce();
			await gate;
		});
		await started;
		let queued!: () => void;
		const queuedWait = new Promise<void>((resolve) => (queued = resolve));
		inbox.withSessionLock = (id, operation) => {
			const result = withSessionLock(id, operation);
			if (id === "sid") queued();
			return result;
		};
		const message = bot.update(42, "wait behind lock");
		await queuedWait;
		const queues = (
			adapter as unknown as { queues: Map<number, { failed: boolean }> }
		).queues;
		const queue = queues.get(42);
		if (!queue) throw new Error("missing chat event queue");
		queue.failed = true;
		await bot.update(42, "/menu");
		const reset = callbackData(bot.sendOptions.at(-1), "events:enable");
		await bot.callback(42, reset, bot.lastMessageId);
		release();
		await Promise.all([lock, message]);
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(1);
		await adapter.stop();
	});

	it("blocks text dispatch when the event channel stays disabled through the lock boundary", async () => {
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "initialize queue"));
		await vi.waitFor(() =>
			expect(
				(adapter as unknown as { queues: Map<number, unknown> }).queues.has(42),
			).toBe(true),
		);
		const inbox = (
			adapter as unknown as {
				inbox: {
					withSessionLock: (
						id: SessionId,
						fn: () => Promise<void>,
					) => Promise<void>;
				};
			}
		).inbox;
		const withSessionLock = inbox.withSessionLock.bind(inbox);
		let release!: () => void;
		let started!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const heldStarted = new Promise<void>((resolve) => (started = resolve));
		const held = withSessionLock("sid" as SessionId, async () => {
			started();
			await gate;
		});
		await heldStarted;
		let queued!: () => void;
		const queuedWait = new Promise<void>((resolve) => (queued = resolve));
		inbox.withSessionLock = (id, operation) => {
			const pending = withSessionLock(id, operation);
			if (id === "sid") queued();
			return pending;
		};
		const submission = bot.update(42, "blocked at final boundary");
		await queuedWait;
		const queues = (
			adapter as unknown as { queues: Map<number, { failed: boolean }> }
		).queues;
		const queue = queues.get(42);
		if (!queue) throw new Error("missing event queue");
		queue.failed = true;
		bot.api.sendMessage.mockRejectedValue(new Error("telegram down"));
		release();
		await Promise.all([held, submission]);
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(0);
		await adapter.stop();
	});

	it("blocks media dispatch when the channel is disabled during download", async () => {
		let finishDownload!: (response: Response) => void;
		const fetchGate = new Promise<Response>(
			(resolve) => (finishDownload = resolve),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(() => fetchGate),
		);
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "initialize queue"));
		await vi.waitFor(() =>
			expect(
				(adapter as unknown as { queues: Map<number, unknown> }).queues.has(42),
			).toBe(true),
		);
		const upload = bot.updateDocument(42);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
		const queues = (
			adapter as unknown as { queues: Map<number, { failed: boolean }> }
		).queues;
		const queue = queues.get(42);
		if (!queue) throw new Error("missing chat event queue");
		queue.failed = true;
		finishDownload(new Response(Buffer.from("media")));
		await upload;
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(0);
		await adapter.stop();
	});

	it("rejects unauthorized, malformed sender, group, and channel updates before dispatch", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const { adapter, requests } = await startAdapter(bot, dir);
		await bot.update(42, "/sessions", { userId: 7 });
		await bot.update(42, "/delete sid", { userId: 7 });
		await bot.update(42, "/ls", { userId: 7 });
		await bot.update(42, "/cd /tmp", { userId: 7 });
		await bot.update(42, "/sessions", { missingSender: true });
		await bot.update(42, "/sessions", { userId: 0 });
		await bot.update(42, "/sessions", { userId: 42.2 });
		await bot.update(42, "/sessions", { userId: 42, chatType: "group" });
		await bot.update(42, "/sessions", { userId: 42, chatType: "supergroup" });
		await bot.update(42, "/sessions", { userId: 42, chatType: "channel" });
		expect(requests).toEqual([]);
		expect(bot.sent).toEqual([]);
		await adapter.stop();
	});

	it("keeps /reload hidden through Claude recovery and cross-chat stop lifecycle", async () => {
		const bot = new MockBot();
		sessions.set("claude", {
			id: "claude" as SessionId,
			harnessId: "claude-code" as never,
			cwd: "/work",
			status: "running",
		});
		const { adapter, requests, emit } = await startAdapter(bot, await temp(), {
			capabilitiesFor: (sessionId) =>
				sessionId === ("claude" as SessionId)
					? ["harness.cancel"]
					: ["harness.cancel", "harness.reload"],
		});
		const commandsFor = (chatId: number) =>
			bot.commandRegistrations
				.filter(({ other }) =>
					JSON.stringify(other).includes(`"chat_id":${chatId}`),
				)
				.at(-1)
				?.commands.map(({ command }) => command);
		const countFor = (chatId: number) =>
			bot.commandRegistrations.filter(({ other }) =>
				JSON.stringify(other).includes(`"chat_id":${chatId}`),
			).length;
		const expectReload = (chatId: number, included: boolean) => {
			const commands = commandsFor(chatId) ?? [];
			if (included) expect(commands).toContain("reload");
			else expect(commands).not.toContain("reload");
		};

		await bot.update(42, "/use claude");
		await vi.waitFor(() => expectReload(42, false));
		await bot.update(42, "/reload");
		expect(bot.sent.at(-1)?.text).toContain("не поддерживается");
		for (const status of ["harness_restarting", "harness_recovery_failed"]) {
			const before = countFor(42);
			emit(harnessEvent("claude", "status", status));
			await vi.waitFor(() => {
				expect(countFor(42)).toBeGreaterThan(before);
				expectReload(42, false);
			});
			await bot.update(42, "/help");
			expect(bot.sent.at(-1)?.text).not.toContain("/reload");
		}
		await bot.update(43, "/stop claude");
		await vi.waitFor(() => expectReload(42, false));
		await bot.update(42, "/help");
		expect(bot.sent.at(-1)?.text).not.toContain("/reload");
		expect(requests.find(({ kind }) => kind === "stop")).toMatchObject({
			kind: "stop",
			sessionId: "claude",
		});
		expect(requests.some(({ kind }) => kind === "reload")).toBe(false);

		await bot.update(43, "/use sid");
		await vi.waitFor(() => expectReload(43, true));
		for (const status of ["harness_restarting", "harness_recovery_failed"]) {
			const before = countFor(43);
			emit(harnessEvent("sid", "status", status));
			await vi.waitFor(() => {
				expect(countFor(43)).toBeGreaterThan(before);
				expectReload(43, true);
			});
		}
		await bot.update(43, "/help");
		expect(bot.sent.at(-1)?.text).toContain("/reload");
		await adapter.stop();
	});

	it("registers commands and formats IDs as safely escaped code", async () => {
		sessions.set("other", {
			...sessionWith("sid", { status: "stopped" }),
			id: "other" as SessionId,
		});
		const bot = new MockBot();
		const sid = sessions.get("sid");
		if (!sid) throw new Error("Missing session fixture");
		const unsafeSession = { ...sid, cwd: "/work<&" };
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "list"
					? {
							requestId: request.requestId,
							ok: true,
							value: [unsafeSession],
						}
					: result(request),
		});
		expect(bot.api.setMyCommands).toHaveBeenCalledOnce();
		expect(bot.commandRegistrations[0]).toMatchObject({
			other: { scope: { type: "all_private_chats" } },
		});
		expect(
			bot.commandRegistrations[0]?.commands.map(({ command }) => command),
		).toEqual([
			"start",
			"help",
			"menu",
			"rename",
			"sessions",
			"new",
			"ls",
			"cd",
			"send",
			"use",
			"resume",
			"inspect",
			"status",
			"reload",
			"model",
			"effort",
			"permissions",
			"stop",
			"delete",
		]);

		await bot.update(100, "/start");
		expect(bot.sent.at(-1)?.text).toContain("Добро пожаловать");
		expect(bot.sendOptions.at(-1)).toMatchObject({
			reply_markup: {
				inline_keyboard: expect.arrayContaining([
					expect.arrayContaining([
						expect.objectContaining({ text: "Открыть панель" }),
					]),
				]),
			},
		});
		await bot.update(100, "/help");
		expect(bot.sent.at(-1)?.text).toContain("Как начать:");
		expect(bot.sent.at(-1)?.text).toContain("/delete <sessionId> —");
		expect(bot.sent.at(-1)?.text).toContain("/resume [sessionId]");
		expect(bot.sent.at(-1)?.text).toContain("/ls [path]");
		expect(bot.sent.at(-1)?.text).toContain("/cd [path]");
		expect(bot.sent.at(-1)?.text).toContain("/send <path>");
		await bot.update(100, "/sessions");
		expect(requests.at(-1)).toMatchObject({ kind: "list" });
		const sessionReply = bot.sent.at(-1);
		expect(sessionReply?.text).toContain("#sid · running");
		expect(sessionReply?.text).toContain("/work&lt;&amp;");
		expect(bot.sendOptions.at(-1)).toEqual({ parse_mode: "HTML" });

		await bot.update(100, "/use other");
		await bot.update(100, "/resume");
		expect(requests.at(-1)).toMatchObject({
			kind: "resume",
			sessionId: "other",
		});
		await bot.update(100, "/resume sid");
		expect(requests.at(-1)).toMatchObject({ kind: "resume", sessionId: "sid" });
		await bot.update(100, "still selected other");
		expect(requests.at(-1)).toMatchObject({
			kind: "submit",
			sessionId: "other",
		});
		await bot.update(100, "/stop other");
		await bot.update(100, "/delete other");
		expect(requests.at(-1)).toMatchObject({
			kind: "delete",
			sessionId: "other",
		});
		expect(bot.sent.at(-1)?.text).toContain(
			"Запись остановленной сессии #other удалена из harnessd",
		);
		const submitsBeforeDeletedText = requests.filter(
			({ kind }) => kind === "submit",
		).length;
		await bot.update(100, "plain text after deletion");
		expect(requests.filter(({ kind }) => kind === "submit")).toHaveLength(
			submitsBeforeDeletedText,
		);
		await bot.update(100, "/delete");
		expect(bot.sent.at(-1)?.text).toBe("Использование: /delete <sessionId>");
		await adapter.stop();
	});

	for (const action of ["panel", "sessions", "new"] as const) {
		for (const hasExistingPanel of [false, true]) {
			it(`/start ${action} action is bound and preserves the stored panel (${hasExistingPanel ? "existing panel" : "no panel"})`, async () => {
				const bot = new MockBot();
				const stateDirectory = await temp();
				const { adapter } = await startAdapter(bot, stateDirectory);
				if (hasExistingPanel) await bot.update(42, "/menu");
				const store = await TelegramPanelStore.open(
					stateDirectory,
					"secret-token",
				);
				const initialPanelId = store.get(42);
				const initialPins = bot.pinned.length;
				await bot.update(42, "/start");
				const welcomeId = bot.lastMessageId;
				const markup = bot.sendOptions.at(-1) as {
					reply_markup: {
						inline_keyboard: readonly (readonly {
							text: string;
							callback_data: string;
						}[])[];
					};
				};
				expect(bot.sendOptions.at(-1)).toHaveProperty("reply_markup");
				const label =
					action === "panel"
						? "Открыть панель"
						: action === "sessions"
							? "Сессии"
							: "Новая сессия";
				const data = markup.reply_markup.inline_keyboard
					.flat()
					.find((button) => button.text === label)?.callback_data;
				if (!data) throw new Error(`Missing /start ${label} callback`);
				const sentBeforeStale = bot.sent.length;
				const editedBeforeStale = bot.edited.length;
				await bot.callback(42, data, (welcomeId ?? 0) + 1);
				await bot.callback(43, data, welcomeId);
				expect(bot.sent).toHaveLength(sentBeforeStale);
				expect(bot.edited).toHaveLength(editedBeforeStale);
				await bot.callback(42, data, welcomeId);
				const panelId = (
					await TelegramPanelStore.open(stateDirectory, "secret-token")
				).get(42);
				if (action === "new") {
					expect(bot.sent.at(-1)?.text).toContain("Новая сессия будет создана");
					expect(panelId).toBe(initialPanelId);
					expect(bot.pinned).toHaveLength(initialPins);
				} else {
					expect(panelId).toBeDefined();
					expect(panelId).not.toBe(welcomeId);
					expect(bot.pinned).toHaveLength(initialPins);
					if (action === "panel") {
						// The panel action publishes at the bottom like /menu and 📋.
						expect(bot.sent.at(-1)?.message_id).toBe(panelId);
						expect(bot.sent.at(-1)?.text).toContain("📌 Панель сессий");
						if (initialPanelId !== undefined) {
							expect(panelId).not.toBe(initialPanelId);
							expect(bot.api.deleteMessage).toHaveBeenCalledWith(
								42,
								initialPanelId,
								expect.anything(),
							);
							expect(
								bot.edited.some(
									({ messageId }) => messageId === initialPanelId,
								),
							).toBe(false);
						}
					}
					if (action === "sessions")
						expect(bot.edited.at(-1)?.text).toContain("Сессии ·");
				}
				const sentAfterAction = bot.sent.length;
				const editedAfterAction = bot.edited.length;
				const pinsAfterAction = bot.pinned.length;
				await bot.callback(42, data, welcomeId);
				expect(bot.sent).toHaveLength(sentAfterAction);
				expect(bot.edited).toHaveLength(editedAfterAction);
				expect(bot.pinned).toHaveLength(pinsAfterAction);
				await adapter.stop();
			});
		}
	}

	it("creates and selects a named session from the bound welcome New session action", async () => {
		const bot = new MockBot();
		const stateDirectory = await temp();
		const cwd = "/welcome workspace/project";
		const created: SessionSummary = {
			id: "welcome-created" as SessionId,
			harnessId: "pi-rpc" as never,
			cwd,
			name: "Welcome task",
			status: "stopped",
		};
		const { adapter, requests } = await startAdapter(bot, stateDirectory, {
			initialCwd: cwd,
			dispatch: async (request) =>
				request.kind === "create"
					? { requestId: request.requestId, ok: true, value: created }
					: result(request),
		});
		await bot.update(42, "/start");
		const welcomeId = bot.lastMessageId as number;
		const welcomeMarkup = bot.sendOptions.at(-1) as {
			reply_markup: {
				inline_keyboard: readonly (readonly {
					text: string;
					callback_data: string;
				}[])[];
			};
		};
		const action = welcomeMarkup.reply_markup.inline_keyboard
			.flat()
			.find(({ text }) => text === "Новая сессия")?.callback_data;
		if (!action) throw new Error("Missing welcome new-session callback");
		await bot.callback(42, action, welcomeId);
		const promptId = bot.lastForceReplyMessageId;
		const prompt = bot.sent.find(({ message_id }) => message_id === promptId);
		expect(prompt?.text).toContain("Назовите сессию (запрос имени harnessd):");
		expect(prompt?.text).toContain(`Новая сессия будет создана в ${cwd}`);
		if (!promptId) throw new Error("Missing welcome name prompt");
		await bot.update(42, "Welcome task", { replyToMessageId: promptId });
		expect(requests.at(-1)).toMatchObject({
			kind: "create",
			cwd,
			name: "Welcome task",
		});
		expect(bot.sent.at(-1)?.text).toContain(
			"Сессия Welcome task · #welcome-created создана и выбрана.",
		);
		const store = await TelegramPanelStore.open(stateDirectory, "secret-token");
		expect(store.getSelected(42)).toBe("welcome-created");
		expect(store.get(42)).toBeUndefined();
		expect(bot.pinned).toEqual([]);
		await bot.update(42, "continue in created session");
		expect(requests.at(-1)).toMatchObject({
			kind: "submit",
			sessionId: "welcome-created",
		});
		await adapter.stop();
	});

	it("selects a nonselected session from the welcome Sessions panel without adopting the welcome message", async () => {
		const bot = new MockBot();
		const stateDirectory = await temp();
		const { adapter, requests } = await startAdapter(bot, stateDirectory);
		await bot.update(42, "/use sid");
		const welcomePins = bot.pinned.length;
		await bot.update(42, "/start");
		const welcomeId = bot.lastMessageId as number;
		const welcomeMarkup = bot.sendOptions.at(-1) as {
			reply_markup: {
				inline_keyboard: readonly (readonly {
					text: string;
					callback_data: string;
				}[])[];
			};
		};
		const action = welcomeMarkup.reply_markup.inline_keyboard
			.flat()
			.find(({ text }) => text === "Сессии")?.callback_data;
		if (!action) throw new Error("Missing welcome sessions callback");
		await bot.callback(42, action, welcomeId);
		const store = await TelegramPanelStore.open(stateDirectory, "secret-token");
		const panelId = store.get(42);
		expect(panelId).toBeDefined();
		expect(panelId).not.toBe(welcomeId);
		expect(bot.pinned).toHaveLength(welcomePins);

		const selectOther = callbackData(
			bot.edited.at(-1)?.options,
			"session:select:other",
		);
		await bot.callback(42, selectOther, panelId as number);
		const selectedStore = await TelegramPanelStore.open(
			stateDirectory,
			"secret-token",
		);
		expect(selectedStore.getSelected(42)).toBe("other");
		expect(bot.sent.at(-1)?.text).toContain(
			"Выбрана #other. Обычные сообщения направляются в эту сессию.",
		);
		await bot.update(42, "route to newly selected session");
		expect(requests.at(-1)).toMatchObject({
			kind: "submit",
			sessionId: "other",
		});
		expect(store.get(42)).toBe(panelId);
		expect(bot.pinned).toEqual([]);
		await adapter.stop();
	});

	it("keeps chat selection unchanged when an explicit resume fails", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "resume"
					? {
							requestId: request.requestId,
							ok: false,
							error: {
								code: "SESSION_NOT_RESUMABLE",
								message: "Session cannot be resumed safely.",
							},
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/resume other");
		await bot.update(42, "still targets sid");
		expect(requests.at(-2)).toMatchObject({
			kind: "resume",
			sessionId: "other",
		});
		expect(requests.at(-1)).toMatchObject({ kind: "submit", sessionId: "sid" });
		expect(bot.sent.at(-2)?.text).toContain(
			"Selection is unchanged; messages still target #sid",
		);
		await adapter.stop();
	});

	it("keeps polling and logs a trace if Telegram command registration fails", async () => {
		const bot = new MockBot();
		bot.setMyCommandsBehavior = async () => {
			throw new Error("PRIVATE Telegram API failure");
		};
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const { adapter } = await startAdapter(bot, await temp());
		expect(bot.api.setMyCommands).toHaveBeenCalledOnce();
		expect(log).toHaveBeenCalledWith(
			expect.stringContaining(
				"harnessd: Telegram command menu registration failed (ref ",
			),
		);
		expect(log.mock.calls.flat().join(" ")).toContain(
			"PRIVATE Telegram API failure",
		);
		await adapter.stop();
	});

	it("routes model, effort, and status commands to each chat's selected session", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(100, "/use sid");
		await bot.update(101, "/use other");
		await bot.update(100, "/status");
		await bot.update(100, "/model");
		await bot.update(101, "/model openai/gpt-next high");
		await bot.update(100, "/effort");
		await bot.update(101, "/effort high");
		await bot.update(101, "/status");
		await bot.update(101, "prompt for other");
		expect(requests.map(({ kind }) => kind)).toEqual([
			"inspect",
			"inspect",
			"session_status",
			"adapter_options_list",
			"inspect",
			"model_list",
			"adapter_options_list",
			"inspect",
			"model_set",
			"adapter_options_list",
			"inspect",
			"effort_list",
			"adapter_options_list",
			"inspect",
			"effort_set",
			"session_status",
			"submit",
		]);
		expect(requests[2]).toMatchObject({
			kind: "session_status",
			sessionId: "sid",
		});
		expect(requests[5]).toMatchObject({ kind: "model_list", sessionId: "sid" });
		expect(requests[8]).toMatchObject({
			kind: "model_set",
			sessionId: "other",
			provider: "openai",
			modelId: "gpt-next",
			effort: "high",
		});
		expect(requests[11]).toMatchObject({
			kind: "effort_list",
			sessionId: "sid",
		});
		expect(requests[14]).toMatchObject({
			kind: "effort_set",
			sessionId: "other",
			effort: "high",
		});
		expect(requests[16]).toMatchObject({ kind: "submit", sessionId: "other" });
		expect(
			bot.sent.some(
				({ chatId, text }) => chatId === 100 && text.includes("Токены: 1,234"),
			),
		).toBe(true);
		expect(
			bot.sent.some(
				({ chatId, text }) =>
					chatId === 100 && text.includes("openai/gpt-test"),
			),
		).toBe(true);
		expect(
			bot.sent.some(
				({ chatId, text }) =>
					chatId === 100 &&
					text.includes("Уровни effort (текущий: medium): low, medium, high"),
			),
		).toBe(true);
		expect(
			bot.sent.some(
				({ chatId, text }) =>
					chatId === 101 &&
					text.includes(
						"Выбрана модель openai/gpt-next; effort установлен: high.",
					),
			),
		).toBe(true);
		await adapter.stop();
	});

	it("reports partial model selection and saved status when live fields are unavailable", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "model_set")
					return {
						requestId: request.requestId,
						ok: true,
						value: {
							model: {
								provider: request.provider,
								id: request.modelId,
								name: request.modelId,
							},
							effort: request.effort,
							effortConfirmed: false,
						},
					};
				if (request.kind === "session_status") {
					const session = sessions.get(request.sessionId);
					if (!session)
						return {
							requestId: request.requestId,
							ok: false,
							error: {
								code: "SESSION_NOT_FOUND",
								message: "Session was not found",
							},
						};
					return {
						requestId: request.requestId,
						ok: true,
						value: { session: { ...session, status: "stopped" } },
					};
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/model openai/gpt-next high");
		await bot.update(42, "/status");
		expect(
			bot.sent.some(({ text }) =>
				text.includes("Pi не подтвердил effort high"),
			),
		).toBe(true);
		expect(
			bot.sent.some(
				({ text }) =>
					text.includes("Рабочая папка: /work") &&
					text.includes("Статус: остановлена (stopped)") &&
					text.includes("Модель: недоступно") &&
					text.includes("Данные Pi в реальном времени недоступны"),
			),
		).toBe(true);
		await adapter.stop();
	});

	it("routes all commands, accepts cwd paths with spaces, and requires strict IDs", async () => {
		const bot = new MockBot();
		const { adapter, requests, isSubscribed, emit } = await startAdapter(
			bot,
			await temp(),
		);
		await bot.update(42, "/new /tmp/project with spaces");
		await bot.update(42, "plain prompt");
		await bot.update(42, "/use sid extra");
		await bot.update(42, "/cancel input-1 extra");
		for (const text of ["/sessions", "/use sid", "/use missing"])
			await bot.update(42, text);
		await bot.update(42, "still routed to sid");
		for (const text of ["/inspect", "/cancel input-1", "/stop other", "/help"])
			await bot.update(42, text);
		expect(requests.map(({ kind }) => kind)).toEqual([
			"create",
			"submit",
			"list",
			"inspect",
			"inspect",
			"submit",
			"inspect",
			"cancel",
			"stop",
		]);
		expect(requests[0]).toMatchObject({ cwd: "/tmp/project with spaces" });
		expect(requests[1]).toMatchObject({
			text: "plain prompt",
			sessionId: "sid",
		});
		expect(requests[5]).toMatchObject({
			text: "still routed to sid",
			sessionId: "sid",
		});
		expect(requests.find((request) => request.kind === "cancel")).toMatchObject(
			{
				kind: "cancel",
				sessionId: "sid",
				inputId: "input-1",
			},
		);
		expect(
			bot.sent.some(({ text }) => text.includes("Session was not found")),
		).toBe(true);
		expect(
			requests.every(
				(request) => request.principalId === "42" && request.requestId,
			),
		).toBe(true);
		expect(isSubscribed()).toBe(true);
		expect(requests.at(-1)).toMatchObject({ kind: "stop", sessionId: "other" });
		await adapter.stop();
		expect(isSubscribed()).toBe(false);
		const sentCount = bot.sent.length;
		emit(harnessEvent("sid", "output", "after stop"));
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(bot.sent).toHaveLength(sentCount);
	});

	it("accepts unquoted and matching quoted paths without shell parsing", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/new /tmp/project with spaces");
		await bot.update(42, '/new "/tmp/project with spaces"');
		await bot.update(42, "/new '/tmp/project with spaces'");
		await bot.update(42, '/new "/tmp/project with spaces');
		expect(
			requests
				.filter((request) => request.kind === "create")
				.map((request) => request.cwd),
		).toEqual([
			"/tmp/project with spaces",
			"/tmp/project with spaces",
			"/tmp/project with spaces",
		]);
		expect(bot.sent.at(-1)?.text).toBe(
			"Возьмите весь путь в парные кавычки или уберите кавычки.",
		);
		await adapter.stop();
	});

	it("passes a canonical harness ID from /new and rejects unknown aliases", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			harnesses: [
				{
					id: "claude-code" as never,
					aliases: ["claude"],
					capabilities: ["harness.launch"],
				},
			],
		});
		await bot.update(42, "/new @claude /tmp/my project");
		expect(requests[0]).toMatchObject({
			kind: "create",
			harnessId: "claude-code",
			cwd: "/tmp/my project",
		});
		await bot.update(42, "/new @missing /tmp/fallback");
		expect(requests.filter(({ kind }) => kind === "create")).toHaveLength(1);
		expect(bot.sent.at(-1)?.text).toContain("Неизвестный harness");
		await adapter.stop();
	});

	it("carries the panel harness choice through the name prompt into session creation", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			harnesses: [
				{
					id: "claude-code" as never,
					aliases: ["claude"],
					capabilities: ["harness.launch"],
				},
			],
		});
		await bot.update(42, "/menu");
		const panelMessageId = bot.lastMessageId;
		await bot.callback(42, "menu:new", panelMessageId);
		const harnessCallback = callbackData(
			bot.sendOptions.at(-1),
			"create-harness:",
		);
		const chooserMessageId = bot.lastMessageId;
		await bot.callback(42, harnessCallback, chooserMessageId);
		await bot.update(42, "Panel-created", {
			replyToMessageId: bot.lastForceReplyMessageId,
		});
		expect(requests.findLast(({ kind }) => kind === "create")).toMatchObject({
			kind: "create",
			harnessId: "claude-code",
			cwd: "/work",
			name: "Panel-created",
		});
		await adapter.stop();
	});

	it("uses the initial cwd when /new has no explicit path", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			initialCwd: "/work",
		});
		await bot.update(42, "/new");
		expect(requests[0]).toMatchObject({ kind: "create", cwd: "/work" });
		expect(requests[0]).not.toHaveProperty("harnessId");
		await adapter.stop();
	});

	it("uses per-chat navigation for ls, cd, and relative new paths without confinement", async () => {
		const bot = new MockBot();
		const initial = await temp();
		const child = path.join(initial, "child folder");
		const outside = await temp();
		await mkdir(child);
		await writeFile(
			path.join(initial, "visible.txt"),
			"secret contents are not read",
		);
		await writeFile(path.join(initial, ".hidden"), "");
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			initialCwd: initial,
		});

		await bot.update(100, "/ls");
		const firstListing = bot.sent.at(-1)?.text ?? "";
		expect(firstListing).toContain(`Папка: ${initial}`);
		expect(firstListing).toContain("📄 visible.txt");
		expect(firstListing).not.toContain(".hidden");
		expect(firstListing).not.toContain("secret contents");

		await bot.update(100, "/cd child folder");
		await bot.update(100, "/new relative project");
		await bot.update(101, "/new");
		await bot.update(100, `/cd ${outside}`);
		await bot.update(100, "/new");
		await bot.update(100, "/cd");
		await bot.update(100, "/new");

		expect(
			requests
				.filter(({ kind }) => kind === "create")
				.map((request) => (request.kind === "create" ? request.cwd : "")),
		).toEqual([
			path.join(child, "relative project"),
			initial,
			outside,
			os.homedir(),
		]);
		expect(
			bot.sent.some(({ text }) => text === `Рабочая папка: ${outside}`),
		).toBe(true);
		expect(
			requests.filter(({ kind }) => kind !== "create" && kind !== "list"),
		).toEqual([]);
		await adapter.stop();
	});

	it("leaves the chat cwd unchanged when cd fails", async () => {
		const bot = new MockBot();
		const initial = await temp();
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			initialCwd: initial,
		});
		await bot.update(42, "/cd missing-directory");
		await bot.update(42, "/new relative");
		expect(bot.sent[0]?.text).toContain("текущая папка не изменена");
		expect(requests[0]).toMatchObject({
			kind: "create",
			cwd: path.join(initial, "relative"),
		});
		await adapter.stop();
	});

	it("bounds escaped long Unicode diagnostics to Telegram's message limit", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "submit") throw new Error("<>&😀".repeat(2000));
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "trigger");
		const diagnostic = bot.sent.at(-1)?.text ?? "";
		expect(diagnostic.length).toBeLessThanOrEqual(4096);
		expect(diagnostic).toContain("[trace truncated]");
		expect(bot.sendOptions.at(-1)).toEqual({ parse_mode: "HTML" });
		await adapter.stop();
	});

	it("shows traced dispatch failures without echoing uncorrelated submitted text", async () => {
		const bot = new MockBot();
		const journal = vi.spyOn(console, "error").mockImplementation(() => {});
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "submit")
					throw new Error("private dispatch detail");
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "private prompt text");
		expect(
			bot.sent.some(({ text }) =>
				text.includes("<pre><code>Request failed (ref "),
			),
		).toBe(true);
		expect(
			bot.sent.some(({ text }) => text.includes("private dispatch detail")),
		).toBe(true);
		expect(
			bot.sent.some(({ text }) => text.includes("private prompt text")),
		).toBe(false);
		expect(journal.mock.calls.flat().join(" ")).not.toContain(
			"private prompt text",
		);
		journal.mockRestore();
		await adapter.stop();
	});

	it("includes the original uncertain InputId in safe submit errors without echoing prompts", async () => {
		const bot = new MockBot();
		const inputId = "original-uncertain-input";
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit"
					? {
							requestId: request.requestId,
							ok: false,
							error: {
								code: "UNCERTAIN_INPUT_DELIVERY",
								message: "Input delivery is uncertain",
								inputId: inputId as never,
							},
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "private prompt that must not be echoed");
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(1);
		expect(
			bot.sent.some(
				({ text }) =>
					text.includes("Pi мог принять ввод, но подтверждение не получено") &&
					text.includes(`InputId ${inputId}`) &&
					text.startsWith("<pre><code>"),
			),
		).toBe(true);
		expect(bot.sent.some(({ text }) => text.includes("private prompt"))).toBe(
			true,
		);
		await adapter.stop();
	});

	it.each(["text", "media"] as const)(
		"keeps uncertainty ahead of long diagnostics for %s submissions",
		async (kind) => {
			const fetchFile = kind === "media" ? stubFileDownload() : undefined;
			const bot = new MockBot();
			const dir = await temp();
			sessions.set("sid", {
				...(sessions.get("sid") as SessionSummary),
				cwd: dir,
			});
			const inputId = `long-${kind}-uncertain-input`;
			const traceback = `Input delivery is uncertain\n\nUncertainInputDeliveryError: lost acknowledgement\n${"    at prompt (runtime.js:1:1)\n".repeat(60)}`;
			const { adapter } = await startAdapter(bot, await temp(), {
				dispatch: async (request) =>
					request.kind === "submit"
						? {
								requestId: request.requestId,
								ok: false,
								error: {
									code: "UNCERTAIN_INPUT_DELIVERY",
									message: traceback,
									inputId: inputId as never,
								},
							}
						: result(request),
			});
			await bot.update(42, "/use sid");
			if (kind === "media") await bot.updatePhoto(42, "caption");
			else await bot.update(42, "submit text");

			const explanation =
				"Pi мог принять ввод, но подтверждение не получено; автоматической повторной отправки не было";
			expect(
				bot.sent.some(
					({ text }) =>
						text.startsWith("<pre><code>") &&
						text.includes(explanation) &&
						text.includes(`InputId ${inputId}`) &&
						text.includes("UncertainInputDeliveryError"),
				),
			).toBe(true);
			expect(
				bot.edited.some(
					({ text }) =>
						text.includes(explanation) && text.includes(`InputId ${inputId}`),
				),
			).toBe(true);
			if (kind === "media") expect(fetchFile).toHaveBeenCalledTimes(1);
			await adapter.stop();
		},
	);

	it("presents definite input rejection distinctly from uncertain delivery", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit"
					? {
							requestId: request.requestId,
							ok: false,
							error: { code: "INPUT_REJECTED", message: "Pi rejected input" },
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "rejected text");
		const failure = bot.edited.find(({ text }) =>
			text.includes("Pi rejected input"),
		);
		expect(failure?.text).toContain("Pi не принял сообщение");
		expect(failure?.text).not.toContain("acknowledgement was lost");
		await adapter.stop();
	});

	it("presents user cancellation as canceled by user, not as a send error", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "cancel me");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: {
				inputId: "cancelled-input" as never,
				state: "failed",
				detail: "Input canceled",
				failure: { reason: "canceled" },
			},
		});
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) => text.includes("отменён пользователем")),
			).toBe(true),
		);
		expect(bot.edited.at(-1)?.text).toContain("Отменено пользователем");
		expect(bot.edited.at(-1)?.text).not.toContain("Ошибка отправки");
		await adapter.stop();
	});

	it("routes to each selected chat and presents only safe, session-labelled statuses/errors", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(43, "/use other");
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "status", "harness_restarting"));
		emit(harnessEvent("sid", "status", "harness_recovered"));
		emit(harnessEvent("sid", "status", "harness_recovery_failed"));
		expect(clearIntervalSpy).toHaveBeenCalled();
		clearIntervalSpy.mockRestore();
		emit(harnessEvent("sid", "status", "agent_end"));
		emit(harnessEvent("sid", "status", "secret-unknown-state"));
		emit({
			...harnessEvent("sid", "error", "raw-secret-error"),
			text: "raw-secret-error",
		});
		emit(harnessEvent("other", "output", "private other session"));
		emit(harnessEvent("other", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-uncertain" as never, state: "uncertain" },
		});
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("private other session")),
			).toBe(true),
		);
		const sidMessages = bot.sent.filter(
			({ chatId, text }) => chatId === 42 && hasSessionFooter(text, "sid"),
		);
		const otherMessages = bot.sent.filter(
			({ chatId, text }) => chatId === 43 && hasSessionFooter(text, "other"),
		);
		const recoveryMessages = sidMessages.map(({ text }) => telegramBody(text));
		expect(recoveryMessages).toContain("Супервизор перезапускается.");
		expect(recoveryMessages).toContain("Супервизор восстановлен.");
		const failureNotice =
			"Сессия остановилась с ошибкой: причина не сохранена. Нажмите «Восстановить», чтобы продолжить ту же сессию.";
		await vi.waitFor(() =>
			expect(
				bot.sent
					.filter(({ chatId }) => chatId === 42)
					.map(({ text }) => telegramBody(text)),
			).toContain(failureNotice),
		);
		const sidMessagesAfterNotice = bot.sent.filter(
			({ chatId, text }) => chatId === 42 && hasSessionFooter(text, "sid"),
		);
		recoveryMessages.splice(
			0,
			recoveryMessages.length,
			...sidMessagesAfterNotice.map(({ text }) => telegramBody(text)),
		);
		// The owner-wide notice replaces the old selected-session failure line.
		expect(recoveryMessages).not.toContain(
			"Не удалось восстановить супервизор.",
		);
		expect(
			recoveryMessages.indexOf("Супервизор перезапускается."),
		).toBeLessThan(recoveryMessages.indexOf("Супервизор восстановлен."));
		expect(recoveryMessages.indexOf("Супервизор восстановлен.")).toBeLessThan(
			recoveryMessages.indexOf(failureNotice),
		);
		expect(recoveryMessages).toContain("Статус сессии изменился.");
		expect(
			sidMessages.some(({ text }) => text.includes("raw-secret-error")),
		).toBe(true);
		expect(
			sidMessages.some(({ text }) =>
				text.includes("input-uncertain: uncertain (повторно не отправлялся)"),
			),
		).toBe(true);
		expect(otherMessages).toHaveLength(1);
		expect(telegramBody(otherMessages[0]?.text ?? "")).toBe(
			"private other session",
		);
		await adapter.stop();
	});

	it("uses grammY's supported getFile API instead of a nonexistent getFileLink", () => {
		const bot = new Bot("123456:FAKE_TEST_TOKEN");
		expect(Reflect.get(bot.api, "getFileLink")).toBeUndefined();
	});

	it("explains uncertain media delivery without resending the attachment", async () => {
		const fetchFile = stubFileDownload();
		const bot = new MockBot();
		const dir = await temp();
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: dir,
		});
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit"
					? {
							requestId: request.requestId,
							ok: false,
							error: {
								code: "UNCERTAIN_INPUT_DELIVERY",
								message: "Input delivery is uncertain",
								inputId: "media-input" as never,
							},
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.updatePhoto(42, "caption");
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(1);
		expect(fetchFile).toHaveBeenCalledTimes(1);
		expect(
			bot.sent.some(({ text }) =>
				text.includes(
					"Pi мог принять ввод, но подтверждение не получено; автоматической повторной отправки не было",
				),
			),
		).toBe(true);
		await adapter.stop();
	});

	it("downloads the largest selected-session photo and submits image content with the caption", async () => {
		const fetchFile = stubFileDownload();
		const bot = new MockBot();
		const dir = await temp();
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: dir,
		});
		const stateDirectory = await temp();
		const { adapter, requests } = await startAdapter(bot, stateDirectory);
		await bot.update(42, "/use sid");
		await bot.updatePhoto(42, "describe this");
		await vi.waitFor(() => expect(bot.reactions).toHaveLength(1));
		const submission = requests.find((request) => request.kind === "submit");
		expect(submission).toMatchObject({
			kind: "submit",
			text: expect.stringContaining(
				"Caption (untrusted user text): describe this",
			),
			images: [{ mimeType: "image/jpeg", data: "aGVsbG8=" }],
		});
		expect(bot.api.getFile).toHaveBeenCalledWith(
			"largest-photo-id",
			expect.any(AbortSignal),
		);
		expect(bot.reactions).toContainEqual({
			chatId: 42,
			messageId: 1002,
			reaction: [{ type: "emoji", emoji: "👀" }],
		});
		expect(fetchFile).toHaveBeenCalledTimes(1);
		const downloadUrl = fetchFile.mock.calls[0]?.[0];
		expect(downloadUrl).toBeInstanceOf(URL);
		expect(downloadUrl?.href).toBe(
			"https://api.telegram.org/file/botsecret-token/photos/largest-photo-id.jpg",
		);
		expect(bot.sent.every(({ text }) => !text.includes("secret-token"))).toBe(
			true,
		);
		const savedPath =
			submission?.kind === "submit"
				? submission.text.match(
						/saved in the harnessd inbox at (.+)\. Caption/,
					)?.[1]
				: undefined;
		expect(savedPath).toBeDefined();
		if (!savedPath) throw new Error("Photo path missing from submitted prompt");
		expect(savedPath).toContain(path.join(stateDirectory, "inbox", "sid"));
		expect(await readFile(savedPath, "utf8")).toBe("hello");
		expect(await readdir(dir)).toEqual([]);
		await adapter.stop();
	});

	it("reports an unavailable incoming-file session before downloading", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.updateDocument(42);
		expect(bot.sent.at(-1)?.text).toContain("Нет выбранной сессии");
		expect(bot.api.getFile).not.toHaveBeenCalled();
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(0);
		await adapter.stop();
	});

	it("downloads selected-session documents and submits their path with the caption", async () => {
		const fetchFile = stubFileDownload();
		const bot = new MockBot();
		const dir = await temp();
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: dir,
		});
		const stateDirectory = await temp();
		const { adapter, requests } = await startAdapter(bot, stateDirectory);
		await bot.update(42, "/use sid");
		await bot.updateDocument(42, { caption: "summarize this" });
		await vi.waitFor(() => expect(bot.reactions).toHaveLength(1));
		expect(
			[...bot.sent, ...bot.edited].some(({ text }) =>
				text.includes("Вложение сохранено и отправлено"),
			),
		).toBe(true);

		const submission = requests.find((request) => request.kind === "submit");
		expect(submission).toMatchObject({
			kind: "submit",
			text: expect.stringContaining(
				"Caption (untrusted user text): summarize this",
			),
		});
		expect(bot.reactions).toContainEqual({
			chatId: 42,
			messageId: 1002,
			reaction: [{ type: "emoji", emoji: "👀" }],
		});
		expect(fetchFile.mock.calls[0]?.[0]?.href).toBe(
			"https://api.telegram.org/file/botsecret-token/photos/document-id.jpg",
		);
		const savedPath =
			submission?.kind === "submit"
				? submission.text.match(
						/saved in the harnessd inbox at (.+)\. Caption/,
					)?.[1]
				: undefined;
		expect(savedPath).toBeDefined();
		if (!savedPath)
			throw new Error("Document path missing from submitted prompt");
		expect(savedPath).toContain(path.join(stateDirectory, "inbox", "sid"));
		expect(await readFile(savedPath, "utf8")).toBe("hello");
		expect(await readdir(dir)).toEqual([]);
		await adapter.stop();
	});

	it("acknowledges a stalled attachment and times out without submitting it", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.api.getFile = vi.fn(() => new Promise(() => {}));
		const update = bot.updateDocument(42);
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("Получаю вложение")),
			).toBe(true),
		);
		await vi.advanceTimersByTimeAsync(60_000);
		await update;
		expect(requests.some((request) => request.kind === "submit")).toBe(false);
		expect(bot.sent.at(-1)?.text).toContain("превысила 60 секунд");
		expect(bot.sent.at(-1)?.text).toContain(
			"Автоматической повторной загрузки нет",
		);
		await adapter.stop();
		vi.useRealTimers();
	});

	it("does not save an incoming attachment when its selected session disappeared", async () => {
		stubFileDownload();
		const bot = new MockBot();
		const stateDirectory = await temp();
		const { adapter, requests } = await startAdapter(bot, stateDirectory);
		await bot.update(42, "/use sid");
		sessions.delete("sid");
		await bot.updateDocument(42);
		expect(bot.sent.at(-1)?.text).toContain(
			"Сессия недоступна; вложение не отправлено. Выберите другую сессию",
		);
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(0);
		await expect(
			readdir(path.join(stateDirectory, "inbox")),
		).rejects.toMatchObject({
			code: "ENOENT",
		});
		await adapter.stop();
	});

	it("does not submit oversized or failed incoming documents", async () => {
		const bot = new MockBot();
		const dir = await temp();
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: dir,
		});
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.updateDocument(42, { fileSize: 20_000_001 });
		const submissions = () =>
			requests.filter((request) => request.kind === "submit");
		expect(submissions()).toHaveLength(0);
		expect(bot.sent.at(-1)?.text).toContain("лимит загрузки Telegram 20 MB");

		bot.api.getFile = vi.fn(async () => {
			throw new Error("secret download failure");
		});
		await bot.updateDocument(42);
		expect(submissions()).toHaveLength(0);
		expect(bot.sent.at(-1)?.text).toContain(
			"Не удалось загрузить вложение из Telegram",
		);
		expect(bot.sent.at(-1)?.text).not.toContain("smaller file");
		expect(bot.sent.at(-1)?.text).not.toContain("secret");
		await adapter.stop();
	});

	it("does not submit when Telegram omits file_path or the download fails", async () => {
		const bot = new MockBot();
		const workspace = await temp();
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: workspace,
		});
		const stateDirectory = await temp();
		const { adapter, requests } = await startAdapter(bot, stateDirectory);
		await bot.update(42, "/use sid");
		bot.api.getFile = vi.fn(async () => ({ file_size: 5 }));
		await bot.updateDocument(42);
		expect(bot.sent.at(-1)?.text).toContain(
			"Не удалось загрузить вложение из Telegram",
		);
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(0);

		const fetchFile = vi.fn(
			async () => new Response("failure", { status: 503 }),
		);
		vi.stubGlobal("fetch", fetchFile);
		bot.api.getFile = vi.fn(async (fileId: string) => ({
			file_path: `photos/${fileId}.jpg`,
			file_size: 5,
		}));
		await bot.updateDocument(42);
		expect(fetchFile).toHaveBeenCalledTimes(1);
		expect(bot.sent.at(-1)?.text).toContain(
			"Не удалось загрузить вложение из Telegram",
		);
		expect(bot.sent.at(-1)?.text).not.toContain("secret-token");
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(0);
		await expect(
			readdir(path.join(stateDirectory, "inbox")),
		).rejects.toMatchObject({
			code: "ENOENT",
		});
		await adapter.stop();
	});

	it("evicts the oldest inbox file and submits an upload into a full inbox", async () => {
		stubFileDownload();
		const bot = new MockBot();
		const stateDirectory = await temp();
		const workspace = await temp();
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: workspace,
		});
		const inboxDirectory = path.join(stateDirectory, "inbox", "sid");
		await mkdir(inboxDirectory, { recursive: true, mode: 0o700 });
		await writeFile(
			path.join(inboxDirectory, "0000000000000-aaaaaaaaaaaaaaaa-old.bin"),
			Buffer.alloc(100 * 1024 * 1024 - 1),
			{ mode: 0o600 },
		);
		await writeFile(
			path.join(inboxDirectory, "0000000000001-aaaaaaaaaaaaaaaa-kept.txt"),
			"",
			{ mode: 0o600 },
		);
		const { adapter, requests } = await startAdapter(bot, stateDirectory);
		await bot.update(42, "/use sid");
		await bot.updateDocument(42);
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(1);
		const remaining = await readdir(inboxDirectory);
		expect(remaining).toHaveLength(2);
		expect(remaining).toContain("0000000000001-aaaaaaaaaaaaaaaa-kept.txt");
		await adapter.stop();
	});

	it("rejects incoming files when the configured inbox lies inside the workspace", async () => {
		stubFileDownload();
		const bot = new MockBot();
		const workspace = await temp();
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: workspace,
		});
		const { adapter, requests } = await startAdapter(bot, workspace);
		await bot.update(42, "/use sid");
		await bot.updateDocument(42);
		expect(bot.sent.at(-1)?.text).toContain(
			"Папка вложений находится внутри рабочей папки сессии; вложение не сохранено.",
		);
		expect(bot.sent.at(-1)?.text).not.toContain("повтор");
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(0);
		await expect(readdir(path.join(workspace, "inbox"))).rejects.toMatchObject({
			code: "ENOENT",
		});
		await adapter.stop();
	});

	it("does not submit an incoming document when saving into the inbox fails", async () => {
		stubFileDownload();
		const bot = new MockBot();
		const stateDirectory = await temp();
		await writeFile(path.join(stateDirectory, "inbox"), "not a directory");
		const { adapter, requests } = await startAdapter(bot, stateDirectory);
		await bot.update(42, "/use sid");
		await bot.updateDocument(42);
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(0);
		expect(bot.sent.at(-1)?.text).toContain(
			"Не удалось записать вложение в хранилище сессии; оно не отправлено.",
		);
		expect(bot.sent.at(-1)?.text).toContain(
			"Проверьте свободное место и доступ к хранилищу",
		);
		expect(bot.sent.at(-1)?.text).not.toContain("повтор");
		await adapter.stop();
	});

	it("removes a deleted stopped session inbox without touching its workspace", async () => {
		const bot = new MockBot();
		const stateDirectory = await temp();
		const inboxDirectory = path.join(stateDirectory, "inbox", "sid");
		await mkdir(inboxDirectory, { recursive: true, mode: 0o700 });
		const inboxFile = path.join(
			inboxDirectory,
			`${Date.now()}-aaaaaaaaaaaaaaaa-upload.txt`,
		);
		await writeFile(inboxFile, "incoming");
		const workspace = await temp();
		const workspaceFile = path.join(workspace, "keep.txt");
		await writeFile(workspaceFile, "keep");
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: workspace,
			status: "stopped",
		});
		const { adapter } = await startAdapter(bot, stateDirectory);
		await bot.update(42, "/delete sid");
		await expect(readFile(inboxFile)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(workspaceFile, "utf8")).toBe("keep");
		await adapter.stop();
	});

	it("sends agent-requested files only to authorized chats selecting the session", async () => {
		const bot = new MockBot();
		const directory = await temp();
		const file = path.join(directory, "report.txt");
		await writeFile(file, "report");
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: directory,
		});
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid");
		const sent = await adapter.sendAgentFile({
			sessionId: "sid" as SessionId,
			path: "report.txt",
			caption: "Requested file",
		});
		expect(sent).toEqual({
			fileName: "report.txt",
			delivered: 2,
			recipients: 2,
		});
		expect(bot.api.sendDocument).toHaveBeenCalledTimes(2);
		for (const call of bot.api.sendDocument.mock.calls) {
			expect(call[1]).toMatchObject({ filename: "report.txt" });
			expect(call[2]).toEqual({ caption: "Requested file" });
		}
		const insideAliasDirectory = await temp();
		let aliasAvailable = false;
		try {
			await symlink(file, path.join(insideAliasDirectory, "alias.txt"));
			aliasAvailable = true;
		} catch (error) {
			if (process.platform !== "win32") throw error;
		}
		if (aliasAvailable) {
			const aliasResult = await adapter.sendAgentFile({
				sessionId: "sid" as SessionId,
				path: path.join(insideAliasDirectory, "alias.txt"),
			});
			expect(aliasResult).toMatchObject({ delivered: 2, recipients: 2 });
		}
		const beforeOutside = bot.api.sendDocument.mock.calls.length;
		const outside = await temp();
		await writeFile(path.join(outside, "private.txt"), "private");
		const result = await adapter.sendAgentFile({
			sessionId: "sid" as SessionId,
			path: path.join(outside, "private.txt"),
		});
		expect(result).toMatchObject({ delivered: 0, recipients: 2 });
		expect(bot.api.sendDocument).toHaveBeenCalledTimes(beforeOutside);
		let escapeAvailable = false;
		try {
			await symlink(
				path.join(outside, "private.txt"),
				path.join(directory, "agent-escape.txt"),
			);
			escapeAvailable = true;
		} catch (error) {
			if (process.platform !== "win32") throw error;
		}
		if (escapeAvailable) {
			const escapeResult = await adapter.sendAgentFile({
				sessionId: "sid" as SessionId,
				path: "agent-escape.txt",
			});
			expect(escapeResult).toMatchObject({ delivered: 0, recipients: 2 });
			expect(bot.api.sendDocument).toHaveBeenCalledTimes(beforeOutside);
		}
		await adapter.stop();
	});

	it("allows one document upload beyond the ordinary five-second deadline", async () => {
		const bot = new MockBot();
		const directory = await temp();
		await writeFile(path.join(directory, "report.txt"), "report");
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: directory,
		});
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		let entered!: () => void;
		let release!: (value: boolean) => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const held = new Promise<boolean>((resolve) => {
			release = resolve;
		});
		let signal: AbortSignal | undefined;
		bot.api.sendDocument = vi.fn((_chat, _document, _options, abort) => {
			signal = abort;
			entered();
			return held;
		});
		vi.useFakeTimers();
		const sending = adapter.sendAgentFile({
			sessionId: "sid" as SessionId,
			path: "report.txt",
		});
		await started;
		await vi.advanceTimersByTimeAsync(10_000);
		expect(signal?.aborted).toBe(false);
		release(true);
		expect(await sending).toMatchObject({ delivered: 1, recipients: 1 });
		expect(bot.api.sendDocument).toHaveBeenCalledOnce();
		await adapter.stop();
	});

	it("bounds document upload at 120 seconds without retry or late delivery credit", async () => {
		const bot = new MockBot();
		const directory = await temp();
		await writeFile(path.join(directory, "report.txt"), "report");
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: directory,
		});
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		let entered!: () => void;
		let release!: (value: boolean) => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const held = new Promise<boolean>((resolve) => {
			release = resolve;
		});
		let signal: AbortSignal | undefined;
		bot.api.sendDocument = vi.fn((_chat, _document, _options, abort) => {
			signal = abort;
			entered();
			return held;
		});
		vi.useFakeTimers();
		const sending = adapter.sendAgentFile({
			sessionId: "sid" as SessionId,
			path: "report.txt",
		});
		await started;
		await vi.advanceTimersByTimeAsync(119_999);
		expect(signal?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(2);
		const result = await sending;
		expect(result).toMatchObject({ delivered: 0, recipients: 1 });
		expect(signal?.aborted).toBe(true);
		release(true);
		await vi.advanceTimersByTimeAsync(1);
		expect(bot.api.sendDocument).toHaveBeenCalledOnce();
		await adapter.stop();
	});

	it("aborts a pending long document upload when the transport stops", async () => {
		const bot = new MockBot();
		const directory = await temp();
		await writeFile(path.join(directory, "report.txt"), "report");
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: directory,
		});
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let signal: AbortSignal | undefined;
		bot.api.sendDocument = vi.fn((_chat, _document, _options, abort) => {
			signal = abort;
			return new Promise<boolean>((_resolve, reject) => {
				abort?.addEventListener("abort", () => reject(new Error("aborted")), {
					once: true,
				});
				entered();
			});
		});
		const sending = adapter.sendAgentFile({
			sessionId: "sid" as SessionId,
			path: "report.txt",
		});
		await started;
		await adapter.stop();
		expect(signal?.aborted).toBe(true);
		expect(await sending).toMatchObject({ delivered: 0, recipients: 1 });
		expect(bot.api.sendDocument).toHaveBeenCalledOnce();
	});

	it("restricts /send to regular files inside the selected session cwd", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const outside = await temp();
		const file = path.join(dir, "report.txt");
		const outsideFile = path.join(outside, "private.txt");
		await writeFile(file, "report");
		await writeFile(outsideFile, "private");
		let symlinkAvailable = false;
		try {
			await symlink(outsideFile, path.join(dir, "escape.txt"));
			symlinkAvailable = true;
		} catch (error) {
			if (process.platform !== "win32") throw error;
		}
		const largeFile = path.join(dir, "large.txt");
		await writeFile(largeFile, "");
		await truncate(largeFile, 20 * 1024 * 1024 + 1);
		await mkdir(path.join(dir, "folder"));
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: dir,
		});
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid", { userId: 42 });
		await bot.update(42, "/send report.txt");
		expect(bot.api.sendDocument).toHaveBeenCalledOnce();
		expect(bot.api.sendDocument).toHaveBeenCalledWith(
			42,
			expect.anything(),
			{},
			expect.any(AbortSignal),
		);
		await bot.update(42, `/send ${outsideFile}`);
		if (symlinkAvailable) await bot.update(42, "/send escape.txt");
		const aliasDirectory = await temp();
		let internalAliasAvailable = false;
		try {
			await symlink(file, path.join(aliasDirectory, "inside-alias.txt"));
			internalAliasAvailable = true;
		} catch (error) {
			if (process.platform !== "win32") throw error;
		}
		if (internalAliasAvailable)
			await bot.update(
				42,
				`/send ${path.join(aliasDirectory, "inside-alias.txt")}`,
			);
		await bot.update(42, "/send large.txt");
		await bot.update(42, "/send folder");
		expect(bot.api.sendDocument).toHaveBeenCalledTimes(
			internalAliasAvailable ? 2 : 1,
		);
		await adapter.stop();
	});

	it("reports distinct /send file failures without retrying", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const outside = await temp();
		const oversized = path.join(dir, "oversized.bin");
		await writeFile(oversized, "");
		await truncate(oversized, 20 * 1024 * 1024 + 1);
		await mkdir(path.join(dir, "folder"));
		await writeFile(path.join(outside, "outside.txt"), "outside");
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: dir,
		});
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const deliver = bot.api.sendDocument;
		await bot.update(42, "/send missing.txt");
		expect(bot.sent.at(-1)?.text).toContain("Файл не найден");
		await bot.update(42, `/send ${path.join(outside, "outside.txt")}`);
		expect(bot.sent.at(-1)?.text).toContain(
			"должен находиться внутри рабочей папки",
		);
		await bot.update(42, "/send folder");
		expect(bot.sent.at(-1)?.text).toContain("только обычный файл");
		await bot.update(42, "/send oversized.bin");
		expect(bot.sent.at(-1)?.text).toContain("превышает лимит Telegram 20 MiB");
		expect(deliver).not.toHaveBeenCalled();
		await adapter.stop();
	});

	it.skipIf(process.getuid?.() === 0)(
		"reports an inaccessible /send file without retrying",
		async () => {
			const bot = new MockBot();
			const dir = await temp();
			const file = path.join(dir, "private.txt");
			await writeFile(file, "private", { mode: 0o000 });
			sessions.set("sid", {
				...(sessions.get("sid") as SessionSummary),
				cwd: dir,
			});
			const { adapter } = await startAdapter(bot, await temp());
			await bot.update(42, "/use sid");
			await bot.update(42, "/send private.txt");
			expect(bot.sent.at(-1)?.text).toContain(
				"Файл недоступен для чтения. Проверьте права доступа к файлу в рабочей папке.",
			);
			expect(bot.sent.at(-1)?.text).not.toContain("повтор");
			expect(bot.api.sendDocument).not.toHaveBeenCalled();
			await chmod(file, 0o600);
			await adapter.stop();
		},
	);

	it("sends only selected-session files through /send with paths containing spaces", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const file = path.join(dir, "report file.txt");
		await writeFile(file, "report");
		sessions.set("sid", {
			...(sessions.get("sid") as SessionSummary),
			cwd: dir,
		});
		const { adapter } = await startAdapter(bot, await temp());

		await bot.update(100, '/send "report file.txt"');
		expect(bot.api.sendDocument).not.toHaveBeenCalled();
		expect(bot.sent.at(-1)?.text).toBe(
			"Сессия не выбрана. Найдите её через /sessions и выберите командой /use <sessionId> или откройте /menu.",
		);

		await bot.update(100, "/use sid");
		await bot.update(100, '/send "report file.txt"');
		expect(bot.api.sendDocument).toHaveBeenCalledOnce();
		expect(bot.sent.at(-1)?.text).toBe("Файл отправлен.");

		bot.api.sendDocument = vi.fn(async () => {
			throw new Error("telegram unavailable");
		});
		await bot.update(100, '/send "report file.txt"');
		expect(bot.sent.at(-1)?.text).toContain("Telegram не доставил файл");
		expect(bot.sent.at(-1)?.text).toContain(
			"Автоматической повторной отправки не будет",
		);

		await bot.update(100, "/send ../outside.txt");
		expect(bot.api.sendDocument).toHaveBeenCalledOnce();
		expect(bot.sent.at(-1)?.text).toContain("Файл не найден");
		await adapter.stop();
	});

	it("refreshes authorized chat typing while a session is processing", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.waitFor(() =>
			expect(bot.api.sendChatAction).toHaveBeenCalledWith(
				42,
				"typing",
				{},
				expect.any(AbortSignal),
			),
		);
		emit(harnessEvent("sid", "status", "agent_settled"));
		await adapter.stop();
	});

	it("stops typing for a chat immediately when it switches away from an active session", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid", { userId: 42 });
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.waitFor(() =>
			expect(bot.api.sendChatAction).toHaveBeenCalledTimes(2),
		);
		await bot.update(42, "/use other");
		expect(bot.api.sendChatAction.mock.calls.map(([chatId]) => chatId)).toEqual(
			[42, 43],
		);
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
		await bot.update(43, "/stop sid");
		expect(clearIntervalSpy).toHaveBeenCalled();
		clearIntervalSpy.mockRestore();
		emit(harnessEvent("sid", "status", "agent_settled"));
		await adapter.stop();
	});

	it("restarts typing when a chat reselects a session with an active turn", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.waitFor(() =>
			expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1),
		);

		await bot.update(42, "/use other");
		expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 4000);
		await bot.update(42, "/use sid");
		await vi.waitFor(() =>
			expect(bot.api.sendChatAction).toHaveBeenCalledTimes(2),
		);
		clock.mockRestore();

		emit(harnessEvent("sid", "status", "agent_settled"));
		await adapter.stop();
	});

	it("preserves typing cadence when a chat selects an active session off-phase", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		vi.useFakeTimers();
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(3900);
		await bot.update(43, "/use sid", { userId: 42 });
		const callsFor43 = () =>
			bot.api.sendChatAction.mock.calls.filter(([chatId]) => chatId === 43)
				.length;
		expect(callsFor43()).toBe(1);
		await vi.advanceTimersByTimeAsync(3999);
		expect(callsFor43()).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(callsFor43()).toBe(2);
		emit(harnessEvent("sid", "status", "agent_settled"));
		vi.useRealTimers();
		await adapter.stop();
	});

	it("suppresses a coalesced typing refresh after turn settlement", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		vi.useFakeTimers();
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(0);
		expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1);
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(5000);
		expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1);
		vi.useRealTimers();
		await adapter.stop();
	});

	it("does not overlap stalled typing after selection changes and preserves other operations", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		let rejectTyping!: (error: unknown) => void;
		bot.api.sendChatAction.mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectTyping = reject;
				}),
		);
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.waitFor(() =>
			expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1),
		);
		await bot.update(42, "/use other");
		await bot.update(42, "/use sid");
		expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1);
		const beforeSessions = bot.sent.length;
		await bot.update(42, "/sessions");
		expect(bot.sent.length).toBeGreaterThan(beforeSessions);
		emit(harnessEvent("sid", "status", "agent_settled"));
		await adapter.stop();
		rejectTyping({ error_code: 429, parameters: { retry_after: 30 } });
		await Promise.resolve();
		expect(bot.api.sendChatAction).toHaveBeenCalledTimes(1);
	});

	it("filters internal status widgets without dropping surrounding assistant text", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const messagesBeforeTurn = bot.sent.length;
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "Here is the result.\nPI_SUBAGENT_"));
		emit(
			harnessEvent(
				"sid",
				"output",
				'ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot"}\nAnother useful detail.',
			),
		);
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("Another useful detail.")),
			).toBe(true),
		);
		const answer = bot.sent.at(-1)?.text ?? "";
		expect(answer).toContain("Here is the result.");
		expect(answer).toContain("Another useful detail.");
		expect(answer).not.toContain("PI_SUBAGENT_ASYNC_JSON:");
		expect(bot.sent).toHaveLength(messagesBeforeTurn + 1);
		await adapter.stop();
	});

	it.each([
		{
			name: "an envelope without LF before ordinary text",
			first:
				'PI_SUBAGENT_ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot","runs":[],"id":"ENVELOPE_SENTINEL"}',
			second: "ordinary response",
			expected: "ordinary response",
			sentinel: "ENVELOPE_SENTINEL",
		},
		{
			name: "prose without LF before an envelope",
			first: "prose without LF",
			second:
				'PI_SUBAGENT_ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot","runs":[],"id":"REVERSE_SENTINEL"}',
			expected: "prose without LF",
			sentinel: "REVERSE_SENTINEL",
		},
		{
			name: "an oversized envelope without LF before ordinary text",
			first: `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
				kind: "pi-subagents.async-status-snapshot",
				runs: [],
				id: "OVERSIZED_SENTINEL",
				padding: "x".repeat(33_000),
			})}`,
			second: "message after oversized envelope",
			expected: "message after oversized envelope",
			sentinel: "OVERSIZED_SENTINEL",
		},
	])("finalizes subagent stream at message_end: $name", async (scenario) => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.sent = [];
		bot.api.sendMessage.mockClear();
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", scenario.first));
		emit(harnessEvent("sid", "status", "message_end"));
		emit(harnessEvent("sid", "output", scenario.second));
		emit(harnessEvent("sid", "status", "message_end"));
		await vi.waitFor(() => expect(bot.sent).not.toHaveLength(0));
		emit(harnessEvent("sid", "status", "agent_settled"));
		expect(bot.sent.map(({ text }) => telegramBody(text)).join(" ")).toBe(
			scenario.expected,
		);
		const payload = bot.sent.map(({ text }) => text).join("\\n");
		expect(payload).not.toContain("PI_SUBAGENT_ASYNC_JSON:");
		expect(payload).not.toContain(scenario.sentinel);
		await adapter.stop();
	});

	it("redacts streamed subagent envelopes and coalesces identical activity status", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "run subagent work");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const bubbleId = bot.lastMessageId;
		emit(harnessEvent("sid", "status", "agent_start"));
		const widget = `Pi: PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
			kind: "pi-subagents.async-status-snapshot",
			runs: [
				{
					kind: "subagent",
					label: "scout",
					state: "running",
					id: "SENTINEL_PAYLOAD_ID",
				},
			],
			generatedAt: "SENTINEL_TIMESTAMP",
		})}`;
		const fencedWidget =
			'PI_SUBAGENT_ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot","runs":[],"id":"fenced-example"}';
		emit(harnessEvent("sid", "output", "```json"));
		emit(harnessEvent("sid", "output", "\n"));
		emit(harnessEvent("sid", "output", fencedWidget));
		emit(harnessEvent("sid", "output", "\n```"));
		emit(harnessEvent("sid", "output", "\n"));
		emit(harnessEvent("sid", "output", widget.slice(0, 24)));
		emit(harnessEvent("sid", "output", widget.slice(24)));
		await vi.waitFor(() =>
			expect(
				bot.edited.some(({ text }) =>
					text.includes("Задача Scout: выполняется"),
				),
			).toBe(true),
		);
		emit(
			harnessEvent("sid", "output", "\nVisible answer.\n\nNext paragraph.\n"),
		);
		for (let index = 0; index < 100; index++)
			emit(harnessEvent("sid", "output", `${widget}\n`));
		const paddedEnvelope = `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
			kind: "pi-subagents.async-status-snapshot",
			runs: [{ kind: "subagent", label: "scout", state: "running" }],
			ignored: "x".repeat(33_000),
			id: "WHITESPACE_SENTINEL",
		})}`;
		emit(
			harnessEvent(
				"sid",
				"output",
				`${" ".repeat(129)}Pi: ${paddedEnvelope}\\n`,
			),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("Visible answer.")),
			).toBe(true),
		);
		const payloads = [
			...bot.api.sendMessage.mock.calls.map(([, text]) => String(text)),
			...bot.api.editMessageText.mock.calls.map(([, , text]) => String(text)),
		];
		expect(payloads.join("\n")).not.toContain("SENTINEL_PAYLOAD_ID");
		expect(payloads.join("\n")).not.toContain("SENTINEL_TIMESTAMP");
		expect(payloads.join("\n")).not.toContain("WHITESPACE_SENTINEL");
		expect(payloads.join("\n")).not.toContain("Additional output omitted");
		expect(bot.sent.some(({ text }) => text.includes("fenced-example"))).toBe(
			true,
		);
		expect(
			bot.api.editMessageText.mock.calls.filter(
				([, messageId]) => messageId === bubbleId,
			).length,
		).toBeLessThan(10);
		expect(
			bot.sent.some(({ text }) =>
				text.includes("Visible answer.\n\nNext paragraph."),
			),
		).toBe(true);
		await adapter.stop();
	});

	it("shows a subagent launch as a card event next to the child status", async () => {
		const bot = new MockBot();
		let ticks = 0;
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			activityClock: () => new Date(ticks++ * 1000),
			activityTimeFormatter: (date) => `12:00:0${date.getSeconds()}`,
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "track coalesced worker");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(
			harnessEvent(
				"sid",
				"output",
				'PI_SUBAGENT_ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot","runs":[{"kind":"subagent","label":"worker","state":"running"}]}',
			),
		);
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("Задача Worker: выполняется"),
		);
		const before = bot.edited.at(-1)?.text;
		for (const event of [
			{
				type: "tool_start" as const,
				toolCallId: "worker-tool",
				summary: "subagent · worker · task",
			},
			{ type: "tool_end" as const, toolCallId: "worker-tool", failed: false },
		]) {
			emit({
				sessionId: "sid" as SessionId,
				kind: "activity",
				activityEvent: event,
			});
		}
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("🚀 запустил Worker ✓"),
		);
		expect(before).toContain("Задача Worker: выполняется");
		await adapter.stop();
	});

	it("coalesces sequential Worker and Reviewer status without workflow spam", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "track status");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(
			harnessEvent(
				"sid",
				"output",
				'PI_SUBAGENT_ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot","runs":[{"kind":"subagent","label":"worker","state":"running"}]}',
			),
		);
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("Задача Worker: выполняется"),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: {
				type: "notification",
				text: 'PI_SUBAGENT_ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot","runs":[{"kind":"subagent","label":"worker","state":"complete"},{"kind":"subagent","label":"reviewer","state":"running","id":"PRIVATE_REVIEW_ID"}]}',
			},
		});
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("🟢 reviewer"),
		);
		const visible = bot.edited.at(-1)?.text ?? "";
		expect(visible).toContain("✅ worker");
		expect(visible).toContain("🤖 Агенты · 1 работает");
		expect(visible).not.toContain("Задача Worker");
		expect(visible).not.toContain("workflow");
		expect(visible).not.toContain("PRIVATE_REVIEW_ID");
		expect(visible).not.toContain("subagent ·");
		await adapter.stop();
	});

	it("retries queued sendMessage after the full 429 delay without reordering or duplication", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		let rejected = false;
		bot.sendMessageBehavior = async () => {
			if (
				!rejected &&
				String(bot.api.sendMessage.mock.lastCall?.[1]).includes(
					"First queued answer",
				)
			) {
				rejected = true;
				throw Object.assign(new Error("Too Many Requests"), {
					error_code: 429,
					parameters: { retry_after: 120 },
				});
			}
		};
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.api.sendMessage.mockClear();
		bot.sent = [];
		emit(harnessEvent("sid", "output", "First queued answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit(harnessEvent("sid", "output", "Second queued answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
		const queue = (
			adapter as unknown as {
				queues: Map<number, { failed: boolean; messages: { text: string }[] }>;
			}
		).queues.get(42);
		expect(queue?.failed).toBe(false);
		expect(queue?.messages[0]?.text).toContain("Second queued answer");
		await vi.advanceTimersByTimeAsync(119_999);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
		expect(bot.sent).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(
			bot.api.sendMessage.mock.calls.map(([, text]) => String(text)),
		).toEqual([
			expect.stringContaining("First queued answer"),
			expect.stringContaining("First queued answer"),
			expect.stringContaining("Second queued answer"),
		]);
		expect(
			bot.sent.filter(({ text }) => text.includes("First queued answer")),
		).toHaveLength(1);
		expect(
			bot.sent.filter(({ text }) => text.includes("Second queued answer")),
		).toHaveLength(1);
		expect(queue?.failed).toBe(false);
		await adapter.stop();
	});

	it("keeps direct sendMessage 429 replies time-bounded without retrying", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		bot.sendMessageBehavior = async () => {
			throw Object.assign(new Error("Too Many Requests"), {
				error_code: 429,
				parameters: { retry_after: 120 },
			});
		};
		const { adapter } = await startAdapter(bot, await temp());
		bot.api.sendMessage.mockClear();
		await (
			adapter as unknown as {
				sendDirect: (chatId: number, text: string) => Promise<void>;
			}
		).sendDirect(42, "Direct reply");
		expect(bot.api.sendMessage).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(120_000);
		expect(bot.api.sendMessage).toHaveBeenCalledOnce();
		const queue = (
			adapter as unknown as { queues: Map<number, { failed: boolean }> }
		).queues.get(42);
		expect(queue).toBeUndefined();
		await adapter.stop();
	});

	it("uses plain fallback after queued 429 then Telegram parse rejection", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const retry = Object.assign(new Error("Too Many Requests"), {
			error_code: 429,
			parameters: { retry_after: 1 },
		});
		const parse = Object.assign(new Error("Bad Request"), {
			error_code: 400,
			description: "Bad Request: can't parse entities",
		});
		const errors: unknown[] = [retry, parse];
		bot.sendMessageBehavior = async () => {
			if (
				String(bot.api.sendMessage.mock.lastCall?.[1]).includes(
					"Queued HTML answer",
				) &&
				errors.length
			)
				throw errors.shift();
		};
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.api.sendMessage.mockClear();
		bot.sent = [];
		emit(harnessEvent("sid", "output", "Queued HTML answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit(harnessEvent("sid", "output", "Next FIFO answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(4);
		expect(bot.api.sendMessage.mock.calls[0]?.[2]).toMatchObject({
			parse_mode: "HTML",
		});
		expect(bot.api.sendMessage.mock.calls[1]?.[2]).toMatchObject({
			parse_mode: "HTML",
		});
		expect(bot.api.sendMessage.mock.calls[2]?.[2]).not.toHaveProperty(
			"parse_mode",
		);
		expect(bot.api.sendMessage.mock.calls[3]?.[1]).toContain(
			"Next FIFO answer",
		);
		expect(
			bot.sent.filter(({ text }) => text.includes("Queued HTML answer")),
		).toHaveLength(1);
		expect(
			bot.sent.filter(({ text }) => text.includes("Next FIFO answer")),
		).toHaveLength(1);
		await adapter.stop();
	});

	it("keeps plain fallback across a further queued 429 and preserves FIFO", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const retry = () =>
			Object.assign(new Error("Too Many Requests"), {
				error_code: 429,
				parameters: { retry_after: 1 },
			});
		const parse = Object.assign(new Error("Bad Request"), {
			error_code: 400,
			description: "Bad Request: can't parse entities",
		});
		const errors: unknown[] = [retry(), parse, retry()];
		bot.sendMessageBehavior = async () => {
			if (
				String(bot.api.sendMessage.mock.lastCall?.[1]).includes(
					"Queued HTML answer",
				) &&
				errors.length
			)
				throw errors.shift();
		};
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.api.sendMessage.mockClear();
		bot.sent = [];
		emit(harnessEvent("sid", "output", "Queued HTML answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit(harnessEvent("sid", "output", "Next FIFO answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(3);
		expect(bot.api.sendMessage.mock.calls[2]?.[2]).not.toHaveProperty(
			"parse_mode",
		);
		await vi.advanceTimersByTimeAsync(999);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(5);
		expect(bot.api.sendMessage.mock.calls[3]?.[1]).toContain(
			"Queued HTML answer",
		);
		expect(bot.api.sendMessage.mock.calls[3]?.[2]).not.toHaveProperty(
			"parse_mode",
		);
		expect(bot.api.sendMessage.mock.calls[4]?.[1]).toContain(
			"Next FIFO answer",
		);
		expect(
			bot.sent.filter(({ text }) => text.includes("Queued HTML answer")),
		).toHaveLength(1);
		expect(
			bot.sent.filter(({ text }) => text.includes("Next FIFO answer")),
		).toHaveLength(1);
		await adapter.stop();
	});

	it("chunks retry_after above the Node timer limit without retrying early", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		let rejected = false;
		bot.sendMessageBehavior = async () => {
			if (
				!rejected &&
				String(bot.api.sendMessage.mock.lastCall?.[1]).includes(
					"Long cooldown answer",
				)
			) {
				rejected = true;
				throw Object.assign(new Error("Too Many Requests"), {
					error_code: 429,
					parameters: { retry_after: 2_147_484 },
				});
			}
		};
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.api.sendMessage.mockClear();
		emit(harnessEvent("sid", "output", "Long cooldown answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		expect(bot.api.sendMessage).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(2_147_483_647);
		expect(bot.api.sendMessage).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(352);
		expect(bot.api.sendMessage).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(bot.api.sendMessage).toHaveBeenCalledTimes(2);
		expect(
			bot.sent.filter(({ text }) => text.includes("Long cooldown answer")),
		).toHaveLength(1);
		await adapter.stop();
	});

	it("cancels a queued sendMessage 429 cooldown on shutdown", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		bot.sendMessageBehavior = async () => {
			if (
				String(bot.api.sendMessage.mock.lastCall?.[1]).includes(
					"Throttled answer",
				)
			)
				throw Object.assign(new Error("Too Many Requests"), {
					error_code: 429,
					parameters: { retry_after: 120 },
				});
		};
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.api.sendMessage.mockClear();
		emit(harnessEvent("sid", "output", "Throttled answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		expect(bot.api.sendMessage).toHaveBeenCalledOnce();
		const queue = (
			adapter as unknown as { queues: Map<number, { failed: boolean }> }
		).queues.get(42);
		expect(queue?.failed).toBe(false);
		await adapter.stop();
		expect(bot.api.sendMessage).toHaveBeenCalledOnce();
		expect(queue?.failed).toBe(false);
	});

	it("keeps the existing queue failure policy for non-429 sendMessage errors", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		bot.sendMessageBehavior = async () => {
			if (
				String(bot.api.sendMessage.mock.lastCall?.[1]).includes(
					"Rejected answer",
				)
			)
				throw Object.assign(new Error("Forbidden"), { error_code: 403 });
		};
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.api.sendMessage.mockClear();
		emit(harnessEvent("sid", "output", "Rejected answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit(harnessEvent("sid", "output", "Must be discarded"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		const queue = (
			adapter as unknown as {
				queues: Map<number, { failed: boolean; messages: unknown[] }>;
			}
		).queues.get(42);
		expect(bot.api.sendMessage).toHaveBeenCalledOnce();
		expect(queue?.failed).toBe(true);
		expect(queue?.messages).toHaveLength(0);
		await adapter.stop();
	});

	it.each(["progress", "freeze", "collapse"])(
		"honors a late raw 429 after the %s edit deadline without overlapping or bypassing its cooldown",
		async (lifecycle) => {
			vi.useFakeTimers();
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp());
			await bot.update(42, "/use sid");
			await bot.update(42, "start");
			emit(harnessEvent("sid", "status", "agent_start"));
			await vi.advanceTimersByTimeAsync(1000);
			const card = liveCardOf(adapter);
			const originalEdit = bot.api.editMessageText.getMockImplementation();
			if (!originalEdit) throw new Error("Missing edit implementation");
			let reject!: (error: unknown) => void;
			const held = new Promise<void>((_resolve, fail) => {
				reject = fail;
			});
			let startedAt = 0;
			bot.api.editMessageText.mockClear();
			bot.api.editMessageText.mockImplementationOnce(async (...args) => {
				startedAt = Date.now();
				await held;
				return originalEdit(...args);
			});
			const thought = (text: string) =>
				emit({
					sessionId: "sid" as SessionId,
					kind: "activity",
					activityEvent: { type: "thought", text } as never,
				});
			if (lifecycle === "progress") thought("start late edit");
			else if (lifecycle === "freeze")
				(
					adapter as unknown as { freezeLiveActivity(card: unknown): void }
				).freezeLiveActivity(card);
			else {
				emit(
					harnessEvent("sid", "output", "answer independent of late raw 429"),
				);
				emit({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: { inputId: "input-1" as InputId, state: "completed" },
				});
				emit(harnessEvent("sid", "status", "agent_settled"));
			}
			await vi.waitFor(() =>
				expect(bot.api.editMessageText).toHaveBeenCalledTimes(1),
			);
			await vi.advanceTimersByTimeAsync(startedAt + 5000 - Date.now());
			for (let i = 0; i < 1000; i++) thought(`late progress ${i}`);
			if (lifecycle === "collapse")
				expect(
					bot.sent.some(({ text }) =>
						text.includes("answer independent of late raw 429"),
					),
				).toBe(true);
			await vi.advanceTimersByTimeAsync(startedAt + 6000 - Date.now());
			reject({ error_code: 429, parameters: { retry_after: 209 } });
			await vi.advanceTimersByTimeAsync(0);
			expect(bot.api.editMessageText).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(208_999);
			expect(bot.api.editMessageText).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(bot.api.editMessageText).toHaveBeenCalledTimes(2);
			if (lifecycle === "collapse")
				expect(bot.edited.at(-1)?.text).toMatch(/^✅ Ход завершён/);
			else if (lifecycle === "progress")
				expect(bot.edited.at(-1)?.text).toContain("late progress 999");
			else
				expect(bot.edited.at(-1)?.options).toEqual({
					reply_markup: { inline_keyboard: [] },
				});
			await adapter.stop();
		},
	);

	it("carries a late raw edit 429 through exhaustion into exact-target closure-only cleanup", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		let inputs = 0;
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit"
					? {
							requestId: request.requestId,
							ok: true,
							value: `input-${++inputs}` as InputId,
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "old turn");
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(1000);
		const oldCard = liveCardOf(adapter);
		const oldId = oldCard.messageId;
		let reject!: (error: unknown) => void;
		const held = new Promise<void>((_resolve, fail) => {
			reject = fail;
		});
		let startedAt = 0;
		bot.api.editMessageText
			.mockRejectedValueOnce({ error_code: 502 })
			.mockRejectedValueOnce({ error_code: 502 })
			.mockImplementationOnce(async (_chat, messageId) => {
				startedAt = Date.now();
				await held;
				return { message_id: messageId };
			});
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "thought", text: "exhausting edits" } as never,
		});
		await vi.advanceTimersByTimeAsync(1500);
		await vi.advanceTimersByTimeAsync(startedAt + 6000 - Date.now());
		const eligibleAt = Date.now() + 209_000;
		reject({ error_code: 429, parameters: { retry_after: 209 } });
		await vi.advanceTimersByTimeAsync(0);
		expect(oldCard.cardExhausted).toBe(true);
		expect(bot.api.deleteMessage).not.toHaveBeenCalled();
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		const completeNewCard = async (label: string) => {
			await bot.update(42, label);
			emit(harnessEvent("sid", "status", "agent_start"));
			await vi.advanceTimersByTimeAsync(500);
			const messageId = liveCardOf(adapter).messageId;
			emit(harnessEvent("sid", "output", `answer ${label}`));
			emit({
				sessionId: "sid" as SessionId,
				kind: "input",
				inputEvent: {
					inputId: `input-${inputs}` as InputId,
					state: "completed",
				},
			});
			emit(harnessEvent("sid", "status", "agent_settled"));
			await vi.advanceTimersByTimeAsync(1000);
			expect(
				bot.edited.some(
					(entry) =>
						entry.messageId === messageId &&
						entry.text.startsWith("✅ Ход завершён"),
				),
			).toBe(true);
		};
		await completeNewCard("before cooldown");
		expect(bot.api.deleteMessage).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(eligibleAt - Date.now());
		expect(bot.api.deleteMessage).not.toHaveBeenCalled();
		await completeNewCard("after cooldown");
		expect(bot.api.deleteMessage.mock.calls.map((call) => call[1])).toEqual([
			oldId,
		]);
		expect(
			bot.sent.some(({ text }) => text.includes("answer before cooldown")),
		).toBe(true);
		await adapter.stop();
	});

	it("bounds run-card progress bursts and deduplicates identical text and buttons", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "start");
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(1000);
		const card = liveCardOf(adapter);
		bot.api.editMessageText.mockClear();
		const render = () =>
			(
				adapter as unknown as { renderLiveActivity(card: unknown): void }
			).renderLiveActivity(card);
		for (let i = 0; i < 10_000; i++) render();
		await vi.advanceTimersByTimeAsync(500);
		expect(bot.api.editMessageText).not.toHaveBeenCalled();
		const thought = (text: string) =>
			emit({
				sessionId: "sid" as SessionId,
				kind: "activity",
				activityEvent: { type: "thought", text } as never,
			});
		thought("first");
		await vi.advanceTimersByTimeAsync(0);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(1);
		const task = card.renderQueue;
		for (let i = 0; i < 10_000; i++) thought(`progress ${i}`);
		thought("newest");
		expect(card.renderQueue).toBe(task);
		await vi.advanceTimersByTimeAsync(499);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(2);
		expect(bot.edited.at(-1)?.text).toContain("newest");
		for (let i = 0; i < 1000; i++) render();
		await vi.advanceTimersByTimeAsync(500);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(2);
		await adapter.stop();
	});

	it("cleans only an exhausted physical card and retries it once at a later closure without holding the answer or new card", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		let inputs = 0;
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "submit"
					? {
							requestId: request.requestId,
							ok: true,
							value: `input-${++inputs}` as InputId,
						}
					: result(request),
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "first input");
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(1000);
		const oldCard = liveCardOf(adapter);
		const oldId = oldCard.messageId;
		const originalEdit = bot.api.editMessageText.getMockImplementation();
		if (!originalEdit) throw new Error("Missing edit implementation");
		bot.api.editMessageText.mockRejectedValue({
			error_code: 502,
			description: "Bad Gateway",
		});
		bot.api.deleteMessage.mockRejectedValue({ error_code: 502 });
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "thought", text: "fail card edits" } as never,
		});
		await vi.advanceTimersByTimeAsync(2000);
		expect(oldCard.cardExhausted).toBe(true);
		expect(bot.api.deleteMessage).toHaveBeenCalledTimes(1);
		expect(bot.api.deleteMessage.mock.calls[0]?.slice(0, 2)).toEqual([
			42,
			oldId,
		]);
		const editCount = bot.api.editMessageText.mock.calls.length;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(editCount);
		expect(bot.api.deleteMessage).toHaveBeenCalledTimes(1);
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		bot.api.editMessageText.mockImplementation(originalEdit);
		await bot.update(42, "new turn");
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(1000);
		const newId = liveCardOf(adapter).messageId;
		expect(newId).not.toBe(oldId);
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		bot.api.deleteMessage.mockImplementation(async () => {
			await held;
			throw { error_code: 502 };
		});
		emit(harnessEvent("sid", "output", "independent final answer"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-2" as InputId, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(1000);
		expect(
			bot.sent.some(({ text }) => text.includes("independent final answer")),
		).toBe(true);
		expect(
			bot.edited.some(
				({ messageId, text }) =>
					messageId === newId && text.startsWith("✅ Ход завершён"),
			),
		).toBe(true);
		expect(bot.api.deleteMessage).toHaveBeenCalledTimes(2);
		expect(
			bot.api.deleteMessage.mock.calls.every((call) => call[1] === oldId),
		).toBe(true);
		release();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(bot.api.deleteMessage).toHaveBeenCalledTimes(2);
		await adapter.stop();
	});

	it("retires exhausted terminal-card state without replaying or deleting the independently delivered answer", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "start");
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(1000);
		const oldId = liveCardOf(adapter).messageId;
		bot.api.editMessageText.mockRejectedValue({ error_code: 502 });
		emit(harnessEvent("sid", "output", "terminal answer stays"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(2000);
		expect(
			(adapter as unknown as { liveActivities: Map<string, unknown> })
				.liveActivities.size,
		).toBe(0);
		expect(
			bot.sent.filter(({ text }) => text.includes("terminal answer stays")),
		).toHaveLength(1);
		expect(bot.api.deleteMessage.mock.calls.map((call) => call[1])).toEqual([
			oldId,
		]);
		const edits = bot.api.editMessageText.mock.calls.length;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(edits);
		await adapter.stop();
	});

	it("does not exhaust or delete the newer card when an old failed edit settles after a new input", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "first");
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(1000);
		const oldId = liveCardOf(adapter).messageId;
		const originalEdit = bot.api.editMessageText.getMockImplementation();
		if (!originalEdit) throw new Error("Missing edit implementation");
		let reject!: (error: unknown) => void;
		const held = new Promise<void>((_resolve, fail) => {
			reject = fail;
		});
		bot.api.editMessageText
			.mockRejectedValueOnce({ error_code: 502 })
			.mockRejectedValueOnce({ error_code: 502 })
			.mockImplementationOnce(async (_chatId, messageId) => {
				await held;
				return { message_id: messageId };
			});
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "thought", text: "old failed edit" } as never,
		});
		await vi.advanceTimersByTimeAsync(1500);
		await bot.update(42, "new input while edit is in flight");
		reject({ error_code: 502 });
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(500);
		const current = liveCardOf(adapter);
		expect(current.messageId).not.toBe(oldId);
		expect(current.cardExhausted).toBe(false);
		expect(current.statsTimer).toBeDefined();
		expect(
			bot.api.deleteMessage.mock.calls.every((call) => call[1] === oldId),
		).toBe(true);
		await adapter.stop();
	});

	it.each([400, 403])(
		"does not retry a definite freeze rejection %s on progress floods",
		async (code) => {
			vi.useFakeTimers();
			const bot = new MockBot();
			const { adapter, emit } = await startAdapter(bot, await temp());
			await bot.update(42, "/use sid");
			await bot.update(42, "start");
			emit(harnessEvent("sid", "status", "agent_start"));
			await vi.advanceTimersByTimeAsync(1000);
			const card = liveCardOf(adapter);
			bot.api.editMessageText.mockClear();
			bot.api.editMessageText.mockRejectedValue({
				error_code: code,
				description: "definite rejection",
			});
			(
				adapter as unknown as { freezeLiveActivity(card: unknown): void }
			).freezeLiveActivity(card);
			await vi.advanceTimersByTimeAsync(0);
			for (let i = 0; i < 1000; i++)
				emit({
					sessionId: "sid" as SessionId,
					kind: "activity",
					activityEvent: { type: "thought", text: `progress ${i}` } as never,
				});
			await vi.advanceTimersByTimeAsync(60_000);
			expect(bot.api.editMessageText).toHaveBeenCalledTimes(1);
			await adapter.stop();
		},
	);

	it("shares freeze/collapse rate-limit ownership and never waits on card cooldown to deliver the final answer", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "first");
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.advanceTimersByTimeAsync(1000);
		const card = liveCardOf(adapter);
		bot.api.editMessageText.mockClear();
		bot.api.editMessageText.mockRejectedValueOnce({
			error_code: 429,
			parameters: { retry_after: 2 },
		});
		(
			adapter as unknown as { freezeLiveActivity(card: unknown): void }
		).freezeLiveActivity(card);
		await vi.advanceTimersByTimeAsync(0);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(1);
		emit(harnessEvent("sid", "output", "answer during freeze cooldown"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		expect(
			bot.sent.some(({ text }) =>
				text.includes("answer during freeze cooldown"),
			),
		).toBe(true);
		await vi.advanceTimersByTimeAsync(
			cardRetryDeadline(adapter) - Date.now() - 1,
		);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(2);
		expect(bot.edited.at(-1)?.text).toContain("✅ Ход завершён");
		await adapter.stop();
	});

	it("backs off run-card 429 edits and coalesces to the newest state without disabling events", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "Run this once");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const cardActivities = (
			adapter as unknown as {
				liveActivities: Map<string, { renderQueue: Promise<void> }>;
			}
		).liveActivities;
		await cardActivities.values().next().value?.renderQueue;
		bot.api.editMessageText.mockClear();
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Too Many Requests"), {
				error_code: 429,
				description: "Too Many Requests: retry after 209",
				parameters: { retry_after: 209 },
			}),
		);
		const activity = (text: string) =>
			emit({
				sessionId: "sid" as SessionId,
				kind: "activity",
				activityEvent: { type: "thought", text } as never,
			});
		activity("first throttled state");
		await vi.advanceTimersByTimeAsync(500);
		await cardActivities.values().next().value?.renderQueue;
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		for (let index = 0; index < 12; index++) activity(`intermediate ${index}`);
		activity("newest throttled state");
		await cardActivities.values().next().value?.renderQueue;
		await vi.advanceTimersByTimeAsync(
			cardRetryDeadline(adapter) - Date.now() - 1,
		);
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		const queue = (
			adapter as unknown as { queues: Map<number, { failed: boolean }> }
		).queues.get(42);
		expect(queue?.failed).not.toBe(true);
		const sendsBeforeEvent = bot.api.sendMessage.mock.calls.length;
		emit(harnessEvent("sid", "status", "event while card is throttled"));
		await vi.advanceTimersByTimeAsync(40);
		expect(bot.api.sendMessage.mock.calls.length).toBeGreaterThan(
			sendsBeforeEvent,
		);
		await vi.advanceTimersByTimeAsync(1);
		await cardActivities.values().next().value?.renderQueue;
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(2);
		expect(bot.edited.at(-1)?.text).toContain("newest throttled state");
		expect(bot.edited.at(-1)?.text).not.toContain("intermediate 0");
		await adapter.stop();
	});

	it("keeps message_end and final delivery independent of run-card 429 cooldown", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "Run this once");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const activities = (
			adapter as unknown as {
				liveActivities: Map<string, { renderQueue: Promise<void> }>;
			}
		).liveActivities;
		const activity = activities.values().next().value;
		await activity?.renderQueue;
		emit(harnessEvent("sid", "status", "agent_start"));
		await activity?.renderQueue;
		bot.api.editMessageText.mockClear();
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Too Many Requests"), {
				error_code: 429,
				parameters: { retry_after: 209 },
			}),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "thought", text: "before cooldown" } as never,
		});
		await vi.advanceTimersByTimeAsync(500);
		await activity?.renderQueue;
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		emit(harnessEvent("sid", "output", "answer delivered during cooldown"));
		emit(harnessEvent("sid", "status", "message_end"));
		await vi.advanceTimersByTimeAsync(40);
		expect(
			bot.sent.some(({ text }) =>
				text.includes("answer delivered during cooldown"),
			),
		).toBe(true);
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		expect(
			bot.sent.some(({ text }) =>
				text.includes("answer delivered during cooldown"),
			),
		).toBe(true);
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(
			cardRetryDeadline(adapter) - Date.now() - 1,
		);
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		await vi.waitFor(() =>
			expect(bot.api.editMessageText).toHaveBeenCalledTimes(2),
		);
		expect(bot.edited.at(-1)?.text).toContain("✅ Ход завершён");
		await adapter.stop();
	});

	it("defers the final run-card collapse through the cooldown and does not render stale state", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "Run this once");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const activities = (
			adapter as unknown as {
				liveActivities: Map<string, { renderQueue: Promise<void> }>;
			}
		).liveActivities;
		const activity = activities.values().next().value;
		await activity?.renderQueue;
		emit(harnessEvent("sid", "status", "agent_start"));
		await activity?.renderQueue;
		bot.api.editMessageText.mockClear();
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Too Many Requests"), {
				error_code: 429,
				parameters: { retry_after: 209 },
			}),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "thought", text: "before settlement" } as never,
		});
		await vi.advanceTimersByTimeAsync(500);
		await activity?.renderQueue;
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		emit(harnessEvent("sid", "output", "final answer during cooldown"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(40);
		expect(
			bot.sent.some(({ text }) =>
				text.includes("final answer during cooldown"),
			),
		).toBe(true);
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(
			cardRetryDeadline(adapter) - Date.now() - 1,
		);
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		await vi.waitFor(() =>
			expect(bot.api.editMessageText).toHaveBeenCalledTimes(2),
		);
		expect(bot.edited.at(-1)?.text).toContain("✅ Ход завершён");
		await vi.advanceTimersByTimeAsync(1);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(2);
		expect(activities.size).toBe(0);
		await adapter.stop();
	});

	it("invalidates a deferred terminal collapse when a new turn starts", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "first turn");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		type Activity = {
			renderQueue: Promise<void>;
			runCardRetryAfterMs?: number;
			turnGeneration: number;
			finishing: boolean;
			pendingRunCardLifecycle?: string;
			lastText?: string;
			statsTimer?: NodeJS.Timeout;
		};
		const activities = (
			adapter as unknown as { liveActivities: Map<string, Activity> }
		).liveActivities;
		const card = activities.values().next().value as Activity;
		await card.renderQueue;
		emit(harnessEvent("sid", "status", "agent_start"));
		await card.renderQueue;
		bot.api.editMessageText.mockClear();
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Too Many Requests"), {
				error_code: 429,
				parameters: { retry_after: 209 },
			}),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "thought", text: "old turn" } as never,
		});
		await vi.advanceTimersByTimeAsync(500);
		await card.renderQueue;
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(1);
		await card.renderQueue;
		expect(card.pendingRunCardLifecycle).toBe("collapse");
		const generation = card.turnGeneration;
		await bot.update(42, "next turn input");
		expect(card.turnGeneration).toBeGreaterThan(generation);
		expect(card.pendingRunCardLifecycle).toBeUndefined();
		expect(card.finishing).toBe(false);
		emit(harnessEvent("sid", "status", "agent_start"));
		await card.renderQueue;
		const deadline = card.runCardRetryAfterMs as number;
		await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		await vi.waitFor(() =>
			expect(bot.api.editMessageText).toHaveBeenCalledTimes(2),
		);
		expect(activities.get(JSON.stringify([42, "sid"]))).toBe(card);
		expect(card.lastText).not.toContain("✅ Ход завершён");
		expect(card.finishing).toBe(false);
		const keyboard = (
			bot.edited.at(-1)?.options as {
				reply_markup?: { inline_keyboard?: { callback_data?: string }[][] };
			}
		)?.reply_markup?.inline_keyboard;
		expect(
			keyboard
				?.flat()
				.some((button) => button.callback_data?.startsWith("card:")),
		).toBe(true);
		await adapter.stop();
	});

	it("does not let an in-flight old collapse clean up a newer turn", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "first turn");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		type Activity = {
			renderQueue: Promise<void>;
			runCardRetryAfterMs?: number;
			turnGeneration: number;
			finishing: boolean;
			pendingRunCardLifecycle?: string;
			pendingRunCardLifecycleGeneration?: number;
			lastText?: string;
			statsTimer?: NodeJS.Timeout;
		};
		const activities = (
			adapter as unknown as { liveActivities: Map<string, Activity> }
		).liveActivities;
		const card = activities.values().next().value as Activity;
		await card.renderQueue;
		emit(harnessEvent("sid", "status", "agent_start"));
		await card.renderQueue;
		bot.api.editMessageText.mockClear();
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Too Many Requests"), {
				error_code: 429,
				parameters: { retry_after: 209 },
			}),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "thought", text: "old turn" } as never,
		});
		await vi.advanceTimersByTimeAsync(500);
		await card.renderQueue;
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as InputId, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.advanceTimersByTimeAsync(1);
		await card.renderQueue;
		expect(card.pendingRunCardLifecycle).toBe("collapse");
		let startedCollapse!: () => void;
		let releaseCollapse!: () => void;
		const collapseStarted = new Promise<void>((resolve) => {
			startedCollapse = resolve;
		});
		const collapseHeld = new Promise<void>((resolve) => {
			releaseCollapse = resolve;
		});
		const originalEdit = bot.api.editMessageText.getMockImplementation();
		if (!originalEdit) throw new Error("Missing edit API mock");
		bot.api.editMessageText.mockImplementation(async (...args) => {
			if (String(args[2]).startsWith("✅ Ход завершён")) {
				startedCollapse();
				await collapseHeld;
			}
			return originalEdit(...args);
		});
		const deadline = card.runCardRetryAfterMs as number;
		await vi.advanceTimersByTimeAsync(deadline - Date.now());
		await collapseStarted;
		expect(bot.api.editMessageText.mock.calls.at(-1)?.[2]).toMatch(
			/^✅ Ход завершён/,
		);
		const oldGeneration = card.turnGeneration;
		await bot.update(42, "new turn during collapse");
		expect(card.turnGeneration).toBeGreaterThan(oldGeneration);
		expect(card.pendingRunCardLifecycle).toBeUndefined();
		expect(card.finishing).toBe(false);
		emit(harnessEvent("sid", "status", "agent_start"));
		releaseCollapse();
		await card.renderQueue;
		await vi.advanceTimersByTimeAsync(500);
		expect(activities.get(JSON.stringify([42, "sid"]))).toBe(card);
		expect(card.finishing).toBe(false);
		expect(card.lastText).not.toContain("✅ Ход завершён");
		expect(bot.edited.at(-1)?.text).not.toContain("✅ Ход завершён");
		const keyboard = (
			bot.edited.at(-1)?.options as {
				reply_markup?: { inline_keyboard?: { callback_data?: string }[][] };
			}
		)?.reply_markup?.inline_keyboard;
		expect(
			keyboard
				?.flat()
				.some((button) => button.callback_data?.startsWith("card:")),
		).toBe(true);
		expect(card.statsTimer).toBeDefined();
		await adapter.stop();
	});

	it("cancels a delayed run-card retry on shutdown", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "Run this once");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const cardActivities = (
			adapter as unknown as {
				liveActivities: Map<string, { renderQueue: Promise<void> }>;
			}
		).liveActivities;
		await cardActivities.values().next().value?.renderQueue;
		bot.api.editMessageText.mockClear();
		bot.api.editMessageText.mockRejectedValueOnce(
			Object.assign(new Error("Too Many Requests"), {
				error_code: 429,
				parameters: { retry_after: 209 },
			}),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: { type: "thought", text: "throttled" } as never,
		});
		await vi.advanceTimersByTimeAsync(500);
		await cardActivities.values().next().value?.renderQueue;
		expect(bot.api.editMessageText).toHaveBeenCalledOnce();
		const edits = bot.api.editMessageText.mock.calls.length;
		await adapter.stop();
		await vi.advanceTimersByTimeAsync(210_000);
		expect(bot.api.editMessageText).toHaveBeenCalledTimes(edits);
	});

	it("renders the run card with task, latest thought, recent events, and buttons", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "work on the task");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const cardId = bot.lastMessageId as number;
		expect(JSON.stringify(bot.sendOptions.at(-1))).not.toContain("card:");
		expect(bot.sendOptions.at(-1)).toMatchObject({
			disable_notification: true,
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		const activity = (event: Record<string, unknown>) =>
			emit({
				sessionId: "sid" as SessionId,
				kind: "activity",
				activityEvent: event as never,
			});
		activity({
			type: "task",
			goal: "Ship v0.25.0",
			progress: "Worker fixes backups",
			status: "active",
			step: 7,
			limit: 40,
		});
		activity({ type: "thought", text: "Planning async scout launch" });
		for (let index = 1; index <= 3; index++) {
			activity({
				type: "tool_start",
				toolCallId: `read-${index}`,
				summary: `read: src/file-${index}.ts`,
			});
			activity({
				type: "tool_end",
				toolCallId: `read-${index}`,
				failed: false,
			});
		}
		activity({
			type: "tool_start",
			toolCallId: "sh",
			summary: "bash: npm test",
		});
		activity({
			type: "tool_end",
			toolCallId: "sh",
			failed: true,
			detail: "exit 1",
		});
		activity({
			type: "tool_start",
			toolCallId: "wait",
			summary: "⏸ ждёт агентов #a6ff0d6b (до 10 мин)",
		});
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("⏸ ждёт агентов #a6ff0d6b"),
		);
		const text = bot.edited.at(-1)?.text ?? "";
		expect(text.startsWith("⏸ Ход · ")).toBe(true);
		expect(text).toContain("🎯 Ship v0.25.0 · шаг 7/40");
		expect(text).toContain("📝 Worker fixes backups");
		expect(text).toContain("💭 Planning async scout launch");
		expect(text).toContain("📖 3× src/file-3.ts ✓");
		expect(text).toContain("$ npm test → 1");
		expect(bot.edited.at(-1)?.messageId).toBe(cardId);
		activity({
			type: "task",
			goal: "Ship v0.25.0",
			status: "blocked",
			step: 8,
		});
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("❓ ждёт вашего ответа"),
		);
		expect(bot.edited.at(-1)?.text.startsWith("❓ Ход · ")).toBe(true);
		await adapter.stop();
	});

	it("keeps the live card active while completed messages are delivered before settlement", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "long run");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const cardId = bot.lastMessageId as number;
		const sentBefore = bot.sent.length;
		const editsBefore = bot.api.editMessageText.mock.calls.length;
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", "progress note"));
		emit(harnessEvent("sid", "status", "message_end"));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(bot.sent).toHaveLength(sentBefore + 1);
		expect(bot.sent.at(-1)?.text).toContain("progress note");
		expect(
			bot.api.editMessageText.mock.calls
				.slice(editsBefore)
				.some(
					([, messageId, , options]) =>
						messageId === cardId &&
						JSON.stringify(options) ===
							'{"reply_markup":{"inline_keyboard":[]}}',
				),
		).toBe(false);
		const internals = adapter as unknown as {
			liveActivities: Map<string, { messageId: number }>;
			runCardKeyboard(activity: unknown): { inline_keyboard: unknown[][] };
		};
		const card = [...internals.liveActivities.values()].find(
			(activity) => activity.messageId === cardId,
		);
		expect(card).toBeDefined();
		expect(internals.runCardKeyboard(card).inline_keyboard[0]).toHaveLength(2);
		emit(harnessEvent("sid", "status", "agent_settled"));
		expect(internals.runCardKeyboard(card).inline_keyboard).toEqual([]);
		await vi.waitFor(() =>
			expect(bot.sent.some(({ text }) => text.includes("progress note"))).toBe(
				true,
			),
		);
		expect(
			bot.sent.filter(({ text }) => text.includes("progress note")),
		).toHaveLength(1);
		expect(bot.sent.filter(({ text }) => text.includes("Ход · "))).toHaveLength(
			1,
		);
		await adapter.stop();
	});

	it("keeps workflow and management calls off the card and collapses repeated waits", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "coordinate");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		emit(harnessEvent("sid", "status", "agent_start"));
		const activity = (event: Record<string, unknown>) =>
			emit({
				sessionId: "sid" as SessionId,
				kind: "activity",
				activityEvent: event as never,
			});
		activity({
			type: "tool_start",
			toolCallId: "wf",
			summary: "subagent · workflow · secret plan",
		});
		activity({ type: "tool_start", toolCallId: "al", summary: "agent_list" });
		for (const id of ["w1", "w2", "w3"]) {
			activity({
				type: "tool_start",
				toolCallId: id,
				summary: "⏸ ждёт агентов #a6ff0d6b (до 10 мин)",
			});
			activity({ type: "tool_end", toolCallId: id, failed: false });
		}
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain(
				"3× ⏸ ждёт агентов #a6ff0d6b (до 10 мин) ✓",
			),
		);
		const text = bot.edited.at(-1)?.text ?? "";
		expect(text).not.toContain("secret plan");
		expect(text).not.toContain("workflow");
		expect(text).not.toContain("agent_list");
		await adapter.stop();
	});

	it("disables card buttons outside a live run and guards stop and report", async () => {
		let capabilities: readonly import("../src/core/errors.js").Capability[] =
			[];
		const bot = new MockBot();
		const { adapter, emit, requests } = await startAdapter(bot, await temp(), {
			capabilitiesFor: () => capabilities,
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "guarded run");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const cardId = bot.lastMessageId as number;
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.waitFor(() =>
			expect(JSON.stringify(bot.edited.at(-1)?.options)).toContain("card:"),
		);
		const options = bot.edited.at(-1)?.options;
		const stop = callbackData(options, "card:stop:");
		const report = callbackData(options, "card:report:");
		await bot.callback(42, stop, cardId);
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain(
				"Прерывание этой сессии не поддерживается.",
			),
		);
		expect(requests.some(({ kind }) => kind === "cancel_current")).toBe(false);
		// A repeated ordinary notice is shown again, not swallowed as a duplicate.
		await bot.callback(42, report, cardId);
		await bot.callback(42, stop, cardId);
		await vi.waitFor(() =>
			expect(
				(bot.edited.at(-1)?.text ?? "").split(
					"Прерывание этой сессии не поддерживается.",
				).length - 1,
			).toBe(2),
		);
		capabilities = ["harness.cancel"];
		await bot.callback(42, stop, cardId);
		expect(requests.some(({ kind }) => kind === "cancel_current")).toBe(true);
		const submits = () =>
			requests.filter(({ kind }) => kind === "submit").length;
		const before = submits();
		// The report above started the 60 s debounce window.
		await bot.callback(42, report, cardId);
		await bot.callback(42, report, cardId);
		expect(submits()).toBe(before);
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(JSON.stringify(bot.edited.at(-1)?.options)).not.toContain("card:"),
		);
		await bot.callback(42, stop, cardId);
		expect(
			requests.filter(({ kind }) => kind === "cancel_current"),
		).toHaveLength(1);
		await adapter.stop();
	});

	it("shows parallel agents, whom the parent waits for, and a reviewer verdict on the card", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "parallel agents");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		emit(harnessEvent("sid", "status", "agent_start"));
		const activity = (event: Record<string, unknown>) =>
			emit({
				sessionId: "sid" as SessionId,
				kind: "activity",
				activityEvent: event as never,
			});
		activity({
			type: "notification",
			text: `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
				kind: "pi-subagents.async-status-snapshot",
				runs: [
					{
						id: "a6ff0d6b-1",
						kind: "subagent",
						label: "worker",
						state: "running",
					},
					{
						id: "b7120000-2",
						kind: "subagent",
						label: "worker",
						state: "running",
					},
					{
						id: "24fee3a4-3",
						kind: "subagent",
						label: "reviewer",
						state: "complete",
					},
				],
			})}`,
			level: "status",
		});
		activity({
			type: "tool_start",
			toolCallId: "wait",
			summary: "⏸ ждёт агентов #a6ff0d6b (до 10 мин)",
		});
		activity({
			type: "agent_notice",
			text: "Background task completed: **reviewer**\n\n## Review\n\n**APPROVE**",
		});
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("✅ reviewer #24fee3a4"),
		);
		const text = bot.edited.at(-1)?.text ?? "";
		expect(text).toContain("🤖 Агенты · 2 работают параллельно");
		expect(text).toContain("🟢 worker #a6ff0d6b");
		expect(text).toContain("🟢 worker #b7120000");
		expect(text).toContain("APPROVE");
		expect(text).toContain("⏸ родитель ждёт: worker #a6ff0d6b");
		expect(text.startsWith("⏸ Ход · ")).toBe(true);
		await adapter.stop();
	});

	it("clears the agents section when the snapshot widget is cleared or Pi restarts", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "board lifecycle");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		emit(harnessEvent("sid", "status", "agent_start"));
		const widget = (text: string) =>
			emit({
				sessionId: "sid" as SessionId,
				kind: "activity",
				activityEvent: {
					type: "notification",
					text,
					level: "status",
					widgetKey: "subagent-async",
				} as never,
			});
		widget(
			`PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
				kind: "pi-subagents.async-status-snapshot",
				runs: [
					{
						id: "a6ff0d6b-1",
						kind: "subagent",
						label: "worker",
						state: "running",
					},
				],
			})}`,
		);
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("🟢 worker #a6ff0d6b"),
		);
		widget("");
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).not.toContain("🤖 Агенты"),
		);
		widget(
			`PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
				kind: "pi-subagents.async-status-snapshot",
				runs: [
					{
						id: "b7120000-1",
						kind: "subagent",
						label: "worker",
						state: "running",
					},
				],
			})}`,
		);
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("🟢 worker #b7120000"),
		);
		emit(harnessEvent("sid", "status", "harness_restarting"));
		emit(harnessEvent("sid", "status", "agent_start"));
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text ?? "").not.toContain("#b7120000"),
		);
		await adapter.stop();
	});

	it("redacts subagent status notifications into the attributed bubble only", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "attribute notification");
		await vi.waitFor(() => expect(bot.sent.at(-1)?.text).toContain("Ход · "));
		const bubbleId = bot.lastMessageId;
		emit(harnessEvent("sid", "status", "agent_start"));
		const secret = "NOTIFICATION_SENTINEL_9274";
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: {
				type: "notification",
				text: `Pi: PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
					kind: "pi-subagents.async-status-snapshot",
					runs: [
						{ kind: "subagent", label: "worker", state: "queued", id: secret },
					],
				})}`,
			},
		});
		await vi.waitFor(() =>
			expect(bot.edited.some(({ text }) => text.includes("⏳ worker"))).toBe(
				true,
			),
		);
		const payloads = [
			...bot.api.sendMessage.mock.calls.map(([, text]) => String(text)),
			...bot.api.editMessageText.mock.calls.map(([, , text]) => String(text)),
		];
		expect(payloads.join("\n")).not.toContain(secret);
		expect(log.mock.calls.flat().join(" ")).not.toContain(secret);
		expect(
			bot.api.sendMessage.mock.calls.some(([, text]) =>
				String(text).startsWith("Pi: "),
			),
		).toBe(false);
		expect(
			bot.api.editMessageText.mock.calls.some(([, id]) => id !== bubbleId),
		).toBe(false);
		await adapter.stop();
		log.mockRestore();
	});

	it("hides an un-attributed status notification without creating a message or bubble", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const sends = bot.api.sendMessage.mock.calls.length;
		emit(harnessEvent("sid", "status", "agent_start"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "activity",
			activityEvent: {
				type: "notification",
				text: 'PI_SUBAGENT_ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot","runs":[{"kind":"subagent","label":"scout","state":"running","id":"BACKGROUND_SENTINEL"}]}',
			},
		});
		expect(bot.api.sendMessage.mock.calls).toHaveLength(sends);
		expect(bot.api.editMessageText).not.toHaveBeenCalled();
		expect(
			bot.sent.some(({ text }) => text.includes("BACKGROUND_SENTINEL")),
		).toBe(false);
		await adapter.stop();
	});

	it("does not send a Telegram answer when a turn contains only an internal widget", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const messagesBeforeTurn = bot.sent.length;
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(
			harnessEvent(
				"sid",
				"output",
				'PI_SUBAGENT_ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot"}',
			),
		);
		emit(harnessEvent("sid", "output", "   \n"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(bot.sent).toHaveLength(messagesBeforeTurn);
		await adapter.stop();
	});

	it("does not send an overflow notice when the buffered output is only internal widgets", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const messagesBeforeTurn = bot.sent.length;
		emit(harnessEvent("sid", "status", "agent_start"));
		const snapshot =
			'PI_SUBAGENT_ASYNC_JSON:{"kind":"pi-subagents.async-status-snapshot"}\n';
		emit(harnessEvent("sid", "output", snapshot.repeat(500)));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(bot.sent).toHaveLength(messagesBeforeTurn);
		await adapter.stop();
	});

	it("reports overflow when padded prose diverges from a streamed widget prefix", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "agent_start"));
		emit(harnessEvent("sid", "output", " ".repeat(33_000)));
		emit(harnessEvent("sid", "output", "P"));
		emit(harnessEvent("sid", "output", "rose\nVisible\n"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.filter(({ text }) =>
					text.includes(
						"Additional output omitted because the response reached the queue limit",
					),
				),
			).toHaveLength(1),
		);
		await adapter.stop();
	});

	it("formats assistant Markdown safely and keeps input acknowledgements literal", async () => {
		const bot = new MockBot();
		let emitEvent!: (event: HarnessEvent) => void;
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "submit")
					emitEvent({
						sessionId: request.sessionId,
						kind: "input",
						inputEvent: { inputId: "input-1" as never, state: "accepted" },
					});
				return result(request);
			},
		});
		emitEvent = emit;
		await bot.update(42, "/use sid");
		await bot.update(42, "send this");
		const assistantOutput = [
			"**bold** *italic* ~~strike~~ `inline <code>`",
			"```ts",
			'const value = "<tag>";',
			"```",
			'raw <b>HTML</b> & text [unsafe](javascript:alert(1)) [safe](https://example.com/?x=1&y=2) [mail](mailto:user@example.com) [\u0060x\u0060](https://example.com) [code](https://example.com/\u0060x\u0060) **\u0060x\u0060** [malformed](https://example.com/" onload="x) *crossed ~~markup* stays~~ readable* unclosed **formatting',
		].join("\n");
		emit(harnessEvent("sid", "output", assistantOutput));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(bot.sent.some(({ text }) => text.includes("<b>bold</b>"))).toBe(
				true,
			),
		);
		const acceptanceUpdates = bot.edited.filter(({ text }) =>
			text.includes("input-1"),
		);
		expect(
			acceptanceUpdates.some(({ text }) =>
				text.includes("Input input-1: accepted"),
			),
		).toBe(true);
		const commandReplyIndex = bot.sent.findIndex(({ text }) =>
			text.startsWith("Выбрана"),
		);
		expect(commandReplyIndex).toBeGreaterThanOrEqual(0);
		expect(bot.sendOptions[commandReplyIndex]).not.toMatchObject({
			parse_mode: "HTML",
		});
		const outputIndex = bot.sent.findIndex(({ text }) =>
			text.includes("<b>bold</b>"),
		);
		const output = bot.sent[outputIndex];
		const options = bot.sendOptions[outputIndex] as {
			entities?: readonly { type: string; offset: number; length: number }[];
			parse_mode?: string;
		};
		expect(output?.text).toContain("<b>bold</b> <i>italic</i> <s>strike</s>");
		expect(output?.text).toContain("<code>inline &lt;code&gt;</code>");
		expect(output?.text).toContain(
			"<pre>const value = &quot;&lt;tag&gt;&quot;;\n</pre>",
		);
		expect(output?.text).toContain("raw &lt;b&gt;HTML&lt;/b&gt; &amp; text");
		expect(output?.text).toContain(
			'<a href="https://example.com/?x=1&amp;y=2">safe</a>',
		);
		expect(output?.text).toContain(
			'<a href="mailto:user@example.com">mail</a>',
		);
		expect(output?.text).not.toContain('<a href="javascript:');
		expect(output?.text).not.toContain("HARNESSDMD");
		expect(output?.text).not.toContain("<b><code>");
		expect(output?.text).not.toContain(
			'<a href="https://example.com/" onload=',
		);
		expect(telegramBody(output?.text ?? "")).toContain("unsafe");
		expect(telegramBody(output?.text ?? "")).toContain("unclosed");
		expect(output?.text).not.toContain("<i>crossed");
		expect(output?.text).not.toContain("<s>markup");
		expect(options.parse_mode).toBe("HTML");
		expect(options.entities).toBeUndefined();
		expect(hasSessionFooter(output?.text ?? "", "sid")).toBe(true);
		await adapter.stop();
	});

	it("splits long assistant tables and blockquotes into balanced HTML chunks", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const rows = Array.from(
			{ length: 60 },
			(_, index) => `| **Ключ ${index}** | значение ${"x".repeat(40)} |`,
		);
		const quote = Array.from(
			{ length: 60 },
			(_, index) => `> строка цитаты ${index} ${"q".repeat(50)}`,
		);
		const assistantOutput = [
			"### Таблица",
			"| Параметр | Значение |",
			"|---|---|",
			...rows,
			"",
			...quote,
		].join("\n");
		emit(harnessEvent("sid", "output", assistantOutput));
		emit(harnessEvent("sid", "status", "agent_settled"));
		let chunks: typeof bot.sent = [];
		await vi.waitFor(() => {
			chunks = bot.sent.filter(({ text }) => hasSessionFooter(text, "sid"));
			expect(chunks.length).toBeGreaterThanOrEqual(2);
		});
		for (const { text } of chunks) {
			expect(telegramVisibleText(text).length).toBeLessThanOrEqual(4096);
			const stack: string[] = [];
			for (const [, closing, name] of text.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
				if (closing) expect(stack.pop()).toBe(name);
				else stack.push(name ?? "");
			}
			expect(stack).toEqual([]);
			expect(text).not.toContain("|---");
			expect(text).not.toMatch(/(^|\n)&gt; /);
		}
		const all = chunks.map(({ text }) => text).join("");
		expect(all).toContain("<b>Таблица</b>");
		expect(all).toContain(`• <b>Ключ 59</b> — значение ${"x".repeat(40)}`);
		expect(all).toContain("<blockquote>строка цитаты 0");
		const quoted = chunks.filter(({ text }) => text.includes("строка цитаты"));
		expect(quoted.length).toBeGreaterThanOrEqual(2);
		for (const { text } of quoted) expect(text).toContain("<blockquote>");
		await adapter.stop();
	});

	it("resends an answer as plain text once when Telegram cannot parse its HTML", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const original = bot.api.sendMessage.getMockImplementation();
		let htmlAttempts = 0;
		bot.api.sendMessage.mockImplementation(
			async (chatId, text, other, signal) => {
				const options = other as { parse_mode?: string } | undefined;
				if (options?.parse_mode === "HTML" && text.includes("broken")) {
					htmlAttempts++;
					throw Object.assign(new Error("Bad Request"), {
						error_code: 400,
						description:
							"Bad Request: can't parse entities: Unsupported start tag at byte offset 3",
					});
				}
				return original?.(chatId, text, other, signal);
			},
		);
		emit(harnessEvent("sid", "output", "### broken **answer** & <x>"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(bot.sent.some(({ text }) => text.includes("broken"))).toBe(true),
		);
		expect(htmlAttempts).toBe(1);
		const index = bot.sent.findIndex(({ text }) => text.includes("broken"));
		expect(bot.sent[index]?.text).toBe("broken answer & <x>\n\nsid");
		const options = bot.sendOptions[index] as {
			parse_mode?: string;
			entities?: readonly { type: string; offset: number; length: number }[];
		};
		expect(options.parse_mode).toBeUndefined();
		expect(options.entities).toEqual([
			{ type: "code", offset: "broken answer & <x>\n\n".length, length: 3 },
		]);
		emit(harnessEvent("sid", "output", "next **answer**"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => text.includes("next <b>answer</b>")),
			).toBe(true),
		);
		await adapter.stop();
	});

	it("does not resend as plain text for other Telegram rejections", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		let attempts = 0;
		bot.api.sendMessage.mockImplementation(async () => {
			attempts++;
			throw Object.assign(new Error("Bad Request"), {
				error_code: 400,
				description: "Bad Request: chat not found",
			});
		});
		emit(harnessEvent("sid", "output", "**answer**"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() => expect(attempts).toBe(1));
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(attempts).toBe(1);
		await adapter.stop();
	});

	it("deduplicates identical session errors until successful recovery", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		for (let index = 0; index < 3; index++)
			emit(harnessEvent("sid", "error", "RPC event stream failed"));
		emit(harnessEvent("sid", "error", "different extension error"));
		emit(harnessEvent("sid", "status", "harness_recovered"));
		for (let index = 0; index < 2; index++)
			emit(harnessEvent("sid", "error", "RPC event stream failed"));
		await vi.waitFor(() =>
			expect(
				bot.sent.filter(({ text }) =>
					telegramBody(text).startsWith("Pi error:"),
				),
			).toHaveLength(3),
		);
		expect(
			bot.sent
				.map(({ text }) => telegramBody(text))
				.filter((text) => text.startsWith("Pi error:")),
		).toEqual([
			"Pi error: RPC event stream failed",
			"Pi error: different extension error",
			"Pi error: RPC event stream failed",
		]);
		await adapter.stop();
	});

	it("notifies only real anomalies, coalesced per kind, and folds stops into one Russian message", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const anomaly = (
			fields: Partial<NonNullable<HarnessEvent["anomalyEvent"]>>,
		): HarnessEvent => ({
			sessionId: "sid" as SessionId,
			kind: "anomaly",
			anomalyEvent: {
				kind: "invalid_json",
				action: "skipped",
				harnessRunning: true,
				ref: "ref00000",
				head: "journal only head",
				...fields,
			},
		});
		const start = bot.sent.length;
		// Healthy tolerance: journal only.
		emit(
			anomaly({
				kind: "oversized_record",
				action: "handled",
				recordType: "agent_end",
				bytes: 5 * 1024 * 1024,
			}),
		);
		emit(anomaly({ kind: "prompt_held", action: "held_prompt" }));
		// A record cut while harnessd itself stops Pi: journal only.
		emit(
			anomaly({
				kind: "truncated_record",
				harnessRunning: false,
				stopRequested: true,
				ref: "eeee0001",
				recordType: "agent_end",
				bytes: 100,
			}),
		);
		// A real problem: one notice for three occurrences within the minute.
		emit(anomaly({ ref: "aaaa0001", bytes: 12 }));
		emit(anomaly({ ref: "aaaa0002" }));
		emit(anomaly({ ref: "aaaa0003" }));
		// Pi stopping: the cut record is folded into the single stop message.
		emit(
			anomaly({
				kind: "truncated_record",
				harnessRunning: false,
				ref: "cccc0001",
				recordType: "agent_end",
				bytes: 300,
			}),
		);
		emit({
			sessionId: "sid" as SessionId,
			kind: "error",
			// The Russian text comes from the reason code, not this English detail.
			text: "Pi went away with SIGKILL (reworded)",
			fatal: true,
			stop: { reason: "process_exited", exit: "SIGKILL" },
		});
		await vi.waitFor(() =>
			expect(
				bot.sent.slice(start).some(({ text }) => text.includes("cccc0001")),
			).toBe(true),
		);
		await new Promise((resolve) => setTimeout(resolve, 30));
		const bodies = bot.sent.slice(start).map(({ text }) => telegramBody(text));
		expect(bodies).toEqual([
			[
				"Pi прислал строку RPC, которая не является JSON (12 Б).",
				"harnessd пропустил эту запись.",
				"Pi продолжает работать.",
				"Журнал: harnessd, ref aaaa0001.",
			].join("\n"),
			[
				"Сессия остановлена: процесс завершился (SIGKILL).",
				"Последняя запись RPC оборвалась (agent_end, 300 Б) и пропущена.",
				"Журнал: harnessd, ref cccc0001.",
			].join("\n"),
		]);
		expect(bodies.join("\n")).not.toContain("journal only head");
		expect(bodies.join("\n")).not.toContain("eeee0001");
		await adapter.stop();
	});

	it("reports a prompt Pi rejected with exactly one Russian chat message", async () => {
		const bot = new MockBot();
		let emitEvent!: (event: HarnessEvent) => void;
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind !== "submit") return result(request);
				const inputId = "input-rejected" as InputId;
				emitEvent({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: { inputId, state: "pending" },
				});
				emitEvent({
					sessionId: "sid" as SessionId,
					kind: "anomaly",
					anomalyEvent: {
						kind: "prompt_rejected",
						action: "failed_input",
						harnessRunning: true,
						ref: "dddd0001",
						detail: "Agent is busy",
					},
				});
				emitEvent({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: {
						inputId,
						state: "failed",
						// Reworded English detail: Russian text comes from the reason code.
						detail: "Prompt refused by Pi (Agent is busy)",
						failure: { reason: "prompt_rejected", text: "Agent is busy" },
					},
				});
				return {
					requestId: request.requestId,
					ok: false,
					error: {
						code: "INPUT_NOT_DELIVERED",
						message: "Prompt refused by Pi (Agent is busy)",
						inputId,
						failure: { reason: "prompt_rejected", text: "Agent is busy" },
					},
				};
			},
		});
		emitEvent = emit;
		await bot.update(42, "/use sid");
		const start = bot.sent.length;
		await bot.update(42, "please answer");
		await vi.waitFor(() =>
			expect(
				bot.sent.slice(start).some(({ text }) => text.includes("отклонил")),
			).toBe(true),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		const messages = bot.sent
			.slice(start)
			.map(({ text }) => telegramBody(text))
			// The live run card is edited in place, not a chat message about the failure.
			.filter((text) => !text.startsWith("⏳ Ход"));
		expect(messages).toEqual([
			"Ввод input-rejected: не принят — Pi отклонил сообщение: Agent is busy",
		]);
		await adapter.stop();
	});

	it("presents a fatal stop of a non-Pi session without naming Pi", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const start = bot.sent.length;
		emit({
			sessionId: "sid" as SessionId,
			kind: "error",
			text: "Claude protocol error",
			fatal: true,
			stop: { reason: "stream_corrupted" },
		});
		await vi.waitFor(() =>
			expect(
				bot.sent.slice(start).some(({ text }) => text.includes("остановлен")),
			).toBe(true),
		);
		const bodies = bot.sent
			.slice(start)
			.map(({ text }) => telegramBody(text))
			.join("\n");
		expect(bodies).toContain(
			"Сессия остановлена: поток протокола сессии повреждён.",
		);
		expect(bodies).not.toMatch(/\bPi\b/);
		await adapter.stop();
	});

	it.each<[InputFailure, string, string]>([
		[{ reason: "canceled" }, "Отменено пользователем", "отменён пользователем"],
		[
			{ reason: "hold_timeout" },
			"Не отправлено: Pi долго сжимал контекст",
			"не отправлен — Pi слишком долго сжимал контекст",
		],
		[
			{ reason: "held_and_stopped" },
			"Не отправлено: Pi остановился",
			"не отправлен — Pi остановился, пока сообщение ждало конца сжатия",
		],
	])(
		"shows the run-card status of a not-delivered input by its reason %o",
		async (failure, status, line) => {
			const bot = new MockBot();
			const inputId = "input-unsent" as InputId;
			const { adapter } = await startAdapter(bot, await temp(), {
				dispatch: async (request) =>
					request.kind === "submit"
						? {
								requestId: request.requestId,
								ok: false,
								error: {
									code: "INPUT_NOT_DELIVERED",
									message: "some English detail",
									inputId,
									failure,
								},
							}
						: result(request),
			});
			await bot.update(42, "/use sid");
			await bot.update(42, "held text");
			await vi.waitFor(() =>
				expect(bot.edited.some(({ text }) => text.includes(status))).toBe(true),
			);
			const card = bot.edited.at(-1)?.text ?? "";
			expect(card).toContain(status);
			expect(card).toContain(`Ввод ${inputId}: ${line}`);
			expect(card).not.toContain("Pi не принял сообщение");
			expect(card).not.toContain("some English detail");
			await adapter.stop();
		},
	);

	it.each(["event first", "result first"] as const)(
		"shows a not-delivered input line once on the card (%s)",
		async (order) => {
			const bot = new MockBot();
			const inputId = "input-once" as InputId;
			const failure: InputFailure = { reason: "hold_timeout" };
			let emitEvent!: (event: HarnessEvent) => void;
			const failed = () =>
				emitEvent({
					sessionId: "sid" as SessionId,
					kind: "input",
					inputEvent: {
						inputId,
						state: "failed",
						detail: "English detail",
						failure,
					},
				});
			const { adapter, emit } = await startAdapter(bot, await temp(), {
				dispatch: async (request) => {
					if (request.kind !== "submit") return result(request);
					emitEvent({
						sessionId: "sid" as SessionId,
						kind: "input",
						inputEvent: { inputId, state: "pending" },
					});
					if (order === "event first") failed();
					else setTimeout(failed, 20);
					return {
						requestId: request.requestId,
						ok: false,
						error: {
							code: "INPUT_NOT_DELIVERED",
							message: "English detail",
							inputId,
							failure,
						},
					};
				},
			});
			emitEvent = emit;
			await bot.update(42, "/use sid");
			await bot.update(42, "held text");
			const line = `Ввод ${inputId}: не отправлен — Pi слишком долго сжимал контекст`;
			await vi.waitFor(() =>
				expect(bot.edited.some(({ text }) => text.includes(line))).toBe(true),
			);
			await new Promise((resolve) => setTimeout(resolve, 1200));
			const card = bot.edited.at(-1)?.text ?? "";
			expect(card.split(line).length - 1).toBe(1);
			await adapter.stop();
		},
	);

	it("keeps repeated input states in event order with intervening output and status", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-X" as never, state: "accepted" },
		});
		emit(harnessEvent("sid", "output", "answer"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-X" as never, state: "completed" },
		});
		emit(harnessEvent("sid", "status", "agent_settled"));
		const eventMessages = () =>
			bot.sent
				.filter(
					({ chatId, text }) => chatId === 42 && hasSessionFooter(text, "sid"),
				)
				.map(({ text }) => telegramBody(text));
		await vi.waitFor(() => expect(eventMessages()).toHaveLength(2));
		expect(eventMessages()).toEqual(["answer", "Ввод input-X: completed"]);
		expect(eventMessages()).not.toContain("Ввод input-X: accepted");
		await adapter.stop();
	});

	it("coalesces deltas and suppresses queued output after a chat selects a different session", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		bot.api.sendMessage.mockImplementation(async (chatId, text, other) => {
			if (telegramBody(text) === "in-flight") await gate;
			bot.sent.push({ chatId, text });
			bot.sendOptions.push(other);
		});
		emit(harnessEvent("sid", "output", "in-flight"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.api.sendMessage.mock.calls.some(
					([chatId, text]) =>
						chatId === 42 && telegramBody(text) === "in-flight",
				),
			).toBe(true),
		);
		emit(harnessEvent("sid", "output", "stale queued"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await bot.update(42, "/use other");
		release();
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(
			bot.sent.some(({ text }) => telegramBody(text) === "stale queued"),
		).toBe(false);
		emit(harnessEvent("other", "output", "delta-a"));
		emit(harnessEvent("other", "output", "delta-b"));
		emit(harnessEvent("other", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => telegramBody(text) === "delta-adelta-b"),
			).toBe(true),
		);
		const longOutput = `${"y".repeat(4080)}\n${"y".repeat(4920)}`;
		emit(harnessEvent("other", "output", longOutput));
		emit(harnessEvent("other", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.filter(
					({ chatId, text }) =>
						chatId === 42 && telegramBody(text).includes("y"),
				),
			).toHaveLength(3),
		);
		const chunks = bot.sent.filter(
			({ chatId, text }) => chatId === 42 && telegramBody(text).includes("y"),
		);
		expect(
			chunks.every(
				({ text }) =>
					telegramVisibleText(text).length <= 4096 &&
					hasSessionFooter(text, "other"),
			),
		).toBe(true);
		for (const message of chunks) {
			const options = bot.sendOptions[bot.sent.indexOf(message)] as {
				parse_mode?: string;
			};
			expect(options.parse_mode).toBe("HTML");
			expect(message.text).toContain("<code>other</code>");
		}
		expect(chunks.map(({ text }) => telegramBody(text)).join("")).toBe(
			longOutput,
		);
		const unicodeReply = `x${"🙂".repeat(2200)}`;
		emit(harnessEvent("other", "output", unicodeReply));
		emit(harnessEvent("other", "status", "agent_settled"));
		let unicodeParts: typeof bot.sent = [];
		await vi.waitFor(() => {
			unicodeParts = bot.sent.filter(
				({ chatId, text }) => chatId === 42 && text.includes("🙂"),
			);
			expect(unicodeParts).toHaveLength(2);
		});
		expect(
			unicodeParts.map(
				({ text }) => text.match(/<code>other<\/code> · (\d+\/\d+)$/)?.[1],
			),
		).toEqual(["1/2", "2/2"]);
		expect(unicodeParts.map(({ text }) => telegramBody(text)).join("")).toBe(
			unicodeReply,
		);
		for (const { text } of unicodeParts) {
			const body = telegramBody(text);
			expect(telegramVisibleText(text).length).toBeLessThanOrEqual(4096);
			for (let index = 0; index < body.length; index++) {
				const codePoint = body.charCodeAt(index);
				if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
					expect(body.charCodeAt(index + 1)).toBeGreaterThanOrEqual(0xdc00);
					expect(body.charCodeAt(index + 1)).toBeLessThanOrEqual(0xdfff);
					index++;
				} else expect(codePoint < 0xdc00 || codePoint > 0xdfff).toBe(true);
			}
		}
		const fenced =
			"```ts\n" +
			"z".repeat(8500) +
			"\n``` [link](https://example.com/" +
			"q".repeat(800) +
			")";
		const beforeFence = bot.sent.length;
		emit(harnessEvent("other", "output", fenced));
		emit(harnessEvent("other", "status", "agent_settled"));
		let fenceParts: typeof bot.sent = [];
		await vi.waitFor(() => {
			fenceParts = bot.sent
				.slice(beforeFence)
				.filter(({ text }) => text.includes("<pre>"));
			expect(fenceParts.length).toBeGreaterThan(1);
		});
		expect(fenceParts.map(({ text }) => telegramBody(text)).join("")).toBe(
			`${"z".repeat(8500)}\n link`,
		);
		for (const { text } of fenceParts) {
			expect(telegramVisibleText(text).length).toBeLessThanOrEqual(4096);
			expect((text.match(/<pre>/g) ?? []).length).toBe(1);
			expect((text.match(/<\/pre>/g) ?? []).length).toBe(1);
			expect(text).not.toContain("HARNESSDMD");
		}
		await adapter.stop();
	});

	it("recovers the drain after it skips only events for the previously selected session", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "output", "stale A"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await bot.update(42, "/use other");
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(bot.sent.some(({ text }) => telegramBody(text) === "stale A")).toBe(
			false,
		);
		emit(harnessEvent("other", "output", "current B"));
		emit(harnessEvent("other", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) => telegramBody(text) === "current B"),
			).toBe(true),
		);
		await adapter.stop();
	});

	it("bounds overflow and isolates a blocked recipient from another chat", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(43, "/use sid");
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		bot.api.sendMessage.mockImplementation(async (chatId, text) => {
			if (chatId === 42 && hasSessionFooter(text, "sid")) await gate;
			bot.sent.push({ chatId, text });
		});
		for (let i = 0; i < 45; i++) emit(harnessEvent("sid", "status", "unknown"));
		await vi.waitFor(() =>
			expect(
				bot.api.sendMessage.mock.calls.some(
					([chatId, text]) =>
						chatId === 43 && telegramBody(text) === "Статус сессии изменился.",
				),
			).toBe(true),
		);
		release();
		await vi.waitFor(() =>
			expect(
				bot.sent.some(
					({ chatId, text }) =>
						chatId === 42 && text.includes("notifications were omitted"),
				),
			).toBe(true),
		);
		expect(bot.sent.filter(({ chatId }) => chatId === 42)).toHaveLength(26);
		await adapter.stop();
	});

	it("delivers an overflow notice to a switched background recipient", async () => {
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		await bot.update(42, "run that will overflow");
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "pending" },
		});
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "accepted" },
		});
		emit(harnessEvent("sid", "status", "agent_start"));
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		bot.api.sendMessage.mockImplementation(async (chatId, text, options) => {
			if (chatId === 42 && telegramBody(text) === "Session status changed.")
				await gate;
			bot.sent.push({ chatId, text });
			bot.sendOptions.push(options);
		});
		emit(harnessEvent("sid", "status", "unknown"));
		await vi.waitFor(() =>
			expect(
				bot.api.sendMessage.mock.calls.some(
					([chatId, text]) =>
						chatId === 42 && telegramBody(text) === "Статус сессии изменился.",
				),
			).toBe(true),
		);
		for (let index = 0; index < 45; index++)
			emit(harnessEvent("sid", "status", "unknown"));
		const queues = (
			adapter as unknown as {
				queues: Map<number, { overflowNotices: Set<string> }>;
			}
		).queues;
		await vi.waitFor(() =>
			expect(queues.get(42)?.overflowNotices.size).toBe(1),
		);
		await bot.update(42, "/use other");
		emit(harnessEvent("sid", "output", "x".repeat(33_000)));
		emit(harnessEvent("sid", "status", "agent_settled"));
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: { inputId: "input-1" as never, state: "completed" },
		});
		release();
		const waitForEventQueue = (
			adapter as unknown as {
				waitForEventQueue: (chatId: number) => Promise<boolean>;
			}
		).waitForEventQueue.bind(adapter);
		await waitForEventQueue(42);
		const noticeIndex = bot.sent.findIndex(({ text }) =>
			text.includes("Additional notifications were omitted"),
		);
		expect(noticeIndex).toBeGreaterThanOrEqual(0);
		expect(bot.sendOptions[noticeIndex]).toMatchObject({
			reply_markup: {
				inline_keyboard: [[{ text: "Переключиться на эту сессию" }]],
			},
		});
		await adapter.stop();
	});

	it("keeps congestion notices scoped to each omitted session and delivery context", async () => {
		const bot = new MockBot();
		const { adapter } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const enqueue = (
			adapter as unknown as {
				enqueue: (
					chatId: number,
					sessionId: SessionId,
					text: string,
					input:
						| { readonly inputId: string; readonly state: string }
						| undefined,
					output: boolean,
					background: boolean,
				) => void;
			}
		).enqueue.bind(adapter);
		for (let index = 0; index < 25; index++)
			enqueue(
				42,
				"sid" as SessionId,
				`A output ${index}`,
				undefined,
				true,
				false,
			);
		for (let index = 0; index < 8; index++)
			enqueue(
				42,
				"sid" as SessionId,
				`A input ${index}`,
				{ inputId: `A-${index}`, state: "accepted" },
				false,
				false,
			);
		enqueue(
			42,
			"other" as SessionId,
			"B input",
			{ inputId: "B-0", state: "accepted" },
			false,
			false,
		);
		for (let index = 0; index < 23; index++)
			enqueue(
				42,
				"sid" as SessionId,
				`A refill ${index}`,
				undefined,
				true,
				false,
			);
		enqueue(
			42,
			"other" as SessionId,
			"B background output",
			undefined,
			true,
			true,
		);
		const waitForEventQueue = (
			adapter as unknown as {
				waitForEventQueue: (chatId: number) => Promise<boolean>;
			}
		).waitForEventQueue.bind(adapter);
		await waitForEventQueue(42);
		const notices = bot.sent
			.map((message, index) => ({ message, options: bot.sendOptions[index] }))
			.filter(({ message }) =>
				message.text.includes("Additional notifications were omitted"),
			);
		expect(notices).toHaveLength(2);
		const noticeA = notices.find(({ message }) => message.text.includes("sid"));
		const noticeB = notices.find(({ message }) =>
			message.text.includes("other"),
		);
		expect(noticeA?.message.text).toContain("sid");
		expect(noticeB?.message.text).toContain("other");
		expect(noticeA?.options).not.toHaveProperty("reply_markup");
		expect(noticeB?.options).toMatchObject({
			reply_markup: {
				inline_keyboard: [[{ text: "Переключиться на эту сессию" }]],
			},
		});
		const selectIntents = (
			adapter as unknown as {
				selectIntents: Map<string, { sessionId: SessionId }>;
			}
		).selectIntents;
		expect(
			[...selectIntents.values()].map(({ sessionId }) => sessionId),
		).toContain("other");
		await adapter.stop();
	});

	it("preserves uncertain input IDs when output saturates the notification queue", async () => {
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		bot.api.sendMessage.mockImplementation(async (chatId, text) => {
			if (telegramBody(text) === "first output") await gate;
			bot.sent.push({ chatId, text });
		});
		emit(harnessEvent("sid", "output", "first output"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.api.sendMessage.mock.calls.some(
					([, text]) => telegramBody(text) === "first output",
				),
			).toBe(true),
		);
		await new Promise((resolve) => setTimeout(resolve, 60));
		for (let index = 0; index < 40; index++) {
			emit(harnessEvent("sid", "output", `output ${index}`));
			emit(harnessEvent("sid", "status", "agent_settled"));
		}
		emit({
			sessionId: "sid" as SessionId,
			kind: "input",
			inputEvent: {
				inputId: "uncertain-original-id" as never,
				state: "uncertain",
			},
		});
		release();
		await vi.waitFor(() =>
			expect(
				bot.sent.some(({ text }) =>
					text.includes(
						"uncertain-original-id: uncertain (повторно не отправлялся)",
					),
				),
			).toBe(true),
		);
		expect(
			requests.filter((request) => request.kind === "submit"),
		).toHaveLength(0);
		await adapter.stop();
	});

	it("bounds stalled API sends by deadline and drops that recipient's later notifications", async () => {
		vi.useFakeTimers();
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		bot.api.sendMessage.mockClear();
		bot.api.sendMessage.mockImplementation(() => new Promise(() => {}));
		emit(harnessEvent("sid", "status", "custom"));
		await vi.advanceTimersByTimeAsync(40);
		expect(bot.api.sendMessage).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(5000);
		emit(harnessEvent("sid", "status", "agent_end"));
		await vi.advanceTimersByTimeAsync(100);
		expect(bot.api.sendMessage).toHaveBeenCalledOnce();
		await adapter.stop();
	});

	it("recovers the event channel by itself after a delivery failure and reports what was skipped", async () => {
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp());
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		type Q = { failed: boolean; dropped: number; recoveryTimer?: unknown };
		const queue = () =>
			(adapter as unknown as { queues: Map<number, Q> }).queues.get(42);
		await bot.update(42, "/use sid");
		bot.api.sendMessage.mockRejectedValueOnce(new Error("network unavailable"));
		emit(harnessEvent("sid", "status", "custom event"));
		await vi.waitFor(() => expect(queue()?.failed).toBe(true));
		expect(queue()?.recoveryTimer).toBeDefined();
		expect(queue()?.dropped).toBe(1);
		emit(harnessEvent("sid", "status", "lost while down"));
		expect(queue()?.dropped).toBeGreaterThan(0);
		await bot.update(42, "message after the failure");
		await vi.waitFor(() =>
			expect(requests.filter((r) => r.kind === "submit")).toMatchObject([
				{ sessionId: "sid", text: "message after the failure" },
			]),
		);
		expect(queue()?.failed).toBe(false);
		expect(
			bot.sent.some(({ text }) => text.includes("Канал событий восстановлен")),
		).toBe(true);
		const lines = log.mock.calls.map(([line]) => String(line));
		expect(lines.some((l) => l.includes("telegram_channel_failed"))).toBe(true);
		expect(lines.some((l) => l.includes("telegram_channel_recovered"))).toBe(
			true,
		);
		bot.api.sendMessage.mockClear();
		emit(harnessEvent("sid", "status", "future event"));
		await vi.waitFor(() => expect(bot.api.sendMessage).toHaveBeenCalled());
		log.mockRestore();
		await adapter.stop();
	});

	it("keeps refusing input while the recovery probe fails and still allows manual enable", async () => {
		const bot = new MockBot();
		const { adapter, requests, emit } = await startAdapter(bot, await temp());
		type Q = { failed: boolean; recoveryAttempts: number };
		const queue = () =>
			(adapter as unknown as { queues: Map<number, Q> }).queues.get(42);
		await bot.update(42, "/use sid");
		bot.api.sendMessage.mockRejectedValueOnce(new Error("network unavailable"));
		emit(harnessEvent("sid", "status", "custom event"));
		await vi.waitFor(() => expect(queue()?.failed).toBe(true));
		bot.api.sendMessage.mockRejectedValueOnce(new Error("still down"));
		await bot.update(42, "must not submit");
		expect(requests.filter((r) => r.kind === "submit")).toHaveLength(0);
		expect(queue()?.failed).toBe(true);
		expect(queue()?.recoveryAttempts).toBe(1);
		await bot.update(42, "/menu");
		const reset = callbackData(bot.sendOptions.at(-1), "events:enable");
		expect(reset).toBe("events:enable");
		await bot.callback(42, reset);
		expect(queue()?.failed).toBe(false);
		bot.api.sendMessage.mockClear();
		emit(harnessEvent("sid", "status", "future event"));
		await vi.waitFor(() => expect(bot.api.sendMessage).toHaveBeenCalled());
		await adapter.stop();
	});

	it("includes in-flight and shutdown API calls in the final aggregate report", async () => {
		const bot = new MockBot();
		let transformer!: Transformer;
		Object.assign(bot.api, {
			config: {
				use: (value: Transformer) => {
					transformer = value;
				},
			},
		});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const { adapter } = await startAdapter(bot, await temp());
		let finish!: (value: unknown) => void;
		const pending = new Promise((resolve) => {
			finish = resolve;
		});
		const call = transformer(
			(() => pending) as never,
			"sendMessage",
			{} as never,
		);
		bot.stopBehavior = async () => {
			await transformer(
				(async () => ({ ok: false, error_code: 429 })) as never,
				"getUpdates",
				{} as never,
			);
			finish({ ok: true, result: true });
			await call;
			bot.finishStart();
		};
		await adapter.stop();
		const line = log.mock.calls
			.map(([message]) => String(message))
			.find((message) => message.includes("telegram_api_metrics"));
		expect(line).toContain('"sendMessage":{"started":1,"ok":1');
		expect(line).toContain('"getUpdates":{"started":1,"ok":0,"rateLimited":1');
		log.mockRestore();
	});

	it("flushes bounded failure shutdown metrics and ignores late settlements", async () => {
		const bot = new MockBot();
		let transformer!: Transformer;
		Object.assign(bot.api, {
			config: {
				use: (value: Transformer) => {
					transformer = value;
				},
			},
		});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const { adapter } = await startAdapter(bot, await temp());
		let finish!: (value: unknown) => void;
		const raw = new Promise((resolve) => {
			finish = resolve;
		});
		const late = transformer((() => raw) as never, "sendMessage", {} as never);
		bot.stopBehavior = async () => {
			await transformer(
				(async () => ({ ok: false, error_code: 400 })) as never,
				"getUpdates",
				{} as never,
			);
			await expect(
				transformer(
					(async () => {
						throw new Error("secret");
					}) as never,
					"editMessageText",
					{} as never,
				),
			).rejects.toThrow();
			throw new Error("stop failed");
		};
		await expect(adapter.stop()).rejects.toThrow("shutdown incomplete");
		const lines = () =>
			log.mock.calls
				.map(([message]) => String(message))
				.filter((message) => message.includes("telegram_api_metrics"));
		expect(lines()).toHaveLength(1);
		expect(lines()[0]).toContain(
			'"getUpdates":{"started":1,"ok":0,"rateLimited":0,"rejected":1',
		);
		expect(lines()[0]).toContain(
			'"editMessageText":{"started":1,"ok":0,"rateLimited":0,"rejected":0,"failed":1',
		);
		finish({ ok: false, error_code: 429 });
		await late;
		expect(lines()).toHaveLength(1);
		log.mockRestore();
	});

	it("finalizes metrics when shutdown exceeds its deadline", async () => {
		const bot = new MockBot();
		let transformer!: Transformer;
		Object.assign(bot.api, {
			config: {
				use: (value: Transformer) => {
					transformer = value;
				},
			},
		});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const { adapter } = await startAdapter(bot, await temp());
		await transformer(
			(async () => ({ ok: true, result: true })) as never,
			"getMe",
			{} as never,
		);
		bot.stopBehavior = () => new Promise<void>(() => {});
		vi.useFakeTimers();
		const stopping = adapter.stop();
		const failed = expect(stopping).rejects.toThrow("shutdown incomplete");
		await vi.advanceTimersByTimeAsync(6000);
		await failed;
		const lines = log.mock.calls
			.map(([message]) => String(message))
			.filter((message) => message.includes("telegram_api_metrics"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain('"getMe":{"started":1,"ok":1');
		log.mockRestore();
	});

	it("awaits async stop, joins polling, is idempotent, and releases lock only afterwards", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const { adapter } = await startAdapter(bot, dir);
		const lock = telegramLockPath("secret-token", dir);
		let finishStop!: () => void;
		bot.stopBehavior = () =>
			new Promise<void>((resolve) => {
				finishStop = () => {
					bot.finishStart();
					resolve();
				};
			});
		const stopping = adapter.stop();
		expect(adapter.stop()).toBe(stopping);
		await vi.waitFor(() => expect(bot.stopCalls).toBe(1));
		await expect(stat(lock)).resolves.toBeDefined();
		finishStop();
		await stopping;
		await expect(stat(lock)).rejects.toThrow();
	});

	it("cancels and drains a pending notification before releasing the lock", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const { adapter, emit } = await startAdapter(bot, dir);
		await bot.update(42, "/use sid");
		let sendSignal: AbortSignal | undefined;
		bot.api.sendMessage.mockImplementation((_chatId, _text, _other, signal) => {
			sendSignal = signal;
			return new Promise((_resolve, reject) =>
				signal?.addEventListener(
					"abort",
					() => reject(new Error("cancelled")),
					{ once: true },
				),
			);
		});
		emit(harnessEvent("sid", "status", "custom"));
		await vi.waitFor(() => expect(sendSignal).toBeDefined());
		await adapter.stop();
		expect(sendSignal?.aborted).toBe(true);
		await expect(stat(telegramLockPath("secret-token", dir))).rejects.toThrow();
	});

	it("retains the polling lock when async bot stop rejects", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const { adapter } = await startAdapter(bot, dir);
		const lock = telegramLockPath("secret-token", dir);
		bot.stopBehavior = async () => {
			throw new Error("raw API error");
		};
		await expect(adapter.stop()).rejects.toThrow("shutdown incomplete");
		await expect(stat(lock)).resolves.toBeDefined();
	});

	it("retains ownership if polling stop does not confirm before its deadline", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const { adapter } = await startAdapter(bot, dir);
		const lock = telegramLockPath("secret-token", dir);
		vi.useFakeTimers();
		bot.stopBehavior = () => new Promise<void>(() => {});
		const stopping = adapter.stop();
		const stopped = expect(stopping).rejects.toThrow("shutdown incomplete");
		await vi.advanceTimersByTimeAsync(6000);
		await stopped;
		await expect(stat(lock)).resolves.toBeDefined();
	});

	it("aborts grammY getMe initialization before polling and rolls back subscription and lock", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const controller = new AbortController();
		let subscribed = false;
		const adapter = new TelegramTransportAdapter({
			token: "secret-token",
			allowedUserIds: [42],
			stateDirectory: dir,
			initialCwd: "/work",
			signal: controller.signal,
			botFactory: () => bot as never,
		});
		let getMeAttempts = 0;
		bot.initBehavior = (signal) =>
			new Promise<void>((_resolve, reject) => {
				let retry: ReturnType<typeof setTimeout>;
				const attempt = () => {
					getMeAttempts++;
					retry = setTimeout(attempt, 10);
				};
				attempt();
				signal?.addEventListener(
					"abort",
					() => {
						clearTimeout(retry);
						reject(new Error("aborted network retry"));
					},
					{ once: true },
				);
			});
		const starting = adapter.start(
			async (request) => result(request),
			() => {
				subscribed = true;
				return () => {
					subscribed = false;
				};
			},
		);
		await vi.waitFor(() => expect(getMeAttempts).toBeGreaterThan(1));
		expect(bot.startOptions).toBeUndefined();
		expect(bot.initSignal).toBeDefined();
		expect(subscribed).toBe(true);
		controller.abort();
		await expect(starting).rejects.toThrow("could not start");
		expect(bot.startOptions).toBeUndefined();
		expect(subscribed).toBe(false);
		await expect(stat(telegramLockPath("secret-token", dir))).rejects.toThrow();
	});

	it("times out initialization, aborts retries and permits a later start", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const adapter = new TelegramTransportAdapter({
			token: "secret-token",
			allowedUserIds: [42],
			stateDirectory: dir,
			initialCwd: "/work",
			botFactory: () => bot as never,
		});
		let initStarted!: () => void;
		const initialized = new Promise<void>((resolve) => {
			initStarted = resolve;
		});
		bot.initBehavior = (signal) =>
			new Promise<void>((_resolve, reject) => {
				initStarted();
				signal?.addEventListener("abort", () => reject(new Error("aborted")), {
					once: true,
				});
			});
		vi.useFakeTimers();
		const starting = adapter.start(
			async (request) => result(request),
			() => () => {},
		);
		const failed = expect(starting).rejects.toThrow("could not start");
		await initialized;
		await vi.advanceTimersByTimeAsync(30_000);
		await failed;
		expect(bot.initSignal?.aborted).toBe(true);
		expect(bot.startOptions).toBeUndefined();
		await expect(stat(telegramLockPath("secret-token", dir))).rejects.toThrow();
		vi.useRealTimers();
		const next = await startAdapter(new MockBot(), dir);
		await next.adapter.stop();
	});

	it("retains the lock when timed-out initialization ignores abort", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const adapter = new TelegramTransportAdapter({
			token: "secret-token",
			allowedUserIds: [42],
			stateDirectory: dir,
			initialCwd: "/work",
			botFactory: () => bot as never,
		});
		let initStarted!: () => void;
		const initialized = new Promise<void>((resolve) => {
			initStarted = resolve;
		});
		bot.initBehavior = () =>
			new Promise<void>(() => {
				initStarted();
			});
		vi.useFakeTimers();
		const starting = adapter.start(
			async (request) => result(request),
			() => () => {},
		);
		const failed = expect(starting).rejects.toThrow("could not start");
		await initialized;
		await vi.advanceTimersByTimeAsync(36_000);
		await failed;
		expect(bot.initSignal?.aborted).toBe(true);
		expect(bot.startOptions).toBeUndefined();
		await expect(
			stat(telegramLockPath("secret-token", dir)),
		).resolves.toBeDefined();
	});

	it("rolls startup back on abort and monitors fatal polling failures", async () => {
		const bot = new MockBot();
		const dir = await temp();
		const controller = new AbortController();
		const adapter = new TelegramTransportAdapter({
			token: "secret-token",
			allowedUserIds: [42],
			stateDirectory: dir,
			initialCwd: "/work",
			signal: controller.signal,
			botFactory: () => bot as never,
		});
		const starting = adapter.start(
			async (request) => result(request),
			() => () => {},
		);
		await vi.waitFor(() => expect(bot.startOptions).toBeDefined());
		let finishStop!: () => void;
		bot.stopBehavior = () =>
			new Promise<void>((resolve) => {
				finishStop = () => {
					bot.finishStart();
					resolve();
				};
			});
		controller.abort();
		await vi.waitFor(() => expect(bot.stopCalls).toBe(1));
		await expect(
			stat(telegramLockPath("secret-token", dir)),
		).resolves.toBeDefined();
		finishStop();
		await expect(starting).rejects.toThrow("could not start");
		await expect(stat(telegramLockPath("secret-token", dir))).rejects.toThrow();

		const nextBot = new MockBot();
		const fatal = vi.fn();
		const live = await startAdapter(nextBot, dir, { onFatal: fatal });
		nextBot.failStart();
		await vi.waitFor(() => expect(fatal).toHaveBeenCalledOnce());
		await live.adapter.stop();
	});

	it("routes a one-shot permission decision only from the authorized selected-session prompt", async () => {
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/use sid");
		const permission = adapter.requestToolPermission({
			sessionId: "sid" as SessionId,
			inputId: "turn-1" as never,
			requestId: "wire-1",
			toolName: "Read",
			input: { file_path: "/work/secret.txt" },
			context: { title: "Read file", description: "Read one file" },
			signal: new AbortController().signal,
		});
		await vi.waitFor(() =>
			expect(bot.sent.at(-1)?.text).toContain("Запрос разрешения"),
		);
		const prompt = bot.sent.at(-1);
		const allow = callbackData(bot.sendOptions.at(-1), "permission:");
		await bot.callback(42, allow, prompt?.message_id);
		await expect(permission).resolves.toEqual({ behavior: "allow" });
		await bot.callback(42, allow, prompt?.message_id);
		expect(
			requests.filter((request) => request.kind === "adapter_options_set"),
		).toHaveLength(0);
		await adapter.stop();
	});

	it("uses descriptor-declared model and effort options in the session panel", async () => {
		const bot = new MockBot();
		sessions.set(
			"sid",
			sessionWith("sid", {
				harnessId: "claude-code" as never,
				adapterOptions: { model: "sonnet" },
			}),
		);
		const optionUpdates: Extract<
			TransportEvent,
			{ kind: "adapter_options_set" }
		>[] = [];
		const descriptors = [
			{
				key: "model",
				label: "Модель",
				values: ["sonnet", "opus"],
				allowCustom: true,
			},
			{ key: "effort", label: "Effort", values: ["low", "high"] },
		];
		const { adapter, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "adapter_options_list")
					return {
						requestId: request.requestId,
						ok: true,
						value: {
							descriptors,
							effective: { model: "sonnet", effort: "high" },
						},
					};
				if (request.kind === "adapter_options_set") {
					optionUpdates.push(request);
					return {
						requestId: request.requestId,
						ok: true,
						value: sessionWith("sid", { adapterOptions: request.update.set }),
					};
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId;
		await bot.callback(42, "menu:models", panelId);
		await vi.waitFor(() =>
			expect(bot.edited.at(-1)?.text).toContain("Модель · "),
		);
		await bot.callback(42, "model:select:1", panelId);
		expect(optionUpdates[0]?.update).toEqual({ set: { model: "opus" } });
		expect(
			requests.some(
				(request) =>
					request.kind === "model_set" || request.kind === "model_list",
			),
		).toBe(false);
		await adapter.stop();
	});

	it("requires explicit bypass confirmation and distinguishes native default from reset", async () => {
		const bot = new MockBot();
		const updates: Extract<TransportEvent, { kind: "adapter_options_set" }>[] =
			[];
		const descriptor = {
			key: "permissionMode",
			label: "Разрешения",
			values: [
				"default",
				"acceptEdits",
				"plan",
				"bypassPermissions",
				"dontAsk",
				"auto",
			],
			dangerousValues: ["bypassPermissions"],
		};
		const { adapter } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "adapter_options_list")
					return {
						requestId: request.requestId,
						ok: true,
						value: {
							descriptors: [descriptor],
							defaults: { permissionMode: "plan" },
							effective: { permissionMode: "plan" },
						},
					};
				if (request.kind === "adapter_options_set") {
					updates.push(request);
					return {
						requestId: request.requestId,
						ok: true,
						value: sessionWith("sid", { adapterOptions: request.update.set }),
					};
				}
				return result(request);
			},
		});
		await bot.update(42, "/use sid");
		await bot.update(42, "/permissions bypassPermissions");
		const confirmation = bot.sent.at(-1);
		const confirmToken = callbackData(
			bot.sendOptions.at(-1),
			"option-confirm:",
		);
		await bot.callback(42, confirmToken, confirmation?.message_id);
		expect(updates[0]?.update).toEqual({
			set: { permissionMode: "bypassPermissions" },
			confirmedDangerous: true,
		});
		await bot.update(42, "/permissions manual");
		expect(updates[1]?.update).toEqual({ set: { permissionMode: "default" } });
		await bot.update(42, "/permissions default");
		expect(updates[2]?.update).toEqual({ resetKeys: ["permissionMode"] });
		await adapter.stop();
	});

	it("claims a non-secret lock, recovers only demonstrably stale owners, and fails closed", async () => {
		const dir = await temp();
		const release = await acquireTelegramPollingLock("known-token", dir);
		const lock = telegramLockPath("known-token", dir);
		expect(lock).not.toContain("known-token");
		expect((await stat(lock)).mode & 0o777).toBe(0o600);
		expect((await readFile(lock, "utf8")).trim()).toBe(String(process.pid));
		await expect(
			acquireTelegramPollingLock("known-token", dir),
		).rejects.toThrow("already active");
		await expect(stat(`${lock}.recovery`)).rejects.toThrow();
		await release();
		await release();
		await expect(stat(lock)).rejects.toThrow();
		await writeFile(lock, "999999999");
		const recovered = await acquireTelegramPollingLock("known-token", dir);
		await recovered();
		await writeFile(lock, "unknown");
		await expect(
			acquireTelegramPollingLock("known-token", dir),
		).rejects.toThrow("ambiguous");
		const recoveryMarker = `${lock}.recovery`;
		await writeFile(recoveryMarker, "123");
		await expect(
			acquireTelegramPollingLock("known-token", dir),
		).rejects.toThrow("recovery is unavailable");
		expect(await readFile(recoveryMarker, "utf8")).toBe("123");
	});
});

describe("Telegram session failure notice and restore", () => {
	const failedSid = () =>
		sessionWith("sid", {
			name: "Night build",
			status: "failed",
			nativeSessionId: "native-sid",
			failureReason: "unexpected_exit",
			failedAt: "2026-10-19T12:34:56.000Z",
		});
	const noticesFor = (bot: MockBot, chatId: number) =>
		bot.sent.filter(
			({ chatId: target, text }) =>
				target === chatId && text.includes("Сессия остановилась с ошибкой"),
		);

	it("notifies every authorized private chat exactly once per failure", async () => {
		sessions.set("sid", failedSid());
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			allowedUserIds: [42, 43, 44],
		});
		// Chat 42 has the failed session selected, chat 43 another one, and
		// user 44 never opened the bot.
		await bot.update(42, "/use sid");
		await bot.update(43, "/use other", { userId: 43 });
		emit(harnessEvent("sid", "status", "harness_recovery_failed"));
		emit(harnessEvent("sid", "status", "harness_recovery_failed"));
		await vi.waitFor(() => {
			expect(noticesFor(bot, 42)).toHaveLength(1);
			expect(noticesFor(bot, 43)).toHaveLength(1);
			expect(noticesFor(bot, 44)).toHaveLength(1);
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(noticesFor(bot, 42)).toHaveLength(1);
		expect(noticesFor(bot, 43)).toHaveLength(1);
		expect(noticesFor(bot, 44)).toHaveLength(1);
		const notice = noticesFor(bot, 43)[0]?.text ?? "";
		expect(notice).toContain(
			"процесс сессии неожиданно завершился, и автоматическое восстановление не удалось (unexpected_exit)",
		);
		expect(notice).not.toContain("Pi");
		expect(notice).toContain("Night build · sid");
		// No second, selected-session status line for the same failure.
		expect(
			bot.sent.some(({ text }) =>
				text.includes("Не удалось восстановить супервизор."),
			),
		).toBe(false);
		const index = bot.sent.indexOf(noticesFor(bot, 43)[0] as never);
		expect(callbackData(bot.sendOptions[index], "restore:")).toMatch(
			/^restore:[0-9a-f]{32}$/,
		);
		// A later failure after a recovery notifies again.
		emit(harnessEvent("sid", "status", "harness_restarting"));
		emit(harnessEvent("sid", "status", "harness_recovered"));
		emit(harnessEvent("sid", "status", "harness_recovery_failed"));
		await vi.waitFor(() => {
			expect(noticesFor(bot, 42)).toHaveLength(2);
			expect(noticesFor(bot, 43)).toHaveLength(2);
		});
		await adapter.stop();
	});

	it("restores a failed session with one bound, one-time tap", async () => {
		sessions.set("sid", failedSid());
		const bot = new MockBot();
		const { adapter, emit, requests } = await startAdapter(bot, await temp(), {
			allowedUserIds: [42, 43],
		});
		emit(harnessEvent("sid", "status", "harness_recovery_failed"));
		await vi.waitFor(() => expect(noticesFor(bot, 42)).toHaveLength(1));
		const notice = noticesFor(bot, 42)[0];
		const index = bot.sent.indexOf(notice as never);
		const restore = callbackData(bot.sendOptions[index], "restore:");
		const before = requests.length;
		// Another sender, or the same token in another chat, cannot use the button.
		await bot.callback(42, restore, notice?.message_id, 43);
		await bot.callback(43, restore, notice?.message_id, 43);
		expect(
			requests
				.slice(before)
				.filter(({ kind }) => kind === "stop" || kind === "resume"),
		).toEqual([]);
		await bot.callback(42, restore, notice?.message_id);
		expect(
			requests
				.slice(before)
				.filter(({ kind }) => kind === "stop" || kind === "resume")
				.map((request) => [
					request.kind,
					"sessionId" in request ? request.sessionId : undefined,
				]),
		).toEqual([
			["stop", "sid"],
			["resume", "sid"],
		]);
		expect(sessions.get("sid")?.status).toBe("running");
		expect(bot.sent.at(-1)?.text).toContain("восстановлена и работает");
		// One-time: a second tap does nothing.
		const afterRestore = requests.length;
		await bot.callback(42, restore, notice?.message_id);
		expect(
			requests
				.slice(afterRestore)
				.some(({ kind }) => kind === "stop" || kind === "resume"),
		).toBe(false);
		expect(bot.sent.at(-1)?.text).toContain("устарело");
		await adapter.stop();
	});

	it("reports a failed restore and leaves the session stopped", async () => {
		sessions.set("sid", failedSid());
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			dispatch: async (request) =>
				request.kind === "resume"
					? {
							requestId: request.requestId,
							ok: false,
							error: {
								code: "SESSION_NOT_RESUMABLE",
								message: "Session cannot be resumed",
							},
						}
					: result(request),
		});
		emit(harnessEvent("sid", "status", "harness_recovery_failed"));
		await vi.waitFor(() => expect(noticesFor(bot, 42)).toHaveLength(1));
		const notice = noticesFor(bot, 42)[0];
		const restore = callbackData(
			bot.sendOptions[bot.sent.indexOf(notice as never)],
			"restore:",
		);
		await bot.callback(42, restore, notice?.message_id);
		expect(sessions.get("sid")?.status).toBe("stopped");
		const reply = bot.sent.find(({ text }) =>
			text.includes("Не удалось восстановить сессию"),
		)?.text;
		expect(reply).toContain(
			"сессию нельзя продолжить: она не остановлена или у неё нет сохранённого ID сессии (SESSION_NOT_RESUMABLE)",
		);
		expect(reply).not.toContain("Session cannot be resumed");
		await adapter.stop();
	});

	it("shows the cause in the card and /status and offers Restore on the card", async () => {
		sessions.set("sid", failedSid());
		const bot = new MockBot();
		const { adapter, requests } = await startAdapter(bot, await temp());
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId as number;
		await bot.callback(42, "menu:sessions", panelId);
		await bot.callback(42, "session:details:sid", panelId);
		const card = bot.edited.at(-1);
		expect(card?.text).toContain(
			"Последняя ошибка: процесс сессии неожиданно завершился, и автоматическое восстановление не удалось (unexpected_exit), 2026-10-19 12:34 UTC",
		);
		expect(card?.text).not.toContain("выбрать другую сессию");
		const restore = callbackData(card?.options, "restore:");
		await bot.callback(42, restore, panelId);
		expect(
			requests
				.filter(({ kind }) => kind === "stop" || kind === "resume")
				.map(({ kind }) => kind),
		).toEqual(["stop", "resume"]);
		await bot.update(42, "/use sid");
		sessions.set("sid", failedSid());
		await bot.update(42, "/status");
		expect(bot.sent.at(-1)?.text).toContain(
			"Последняя ошибка: процесс сессии неожиданно завершился",
		);
		// Core clears the cause once the session runs again.
		const {
			failureReason: _reason,
			failedAt: _at,
			...running
		} = sessionWith("sid", { status: "running" });
		sessions.set("sid", running);
		await bot.update(42, "/status");
		expect(bot.sent.at(-1)?.text).not.toContain("Последняя ошибка");
		await adapter.stop();
	});

	it("delivers notices outside the event-queue failure rules and journals failures", async () => {
		sessions.set("sid", failedSid());
		const journal = vi.spyOn(console, "error").mockImplementation(() => {});
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp(), {
			allowedUserIds: [42, 43],
		});
		await bot.update(43, "/use sid", { userId: 43 });
		const queues = (
			adapter as unknown as { queues: Map<number, { failed: boolean }> }
		).queues;
		// Chat 42's event channel is disabled; it still gets the notice.
		await bot.update(42, "/use sid");
		emit(harnessEvent("sid", "status", "secret-unknown-state"));
		await vi.waitFor(() => expect(queues.get(42)).toBeDefined());
		await vi.waitFor(() =>
			expect(
				bot.sent.filter(({ text }) => text.includes("Статус сессии изменился."))
					.length,
			).toBe(2),
		);
		const disabled = queues.get(42);
		if (!disabled) throw new Error("missing queue");
		disabled.failed = true;
		// Every send to chat 43 fails (for example 403 from a blocked bot).
		bot.sendMessageBehavior = async () => {
			if (bot.api.sendMessage.mock.lastCall?.[0] === 43)
				throw new Error("Forbidden: bot was blocked by the user");
		};
		emit(harnessEvent("sid", "status", "harness_recovery_failed"));
		await vi.waitFor(() => expect(noticesFor(bot, 42)).toHaveLength(1));
		await vi.waitFor(() =>
			expect(
				journal.mock.calls.some(([line]) =>
					String(line).includes(
						"Telegram failure notice delivery failed (ref ",
					),
				),
			).toBe(true),
		);
		expect(
			journal.mock.calls.some(([line]) =>
				String(line).includes("secret-token"),
			),
		).toBe(false);
		// The failed notice did not disable chat 43's channel.
		expect(queues.get(43)?.failed ?? false).toBe(false);
		bot.sendMessageBehavior = async () => {};
		emit(harnessEvent("sid", "output", "after notice"));
		emit(harnessEvent("sid", "status", "agent_settled"));
		await vi.waitFor(() =>
			expect(
				bot.sent.some(
					({ chatId, text }) => chatId === 43 && text.includes("after notice"),
				),
			).toBe(true),
		);
		journal.mockRestore();
		await adapter.stop();
	});

	it("offers no restore for resume_unavailable and suggests /new", async () => {
		sessions.set(
			"sid",
			sessionWith("sid", {
				status: "failed",
				failureReason: "resume_unavailable",
				failedAt: "2026-10-19T12:34:56.000Z",
			}),
		);
		const bot = new MockBot();
		const { adapter, emit } = await startAdapter(bot, await temp());
		emit(harnessEvent("sid", "status", "harness_recovery_failed"));
		await vi.waitFor(() => expect(noticesFor(bot, 42)).toHaveLength(1));
		const notice = noticesFor(bot, 42)[0];
		expect(notice?.text).toContain("Восстановить эту сессию нельзя");
		expect(notice?.text).toContain("/new");
		expect(
			JSON.stringify(bot.sendOptions[bot.sent.indexOf(notice as never)]),
		).not.toContain("restore:");
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId as number;
		await bot.callback(42, "menu:sessions", panelId);
		await bot.callback(42, "session:details:sid", panelId);
		const card = bot.edited.at(-1);
		expect(card?.text).toContain("Восстановить эту сессию нельзя");
		expect(JSON.stringify(card?.options)).not.toContain("restore:");
		await adapter.stop();
	});

	it("shares one restore token between notice and card and proceeds when stop leaves it stopped", async () => {
		sessions.set("sid", failedSid());
		const bot = new MockBot();
		const { adapter, emit, requests } = await startAdapter(bot, await temp(), {
			dispatch: async (request) => {
				if (request.kind === "stop") {
					const session = sessions.get("sid");
					if (session) sessions.set("sid", { ...session, status: "stopped" });
					return {
						requestId: request.requestId,
						ok: false,
						error: {
							code: "OPERATION_FAILED",
							message: "Operation failed (ref abc12345)",
						},
					};
				}
				return result(request);
			},
		});
		emit(harnessEvent("sid", "status", "harness_recovery_failed"));
		await vi.waitFor(() => expect(noticesFor(bot, 42)).toHaveLength(1));
		const notice = noticesFor(bot, 42)[0];
		const fromNotice = callbackData(
			bot.sendOptions[bot.sent.indexOf(notice as never)],
			"restore:",
		);
		await bot.update(42, "/menu");
		const panelId = bot.lastMessageId as number;
		await bot.callback(42, "menu:sessions", panelId);
		for (let render = 0; render < 3; render++)
			await bot.callback(42, "session:details:sid", panelId);
		expect(callbackData(bot.edited.at(-1)?.options, "restore:")).toBe(
			fromNotice,
		);
		await bot.callback(42, fromNotice, notice?.message_id);
		expect(
			requests
				.filter(({ kind }) => kind === "stop" || kind === "resume")
				.map(({ kind }) => kind),
		).toEqual(["stop", "resume"]);
		expect(sessions.get("sid")?.status).toBe("running");
		expect(bot.sent.at(-1)?.text).toContain("восстановлена и работает");
		await adapter.stop();
	});
});
