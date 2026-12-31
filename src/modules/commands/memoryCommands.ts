import type { Bot, Context } from "grammy";
import { Repository } from "../../db/repository";
import { processNewMemory } from "../../services/memory";
import logger from "../../utils/logger";

function resolveRememberTarget(ctx: Context): {
	fact: string;
	userId: number;
	userName: string;
	username?: string;
} {
	let fact = typeof ctx.match === "string" ? ctx.match.trim() : "";
	let userId = ctx.from?.id || 0;
	let userName = ctx.from?.first_name || "User";
	let username = ctx.from?.username;

	const repliedMsg = ctx.message?.reply_to_message;
	if (repliedMsg) {
		if (repliedMsg.from) {
			userId = repliedMsg.from.id;
			userName = repliedMsg.from.first_name || "User";
			username = repliedMsg.from.username;
		}
		if (!fact) {
			fact = (repliedMsg.text || repliedMsg.caption || "").trim();
		}
	}
	return { fact, userId, userName, username };
}

export function registerMemoryCommands(bot: Bot): void {
	bot.command("remember", async (ctx) => {
		if (!ctx.chat || !ctx.from) return;
		const chatIdStr = ctx.chat.id.toString();

		const { fact, userId, userName, username } = resolveRememberTarget(ctx);
		if (
			Repository.isUserOptedOut(userId) ||
			(username && Repository.isUsernameOptedOut(username))
		) {
			logger.info(
				`[Commands:remember] Denied memory save for opted-out user ${userId} (${userName}) in chat ${chatIdStr}`,
			);
			await ctx.reply(
				`Cannot save memory: ${userName} has opted out of bot memory and processing.`,
				{ reply_to_message_id: ctx.message?.message_id },
			);
			return;
		}

		if (!fact) {
			await ctx.reply(
				"Usage: <code>/remember &lt;fact&gt;</code> or reply to a message with <code>/remember</code>.",
				{
					parse_mode: "HTML",
					reply_to_message_id: ctx.message?.message_id,
				},
			);
			return;
		}

		const formattedFact = `${userName}: ${fact}`;
		const result = await processNewMemory(chatIdStr, formattedFact, {
			userId,
			username,
			category: "PROFILE",
		});

		if (result.status === "saved") {
			logger.info(
				`[Commands:remember] Saved memory for ${userName} (${userId}) in chat ${chatIdStr} by user ${ctx.from.id}: "${fact}"`,
			);
			await ctx.reply(`[OK] Saved memory for ${userName}: "${fact}"`, {
				reply_to_message_id: ctx.message?.message_id,
			});
		} else if (result.status === "duplicate") {
			await ctx.reply(`Already remembered for ${userName}: "${fact}"`, {
				reply_to_message_id: ctx.message?.message_id,
			});
		} else {
			await ctx.reply(
				`Could not save memory: ${result.reason || "unexpected error"}.`,
				{ reply_to_message_id: ctx.message?.message_id },
			);
		}
	});

	bot.command(["optout", "opt_out"], async (ctx) => {
		if (!ctx.from) return;
		const userId = ctx.from.id;
		const userName = ctx.from.first_name || "User";

		if (Repository.isUserOptedOut(userId)) {
			await ctx.reply(
				"You are already opted out. I am completely ignoring your messages and will not store any memories. Use /optin to opt back in.",
				{ reply_to_message_id: ctx.message?.message_id },
			);
			return;
		}

		Repository.setUserOptOut(userId, true, {
			username: ctx.from.username,
			firstName: ctx.from.first_name,
		});

		logger.info(
			`[Commands:optout] User ${userId} (${userName}) opted out in chat ${ctx.chat?.id}`,
		);
		await ctx.reply(
			"You have successfully opted out. I will completely ignore your messages, voice, and photos, and will not store memories or respond to you in any chat. To opt back in, send /optin.",
			{ reply_to_message_id: ctx.message?.message_id },
		);
	});

	bot.command(["optin", "opt_in"], async (ctx) => {
		if (!ctx.from) return;
		const userId = ctx.from.id;
		const userName = ctx.from.first_name || "User";

		if (!Repository.isUserOptedOut(userId)) {
			await ctx.reply(
				"You are already opted in. I am actively participating and responding to your messages.",
				{ reply_to_message_id: ctx.message?.message_id },
			);
			return;
		}

		Repository.setUserOptOut(userId, false, {
			username: ctx.from.username,
			firstName: ctx.from.first_name,
		});

		logger.info(
			`[Commands:optin] User ${userId} (${userName}) opted back in in chat ${ctx.chat?.id}`,
		);
		await ctx.reply(
			"You have successfully opted back in! I will now process your messages, respond when mentioned, and interact normally.",
			{ reply_to_message_id: ctx.message?.message_id },
		);
	});
}
