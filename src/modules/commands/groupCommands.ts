import type { Bot, Context } from "grammy";
import { resetWorkspace } from "../../agent/tools/workspaceTools";
import { CONFIG } from "../../config/index";
import { Repository } from "../../db/repository";
import { abortGeneration } from "../../services/bot/generation";
import logger from "../../utils/logger";
import { extractTelegramChatTitle } from "../../utils/message";
import { isAuthorized, isOwnerOrCreator } from "./auth";

async function fetchTelegramChatTitle(
	api: Context["api"],
	chatId: string,
): Promise<string> {
	try {
		const tgChat = await api.getChat(chatId);
		return extractTelegramChatTitle(tgChat);
	} catch (e) {
		logger.debug(
			`[/allow] Could not fetch Telegram chat title for ${chatId}:`,
			e,
		);
	}
	return "";
}

function parseToggleArg(arg?: string): boolean | null {
	if (!arg) return null;
	if (arg === "on" || arg === "enable" || arg === "1" || arg === "true") {
		return true;
	}
	if (arg === "off" || arg === "disable" || arg === "0" || arg === "false") {
		return false;
	}
	return null;
}

async function replySpontaneousStatus(
	ctx: Context,
	chatId: string,
): Promise<void> {
	const chat = Repository.getChat(chatId);
	const isEnabled = (chat?.spontaneous_enabled ?? 1) !== 0;
	const pct = Math.round((chat?.reply_probability ?? 0.05) * 100);
	const globalNote = !CONFIG.ENABLE_SPONTANEOUS_REPLIES
		? " _(Note: globally disabled by bot owner)_"
		: "";

	await ctx.reply(
		`Spontaneous replies are currently **${isEnabled ? "ON" : "OFF"}**${globalNote} (probability: ${pct}%).\nUsage: \`/spontaneous on\` or \`/spontaneous off\``,
		{ parse_mode: "Markdown" },
	);
}

async function handleSpontaneousToggle(
	ctx: Context,
	chatId: string,
	enable: boolean,
): Promise<void> {
	const chat = Repository.getChat(chatId);
	const currentProb = chat?.reply_probability ?? 0.05;
	const needsDefaultProb = enable && currentProb <= 0;
	const nextProb = needsDefaultProb
		? CONFIG.DEFAULT_REPLY_PROBABILITY || 0.05
		: currentProb;

	Repository.updateChatSettings(chatId, {
		spontaneous_enabled: enable,
		...(needsDefaultProb ? { reply_probability: nextProb } : {}),
	});

	const pct = Math.round(nextProb * 100);
	logger.info(
		`[Commands:spontaneous] Spontaneous replies turned ${enable ? "ON" : "OFF"} (${pct}%) for chat ${chatId} by user ${ctx.from?.id}`,
	);
	await ctx.reply(
		enable
			? `Spontaneous replies turned **ON** (probability: ${pct}%).`
			: "Spontaneous replies turned **OFF**. I will only reply when mentioned or replied to directly.",
		{ parse_mode: "Markdown" },
	);
}

async function applyProbabilityPercentage(
	ctx: Context,
	chatId: string,
	matchValue: string,
): Promise<void> {
	const probabilityValue = parseInt(matchValue, 10);
	if (
		Number.isNaN(probabilityValue) ||
		probabilityValue < 0 ||
		probabilityValue > 100
	) {
		await ctx.reply("Enter a percentage between 0 and 100, or `on` / `off`.", {
			parse_mode: "Markdown",
		});
		return;
	}

	const nextEnabled = probabilityValue > 0;
	Repository.updateChatSettings(chatId, {
		reply_probability: probabilityValue / 100,
		spontaneous_enabled: nextEnabled,
	});
	logger.info(
		`[Commands:prob] Updated random reply probability to ${probabilityValue}% (enabled: ${nextEnabled}) for chat ${chatId} by user ${ctx.from?.id}`,
	);
	await ctx.reply(
		nextEnabled
			? `Spontaneous reply probability updated to ${probabilityValue}% (**ON**).`
			: "Spontaneous replies turned **OFF** (0%).",
		{ parse_mode: "Markdown" },
	);
}

export function registerGroupCommands(bot: Bot): void {
	bot.command("reset", async (ctx) => {
		if (!ctx.chat) return;
		if (!(await isOwnerOrCreator(ctx))) {
			await ctx.reply(CONFIG.MESSAGES.not_authorized_command);
			return;
		}
		const chatId = ctx.chat.id.toString();
		Repository.clearChatHistory(chatId);
		resetWorkspace({ sessionId: chatId }).catch(() => {});
		logger.info(
			`[Commands:reset] Cleared chat history, memories, and workspace for chat ${chatId} by user ${ctx.from?.id}`,
		);
		await ctx.reply(
			"Chat history, group memories, and sandbox workspace cleared successfully.",
		);
	});

	bot.command(["reset_sandbox", "clear_session"], async (ctx) => {
		if (!ctx.chat) return;
		if (!(await isAuthorized(ctx))) {
			await ctx.reply(CONFIG.MESSAGES.not_authorized_command);
			return;
		}
		const chatId = ctx.chat.id.toString();
		await resetWorkspace({ sessionId: chatId });
		logger.info(
			`[Commands:reset_sandbox] Reset sandbox workspace for chat ${chatId} by user ${ctx.from?.id}`,
		);
		await ctx.reply("Sandbox workspace files cleared successfully.");
	});

	bot.command("stop", async (ctx) => {
		if (!ctx.chat) return;
		const chatId = ctx.chat.id.toString();
		const aborted = abortGeneration(chatId);
		logger.info(
			`[Commands:stop] User ${ctx.from?.id} requested stop in chat ${chatId} (aborted: ${aborted})`,
		);
		await ctx.reply(
			aborted
				? "Stopped the current response."
				: "Nothing is running right now.",
			{ reply_to_message_id: ctx.message?.message_id },
		);
	});

	bot.command("allow", async (ctx) => {
		if (!CONFIG.BOT_OWNER_ID || ctx.from?.id !== CONFIG.BOT_OWNER_ID) return;
		const targetChatId = ctx.match?.trim();
		if (!targetChatId) {
			await ctx.reply("Usage: /allow <chat_id>");
			return;
		}

		const title = await fetchTelegramChatTitle(ctx.api, targetChatId);
		const chat = Repository.getChat(targetChatId);
		if (!chat) {
			Repository.createChat(targetChatId, title, true);
		} else {
			Repository.setChatAllowed(targetChatId, true);
			if (title) Repository.updateChatSettings(targetChatId, { title });
		}

		const chatLabel = title
			? `"${title}" (\`${targetChatId}\`)`
			: `group ID \`${targetChatId}\``;
		logger.info(
			`[Commands:allow] Chat permission granted to ${targetChatId} by owner ${ctx.from?.id}`,
		);
		await ctx.reply(`[OK] Chat permission granted to ${chatLabel}.`, {
			parse_mode: "Markdown",
		});
	});

	bot.command("disallow", async (ctx) => {
		if (!CONFIG.BOT_OWNER_ID || ctx.from?.id !== CONFIG.BOT_OWNER_ID) return;
		const targetChatId = ctx.match?.trim();
		if (!targetChatId) {
			await ctx.reply("Usage: /disallow <chat_id>");
			return;
		}
		Repository.setChatAllowed(targetChatId, false);
		logger.info(
			`[Commands:disallow] Chat permission revoked for ${targetChatId} by owner ${ctx.from?.id}`,
		);
		await ctx.reply(
			`[Denied] Chat permission revoked for group ID \`${targetChatId}\`.`,
			{ parse_mode: "Markdown" },
		);
	});

	bot.command(["spontaneous", "chime"], async (ctx) => {
		if (!ctx.chat) return;
		if (!(await isAuthorized(ctx))) {
			await ctx.reply(CONFIG.MESSAGES.not_authorized_command);
			return;
		}
		const chatId = ctx.chat.id.toString();
		const arg = ctx.match?.trim().toLowerCase();
		if (!arg) {
			await replySpontaneousStatus(ctx, chatId);
			return;
		}
		const toggleVal = parseToggleArg(arg);
		if (toggleVal !== null) {
			await handleSpontaneousToggle(ctx, chatId, toggleVal);
			return;
		}
		await ctx.reply("Usage: `/spontaneous on` or `/spontaneous off`", {
			parse_mode: "Markdown",
		});
	});

	bot.command("prob", async (ctx) => {
		if (!ctx.chat) return;
		if (!(await isAuthorized(ctx))) {
			await ctx.reply(CONFIG.MESSAGES.not_authorized_command);
			return;
		}
		const matchValue = ctx.match?.trim().toLowerCase();
		const chatId = ctx.chat.id.toString();
		if (!matchValue) {
			await replySpontaneousStatus(ctx, chatId);
			return;
		}
		const toggleVal = parseToggleArg(matchValue);
		if (toggleVal !== null) {
			await handleSpontaneousToggle(ctx, chatId, toggleVal);
			return;
		}
		await applyProbabilityPercentage(ctx, chatId, matchValue);
	});
}
