import { chatMethods } from "./chats";
import { jobStateMethods } from "./jobState";
import { memoryMethods } from "./memories";
import { messageMethods } from "./messages";
import { personaMethods } from "./personas";
import { retrievalTraceMethods } from "./retrievalTraces";
import { tokenUsageMethods } from "./tokenUsage";
import type { RepositorySelf } from "./types";
import { userMethods } from "./users";

export type {
	NewRetrievalTrace,
	RetrievalTraceCandidate,
	RetrievalTraceSource,
} from "./retrievalTraces";
export type { TokenCallType } from "./tokenUsage";
export type { MemoryCategory, MemoryItem, MessageRow } from "./types";

export const Repository: typeof userMethods &
	typeof chatMethods &
	typeof messageMethods &
	typeof memoryMethods &
	typeof personaMethods &
	typeof tokenUsageMethods &
	typeof jobStateMethods &
	typeof retrievalTraceMethods = {
	...userMethods,
	...chatMethods,
	...messageMethods,
	...memoryMethods,
	...personaMethods,
	...tokenUsageMethods,
	...jobStateMethods,
	...retrievalTraceMethods,
};

// Compile-time guard: the assembled object must expose every method that domain
// modules delegate to via `this`, so cross-module calls stay type-checked.
const _repositorySelfGuard: RepositorySelf = Repository;
void _repositorySelfGuard;
