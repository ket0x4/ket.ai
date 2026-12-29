import type { Context } from "grammy";
import { Repository } from "../../db/repository/index";
import {
	type PreparedDocumentContext,
	prepareDocumentContext,
	sanitizeDocumentFilename,
	stageDocumentInWorkspace,
} from "../../services/perception/documentPerception";
import logger from "../../utils/logger";
import {
	downloadTelegramFileById,
	extractPhotoFileId,
	getAudioMimeType,
	isDownloadError,
} from "../../utils/mediaDownloader";

function getValidReplyMessage(
	ctx: Context,
	mediaType: string,
): NonNullable<Context["message"]>["reply_to_message"] | undefined {
	const replyToMsg = ctx.message?.reply_to_message;
	if (!replyToMsg) return undefined;

	if (replyToMsg.from?.id && Repository.isUserOptedOut(replyToMsg.from.id)) {
		logger.debug(
			`[Chat] Skipping replied ${mediaType} from opted-out user ${replyToMsg.from.id}`,
		);
		return undefined;
	}

	return replyToMsg;
}

async function resolveRepliedPhoto(
	ctx: Context,
	chatIdStr: string,
): Promise<{ buffer: Buffer; mimeType: string } | undefined> {
	const replyToMsg = getValidReplyMessage(ctx, "photo");
	if (!replyToMsg) return undefined;

	let photoFileId = extractPhotoFileId(replyToMsg.photo);
	if (!photoFileId && replyToMsg.document?.mime_type?.startsWith("image/")) {
		photoFileId = replyToMsg.document.file_id;
	}
	if (!photoFileId && replyToMsg.message_id) {
		const dbMsg = Repository.getMessage(chatIdStr, replyToMsg.message_id);
		if (dbMsg?.user_id && Repository.isUserOptedOut(dbMsg.user_id)) {
			return undefined;
		}
		if (dbMsg?.photo_file_id) {
			photoFileId = dbMsg.photo_file_id;
		}
	}

	if (!photoFileId) return undefined;

	logger.info(
		`[Chat] Reply to photo message detected (file_id: ${photoFileId}). Downloading image...`,
	);
	try {
		const downloadResult = await downloadTelegramFileById(
			ctx,
			photoFileId,
			"photo",
		);
		if (!isDownloadError(downloadResult)) {
			return { buffer: downloadResult.buffer, mimeType: "image/jpeg" };
		}
		logger.warn(
			`[Chat] Failed to download replied photo: ${downloadResult.error}`,
		);
	} catch (err) {
		logger.error("[Chat] Error downloading replied photo:", err);
	}
	return undefined;
}

async function resolveRepliedAudio(
	ctx: Context,
): Promise<{ buffer: Buffer; mimeType: string } | undefined> {
	const replyToMsg = getValidReplyMessage(ctx, "audio");
	if (!replyToMsg) return undefined;

	const voiceFileId = replyToMsg.voice?.file_id || replyToMsg.audio?.file_id;
	if (!voiceFileId) return undefined;

	const voiceMime = replyToMsg.voice?.mime_type || replyToMsg.audio?.mime_type;
	logger.info(
		`[Chat] Reply to voice/audio message detected (file_id: ${voiceFileId}). Downloading audio...`,
	);
	try {
		const downloadResult = await downloadTelegramFileById(
			ctx,
			voiceFileId,
			"voice",
		);
		if (!isDownloadError(downloadResult)) {
			const resolvedMime = getAudioMimeType(downloadResult.filePath, voiceMime);
			return { buffer: downloadResult.buffer, mimeType: resolvedMime };
		}
		logger.warn(
			`[Chat] Failed to download replied audio: ${downloadResult.error}`,
		);
	} catch (err) {
		logger.error("[Chat] Error downloading replied audio:", err);
	}
	return undefined;
}

export async function resolveRepliedMedia(
	ctx: Context,
	chatIdStr: string,
): Promise<{ buffer: Buffer; mimeType: string } | undefined> {
	const photo = await resolveRepliedPhoto(ctx, chatIdStr);
	if (photo) return photo;
	return resolveRepliedAudio(ctx);
}

function extractRepliedDocMeta(
	replyToMsg: NonNullable<Context["message"]>["reply_to_message"],
	chatIdStr: string,
): { fileId?: string; fileName?: string; mimeType?: string } {
	if (!replyToMsg) return {};
	if (replyToMsg.document?.file_id) {
		return {
			fileId: replyToMsg.document.file_id,
			fileName: replyToMsg.document.file_name,
			mimeType: replyToMsg.document.mime_type,
		};
	}
	if (replyToMsg.message_id) {
		const dbMsg = Repository.getMessage(chatIdStr, replyToMsg.message_id);
		if (dbMsg && !Repository.isUserOptedOut(dbMsg.user_id)) {
			return {
				fileId: dbMsg.document_file_id || undefined,
				fileName: dbMsg.document_file_name || undefined,
				mimeType: dbMsg.document_mime_type || undefined,
			};
		}
	}
	return {};
}

export async function resolveRepliedDocument(
	ctx: Context,
	chatIdStr: string,
): Promise<PreparedDocumentContext | undefined> {
	const replyToMsg = getValidReplyMessage(ctx, "document");
	if (!replyToMsg) return undefined;

	const { fileId, fileName, mimeType } = extractRepliedDocMeta(
		replyToMsg,
		chatIdStr,
	);
	if (!fileId) return undefined;

	const cleanName = sanitizeDocumentFilename(fileName || "document.bin");
	logger.info(
		`[Chat] Reply to document message detected (${cleanName}, file_id: ${fileId}). Downloading...`,
	);

	try {
		const downloadResult = await downloadTelegramFileById(
			ctx,
			fileId,
			"document",
		);
		if (!isDownloadError(downloadResult)) {
			const docContext = prepareDocumentContext(
				downloadResult.buffer,
				cleanName,
				mimeType,
			);
			await stageDocumentInWorkspace(
				chatIdStr,
				docContext.fileName,
				downloadResult.buffer,
			).catch((e) => {
				logger.warn("[Chat] Failed to stage replied document in workspace:", e);
			});
			return docContext;
		}
		logger.warn(
			`[Chat] Failed to download replied document: ${downloadResult.error}`,
		);
	} catch (err) {
		logger.error("[Chat] Error downloading replied document:", err);
	}
	return undefined;
}
