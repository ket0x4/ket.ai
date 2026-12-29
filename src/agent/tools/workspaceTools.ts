import { CONFIG } from "../../config";
import type { AgentTool, ToolExecutionContext } from "../types";
import type { WriteWorkspaceFileResult } from "./workspace/fs";
import {
	type EditWorkspaceFileArgs,
	type EditWorkspaceFileResult,
	editWorkspaceFile,
	type ListWorkspaceFilesArgs,
	type ListWorkspaceFilesResult,
	listWorkspaceFiles,
	type ReadWorkspaceFileArgs,
	type ReadWorkspaceFileResult,
	type ResetWorkspaceArgs,
	type ResetWorkspaceResult,
	readWorkspaceFile,
	resetWorkspace,
	type SearchWorkspaceArgs,
	type SearchWorkspaceResult,
	type SendWorkspaceFileArgs,
	type SendWorkspaceFileResult,
	searchWorkspace,
	sendWorkspaceFile,
	type WriteWorkspaceFileArgs,
	writeWorkspaceFile,
} from "./workspace/operations";

export {
	type WriteWorkspaceFileResult,
	writeWorkspaceBuffer,
} from "./workspace/fs";
export { resetWorkspace } from "./workspace/operations";

export const listWorkspaceFilesTool: AgentTool<
	ListWorkspaceFilesArgs,
	ListWorkspaceFilesResult
> = {
	name: "list_workspace_files",
	description: "List files in workspace.",
	mutatesState: false,
	parameters: { type: "OBJECT", properties: {} },
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: (args, context?: ToolExecutionContext) =>
		listWorkspaceFiles(args, context),
};

export const searchWorkspaceTool: AgentTool<
	SearchWorkspaceArgs,
	SearchWorkspaceResult
> = {
	name: "search_workspace",
	description: "Search workspace files for text.",
	mutatesState: false,
	parameters: {
		type: "OBJECT",
		properties: {
			query: { type: "STRING", description: "Search text." },
			filePattern: {
				type: "STRING",
				description: "Optional glob (e.g. '*.py').",
			},
		},
		required: ["query"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: (args, context?: ToolExecutionContext) =>
		searchWorkspace(args, context),
};

export const readWorkspaceFileTool: AgentTool<
	ReadWorkspaceFileArgs,
	ReadWorkspaceFileResult
> = {
	name: "read_workspace_file",
	description: "Read a workspace text file.",
	mutatesState: false,
	parameters: {
		type: "OBJECT",
		properties: {
			filename: { type: "STRING", description: "Filename." },
		},
		required: ["filename"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: (args, context?: ToolExecutionContext) =>
		readWorkspaceFile(args, context),
};

export const writeWorkspaceFileTool: AgentTool<
	WriteWorkspaceFileArgs,
	WriteWorkspaceFileResult
> = {
	name: "write_workspace_file",
	description: "Write a workspace text file.",
	mutatesState: true,
	parameters: {
		type: "OBJECT",
		properties: {
			filename: { type: "STRING", description: "Filename." },
			content: { type: "STRING", description: "File content." },
		},
		required: ["filename", "content"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: (args, context?: ToolExecutionContext) =>
		writeWorkspaceFile(args, context),
};

export const editWorkspaceFileTool: AgentTool<
	EditWorkspaceFileArgs,
	EditWorkspaceFileResult
> = {
	name: "edit_workspace_file",
	description: "Replace text in a workspace file.",
	mutatesState: true,
	parameters: {
		type: "OBJECT",
		properties: {
			filename: { type: "STRING", description: "Filename." },
			old_string: { type: "STRING", description: "Exact text to replace." },
			new_string: { type: "STRING", description: "New text." },
			replace_all: { type: "BOOLEAN", description: "Replace all matches." },
		},
		required: ["filename", "old_string", "new_string"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: (args, context?: ToolExecutionContext) =>
		editWorkspaceFile(args, context),
};

export const sendWorkspaceFileTool: AgentTool<
	SendWorkspaceFileArgs,
	SendWorkspaceFileResult
> = {
	name: "send_workspace_file",
	description: "Send a workspace file to the Telegram chat.",
	mutatesState: true,
	parameters: {
		type: "OBJECT",
		properties: {
			filename: { type: "STRING", description: "Filename to send." },
			caption: { type: "STRING", description: "Optional caption." },
		},
		required: ["filename"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: (args, context?: ToolExecutionContext) =>
		sendWorkspaceFile(args, context),
};

export const resetWorkspaceTool: AgentTool<
	ResetWorkspaceArgs,
	ResetWorkspaceResult
> = {
	name: "reset_workspace",
	description: "Delete all files in workspace.",
	mutatesState: true,
	parameters: { type: "OBJECT", properties: {} },
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: (args, context?: ToolExecutionContext) =>
		resetWorkspace(args, context),
};
