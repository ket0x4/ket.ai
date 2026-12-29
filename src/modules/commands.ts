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
			"Available Commands & Capabilities:\n\n" +
				"**Chat**: I respond if you reply to me directly or mention me in your message.\n" +
				"**Spontaneous Participation**: I occasionally chime in on the group conversation when I have something relevant or witty to add.\n" +
				"**Image & Voice Recognition**: I understand photos and listen to voice messages.\n" +
				"**Management Commands**:\n" +
				"• `/app` or `/admin` — Open Web Mini App Dashboard\n" +
				"• `/remember <fact>` — Save a new fact to memory\n" +
				"• `/spontaneous [on|off]` — Toggle spontaneous replies on or off (Admin)\n" +
				"• `/prob [0-100|on|off]` — Set random reply probability (Admin)\n" +
				"• `/reset` — Clear chat history and memory (Admin)\n" +
				"• `/stop` — Cancel an in-progress response\n\n" +
				"**Privacy Commands**:\n" +
				"• `/optout` — Completely opt-out from bot processing & memories\n" +
				"• `/optin` — Opt back in to bot interactions",
			{ parse_mode: "Markdown" },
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
