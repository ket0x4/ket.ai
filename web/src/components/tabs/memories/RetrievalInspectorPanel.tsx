import {
	Activity,
	ChevronDown,
	ChevronRight,
	Play,
	Search,
} from "lucide-react";
import { type FC, useCallback, useEffect, useState } from "react";
import {
	CategoryBadge,
	ChatSelect,
	EmptyState,
	RefreshButton,
} from "@/components/common";
import { Button, Input } from "@/components/ui";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { api } from "@/lib/api";
import { cn, formatRelativeTime } from "@/lib/utils";
import type { Chat, RerankerHealth, RetrievalTrace } from "@/types";

interface RetrievalInspectorPanelProps {
	chats: Chat[];
}

const CandidateTable: FC<{ trace: RetrievalTrace }> = ({ trace }) => {
	if (trace.candidates.length === 0) {
		return (
			<p className="py-2 text-xs text-muted-foreground">
				No candidates matched (dense={trace.denseCount}, fts={trace.ftsCount}).
			</p>
		);
	}

	return (
		<div className="space-y-1.5">
			{trace.candidates.map((c) => (
				<div
					key={c.id}
					className={cn(
						"rounded-md border px-2.5 py-2 text-xs",
						c.selected
							? "border-emerald-500/40 bg-emerald-500/5"
							: "border-border/60 bg-muted/20 opacity-80",
					)}
				>
					<div className="flex items-start justify-between gap-2">
						<p className="break-words text-foreground leading-snug">{c.text}</p>
						<span
							className={cn(
								"shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
								c.selected
									? "bg-emerald-500/15 text-emerald-400"
									: "bg-muted text-muted-foreground",
							)}
						>
							{c.selected ? "KEPT" : c.dropReason || "DROPPED"}
						</span>
					</div>
					<div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[10px] text-muted-foreground">
						<CategoryBadge category={c.category} />
						<span>id:{c.id}</span>
						<span>cos:{c.cosSim.toFixed(3)}</span>
						<span>fts:{c.ftsRank ?? "-"}</span>
						<span>rrf:{c.rrfScore.toFixed(4)}</span>
						{c.rerankScore !== null && (
							<span className="text-foreground">
								rerank:{c.rerankScore.toFixed(3)}
							</span>
						)}
						<span>actr:+{c.actrBonus.toFixed(3)}</span>
						<span className="font-semibold text-foreground">
							final:{c.finalScore.toFixed(3)}
						</span>
					</div>
				</div>
			))}
		</div>
	);
};

const RerankerStatusBar: FC<{
	health: RerankerHealth | null;
	isLoading: boolean;
	onRefresh: () => void;
}> = ({ health, isLoading, onRefresh }) => {
	const badgeClass = !health
		? "text-muted-foreground"
		: health.healthy
			? "rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400"
			: health.configured
				? "rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-400"
				: "rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground";

	const badgeText = !health
		? "Checking..."
		: health.healthy
			? `Online (${health.model || "bge-reranker"})`
			: health.configured
				? `Fallback to RRF (${health.error || "unreachable"})`
				: "Not configured (RRF mode)";

	return (
		<div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-xs">
			<div className="flex items-center gap-2">
				<Activity className="h-3.5 w-3.5 text-muted-foreground" />
				<span className="font-medium">Reranker Sidecar</span>
				<span className={badgeClass}>{badgeText}</span>
			</div>
			<RefreshButton onClick={onRefresh} isLoading={isLoading} />
		</div>
	);
};

const TraceListSection: FC<{ traces: RetrievalTrace[] }> = ({ traces }) => {
	const [expandedId, setExpandedId] = useState<number | null>(null);

	return (
		<div className="space-y-2">
			<div className="flex items-center justify-between px-0.5">
				<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
					Recent Retrieval Traces ({traces.length})
				</h3>
			</div>

			{traces.length === 0 ? (
				<EmptyState
					icon={Search}
					title="No retrieval traces yet"
					description="Run a playground query or chat with the bot to inspect RAG scoring."
				/>
			) : (
				<div className="divide-y divide-border rounded-lg border border-border bg-card">
					{traces.map((t, idx) => {
						const rowKey = t.id ?? idx;
						const isOpen = expandedId === rowKey;
						return (
							<div key={rowKey} className="px-3 py-2">
								<button
									type="button"
									onClick={() => setExpandedId(isOpen ? null : rowKey)}
									className="flex w-full items-center justify-between gap-2 text-left"
								>
									<div className="flex min-w-0 items-center gap-2">
										{isOpen ? (
											<ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
										) : (
											<ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
										)}
										<span className="truncate text-xs font-medium text-foreground">
											{t.rawQuery || "(empty)"}
										</span>
										<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
											{t.source}
										</span>
									</div>
									<div className="flex shrink-0 items-center gap-2 font-mono text-[10px] text-muted-foreground">
										<span>{t.selectedCount} kept</span>
										<span>{t.latency.totalMs}ms</span>
										{t.createdAt ? (
											<span>{formatRelativeTime(t.createdAt)}</span>
										) : null}
									</div>
								</button>
								{isOpen && (
									<div className="mt-2.5 space-y-2 border-t border-border/60 pt-2">
										<div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[10px] text-muted-foreground">
											<span>chat:{t.chatId}</span>
											<span>
												rewrite:{t.usedLlmRewrite ? "llm" : "heuristic"}(
												{t.latency.rewriteMs}ms)
											</span>
											<span>
												rerank:{t.usedReranker ? "on" : "off"}(
												{t.latency.rerankMs}ms)
											</span>
											<span>
												dense:{t.denseCount} ({t.latency.denseMs}ms)
											</span>
											<span>
												fts:{t.ftsCount} ({t.latency.ftsMs}ms)
											</span>
										</div>
										<CandidateTable trace={t} />
									</div>
								)}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
};

export const RetrievalInspectorPanel: FC<RetrievalInspectorPanelProps> = ({
	chats,
}) => {
	const [selectedChatId, setSelectedChatId] = useState<string>(
		chats[0]?.chat_id || "",
	);
	const [query, setQuery] = useState("");
	const [useReranker, setUseReranker] = useState(true);
	const [allowLlmRewrite, setAllowLlmRewrite] = useState(true);
	const [playgroundTrace, setPlaygroundTrace] = useState<RetrievalTrace | null>(
		null,
	);
	const [traces, setTraces] = useState<RetrievalTrace[]>([]);
	const [rerankerHealth, setRerankerHealth] = useState<RerankerHealth | null>(
		null,
	);

	const { isLoading: isLoadingTraces, execute: executeFetchTraces } =
		useAsyncAction();
	const { isLoading: isRunningPlayground, execute: executePlayground } =
		useAsyncAction();

	useEffect(() => {
		if (!selectedChatId && chats[0]?.chat_id) {
			setSelectedChatId(chats[0].chat_id);
		}
	}, [chats, selectedChatId]);

	const loadTraces = useCallback(async () => {
		await executeFetchTraces(
			async () => {
				const res = await api.memories.retrievalTraces({ limit: 30 });
				setTraces(res.traces);
				setRerankerHealth(res.reranker);
			},
			{ errorMessage: "Failed to load retrieval traces" },
		);
	}, [executeFetchTraces]);

	useEffect(() => {
		void loadTraces();
	}, [loadTraces]);

	const handleRunPlayground = async () => {
		if (!selectedChatId || !query.trim()) return;
		await executePlayground(
			async () => {
				const res = await api.memories.retrievalPlayground({
					chatId: selectedChatId,
					query: query.trim(),
					topK: 5,
					useReranker,
					allowLlmRewrite,
				});
				setPlaygroundTrace(res.trace);
				await loadTraces();
			},
			{ errorMessage: "Playground query failed" },
		);
	};

	return (
		<div className="space-y-4">
			<RerankerStatusBar
				health={rerankerHealth}
				isLoading={isLoadingTraces}
				onRefresh={loadTraces}
			/>

			<div className="space-y-3 rounded-lg border border-border bg-card p-3">
				<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
					Retrieval Playground
				</h3>

				<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
					<ChatSelect
						value={selectedChatId}
						onValueChange={setSelectedChatId}
						chats={chats}
						placeholder="Select chat..."
					/>
					<div className="flex gap-2 sm:col-span-2">
						<Input
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter") void handleRunPlayground();
							}}
							placeholder="Test a Turkish or English query..."
							className="h-9 text-xs"
						/>
						<Button
							size="sm"
							onClick={handleRunPlayground}
							disabled={isRunningPlayground || !selectedChatId || !query.trim()}
							className="shrink-0 gap-1"
						>
							<Play className="h-3.5 w-3.5" />
							<span>Run</span>
						</Button>
					</div>
				</div>

				<div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
					<label className="flex cursor-pointer items-center gap-1.5">
						<input
							type="checkbox"
							checked={useReranker}
							onChange={(e) => setUseReranker(e.target.checked)}
							className="rounded border-border"
						/>
						<span>Use Reranker</span>
					</label>
					<label className="flex cursor-pointer items-center gap-1.5">
						<input
							type="checkbox"
							checked={allowLlmRewrite}
							onChange={(e) => setAllowLlmRewrite(e.target.checked)}
							className="rounded border-border"
						/>
						<span>Allow Conditional LLM Rewrite</span>
					</label>
				</div>

				{playgroundTrace && (
					<div className="space-y-2 border-t border-border pt-3">
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground">
							<span>
								total:{" "}
								<strong className="text-foreground">
									{playgroundTrace.latency.totalMs}ms
								</strong>
							</span>
							<span>rewrite:{playgroundTrace.latency.rewriteMs}ms</span>
							<span>embed:{playgroundTrace.latency.embedMs}ms</span>
							<span>dense:{playgroundTrace.latency.denseMs}ms</span>
							<span>fts:{playgroundTrace.latency.ftsMs}ms</span>
							<span>rerank:{playgroundTrace.latency.rerankMs}ms</span>
							<span>
								selected:{" "}
								<strong className="text-foreground">
									{playgroundTrace.selectedCount}
								</strong>
							</span>
						</div>
						{playgroundTrace.semanticQuery !== playgroundTrace.rawQuery && (
							<div className="rounded bg-muted/40 px-2 py-1 text-[11px]">
								<span className="text-muted-foreground">Semantic: </span>
								<span>{playgroundTrace.semanticQuery}</span>
								<span className="ml-2 text-muted-foreground">FTS: </span>
								<span>{playgroundTrace.ftsQuery}</span>
							</div>
						)}
						<CandidateTable trace={playgroundTrace} />
					</div>
				)}
			</div>

			<TraceListSection traces={traces} />
		</div>
	);
};
