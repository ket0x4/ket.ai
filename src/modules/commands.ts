import type { Bot } from "grammy";
import { buildMiniAppKeyboard } from "../bot/ui/index";
import { CONFIG } from "../config/index";
import logger from "../utils/logger";
import { isAuthorized } from "./commands/auth";
import { registerGroupCommands } from "./commands/groupCommands";
import { registerMemoryCommands } from "./commands/memoryCommands";

export function registerCommandHandlers(bot: Bot) {
	bot.command("start", async (ctx) => {
		logger.info(
			`[Commands:start] User ${ctx.from?.id} (${ctx.from?.first_name}) invoked /start in chat ${ctx.chat?.id}`,
		);
		await ctx.reply(
			"Hi! I am an LLM-powered AI bot. I track group history, " +
				"answer your questions, recognize photos, listen to voice messages, and participate in conversations.",
		);
	});

	bot.command("help", async (ctx) => {
		logger.info(
			`[Commands:help] User ${ctx.from?.id} (${ctx.from?.first_name}) invoked /help in chat ${ctx.chat?.id}`,
		);
		await ctx.reply(
			"<b>Available Commands &amp; Capabilities</b>\n\n" +
				"<b>Chat</b>: I respond if you reply to me directly or mention me in your message.\n" +
				"<b>Spontaneous Participation</b>: I occasionally chime in on the group conversation when I have something relevant or witty to add.\n" +
				"<b>Media</b>: I understand photos, albums, voice messages, and documents.\n\n" +
				"<b>Management Commands</b>:\n" +
				"• <code>/app</code> or <code>/admin</code> — Open Web Mini App Dashboard\n" +
				"• <code>/remember &lt;fact&gt;</code> — Save a new fact to memory\n" +
				"• <code>/spontaneous [on|off]</code> — Toggle spontaneous replies (Admin)\n" +
				"• <code>/prob [0-100|on|off]</code> — Set random reply probability (Admin)\n" +
				"• <code>/reset_sandbox</code> — Clear sandbox workspace files (Admin)\n" +
				"• <code>/reset</code> — Clear chat history and memory (Admin)\n" +
				"• <code>/stop</code> — Cancel an in-progress response\n\n" +
				"<b>Privacy Commands</b>:\n" +
				"• <code>/optout</code> — Opt out from bot processing and memories\n" +
				"• <code>/optin</code> — Opt back in to bot interactions",
			{ parse_mode: "HTML" },
		);
	});

	bot.command(["app", "admin"], async (ctx) => {
		try {
			if (!(await isAuthorized(ctx))) {
				logger.warn(
					`[Commands:app] Unauthorized /app or /admin attempt by user ${ctx.from?.id} in chat ${ctx.chat?.id}`,
				);
				await ctx.reply(CONFIG.MESSAGES.not_authorized_command);
				return;
			}

			const isPrivate = ctx.chat?.type === "private";
			const botUsername = ctx.me?.username || "";
			const keyboard = buildMiniAppKeyboard(isPrivate, botUsername);

			await ctx.reply(
				"Click the button below to open the Admin & Memory Dashboard:",
				{ reply_markup: keyboard },
			);
		} catch (error) {
			logger.error("[Commands:app] Error handling /app or /admin:", error);
		}
	});

	registerGroupCommands(bot);
	registerMemoryCommands(bot);
}
