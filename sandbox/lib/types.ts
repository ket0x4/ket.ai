export interface ExecuteRequest {
	language: "python" | "javascript" | "typescript" | "bash";
	code: string;
	packages?: string[];
	timeoutMs?: number;
	sessionId?: string;
	filename?: string;
	targetFiles?: string[];
	stream?: boolean;
	executionId?: string;
}

export type ArtifactType = "image" | "document" | "video" | "audio";

export interface GeneratedArtifact {
	filename: string;
	mimeType: string;
	sizeBytes: number;
	type: ArtifactType;
}

export interface ExecuteResponse {
	executionId: string;
	status: "completed" | "failed" | "cancelled";
	success: boolean;
	stdout: string;
	stderr: string;
	exitCode: number;
	executionTimeMs: number;
	error?: string;
	errorHint?: string;
	installedPackages?: string[];
	artifacts?: GeneratedArtifact[];
	truncated?: boolean;
	notes?: string[];
}

export interface ExecutionRecord {
	executionId: string;
	sessionId?: string;
	status:
		| "queued"
		| "installing"
		| "running"
		| "collecting"
		| "completed"
		| "failed"
		| "cancelled";
	cancel?: () => void;
	cancelRequested?: boolean;
}
