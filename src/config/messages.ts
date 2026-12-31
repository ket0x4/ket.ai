export const MESSAGES = {
	unauthorized_group_reply:
		"I don't have permission to talk in this group, I'm out! Contact my owner to add me.",
	private_chat_unauthorized:
		"Hey I only chat in groups approved by my owner. You can contact my owner to add me to your own group.",
	empty_reply_fallback: "I didn't know what to say.",
	error_reply_fallback: "My mind went blank, let's talk later.",
	empty_image_fallback: "Nice picture, but I didn't know what to say about it.",
	error_image_fallback:
		"Couldn't check the photo, must have gotten something in my eye.",
	image_processing_failed:
		"Got confused while looking at the photo, try again later.",
	not_authorized_command: "Only group admins or my owner can use this command!",
	queued_note: "Queued, finishing the previous one.",
	working_note: "Working on it…",
	generation_timed_out:
		"Timed out after {duration}. Try again or ask for something smaller.",
	delivery_failed: "Something broke while sending my reply. Try again.",
	user_rate_limited: "Slow down a bit, I'll answer again in a minute.",
	chat_rate_limited: "Too many requests here, give me a minute.",
	voice_transcribing: "Listening…",
	voice_empty_transcript:
		"I couldn't hear any clear speech in that voice message. Can you try again?",
	voice_processing_failed:
		"Failed to process your voice message. Please try again later.",
	document_processing_failed:
		"I ran into an issue while analyzing the document, please try again.",
} as const;

export type Messages = { [K in keyof typeof MESSAGES]: string };
