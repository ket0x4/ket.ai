import type { Context } from "grammy";
import { CONFIG } from "../../config/index";

async function checkMemberRole(
	ctx: Context,
	allowedRoles: string[],
): Promise<boolean> {
	if (!ctx.from) return false;
	if (CONFIG.BOT_OWNER_ID && ctx.from.id === CONFIG.BOT_OWNER_ID) {
		return true;
	}
	if (ctx.chat?.type === "private") {
		return true;
	}
	try {
		const member = await ctx.getChatMember(ctx.from.id);
		return allowedRoles.includes(member.status);
	} catch {
		return false;
	}
}

export function isAuthorized(ctx: Context): Promise<boolean> {
	return checkMemberRole(ctx, ["creator", "administrator"]);
}

export function isOwnerOrCreator(ctx: Context): Promise<boolean> {
	return checkMemberRole(ctx, ["creator"]);
}
