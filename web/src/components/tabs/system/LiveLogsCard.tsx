import { ArrowDownUp, Radio } from "lucide-react";
import { type FC, useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { CopyButton, RefreshButton, SearchInput } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { LogEntry } from "@/types";

const LOG_LEVELS = ["ALL", "DEBUG", "INFO", "WARN", "ERROR"] as const;

const LEVEL_BADGE: Record<string, string> = {
	DEBUG: "bg-secondary text-muted-foreground",
	INFO: "bg-primary/15 text-primary",
	WARN: "bg-amber-500/15 text-amber-400",
	ERROR: "bg-rose-500/15 text-rose-400",
};

const LEVEL_BORDER: Record<string, string> = {
	DEBUG: "border-l-border",
	INFO: "border-l-primary/50",
	WARN: "border-l-amber-400",
	ERROR: "border-l-rose-400",
};

function parseLogSource(message: string): {
	source: string | null;
	body: string;
} {
	const match = message.match(/^\[([^\]]{1,32})\]\s*([\s\S]*)$/);
	if (!match) return { source: null, body: message };
	const rawTag = match[1] ?? "";
	// Collapse per-trace tags like "Agent:trace_xyz" into "Agent" for grouping
	const cleanTag = rawTag.split(":")[0]?.trim() || rawTag;
	return { source: cleanTag, body: match[2] || message };
}

const LogCardRow: FC<{ entry: LogEntry }> = ({ entry }) => {
	const [expanded, setExpanded] = useState(false);
	const level = (entry.level || "INFO").toUpperCase();
	const time = entry.timestamp ? entry.timestamp.slice(11, 19) : "";
	const { source, body } = useMemo(
		() => parseLogSource(entry.message || ""),
		[entry.message],
	);
	const copyPayload =
		`${entry.timestamp || ""} [${level}] ${entry.message || ""}`.trim();

	return (
		<div
			className={cn(
				"rounded-lg border border-border/60 border-l-2 bg-background px-3 py-2.5",
				LEVEL_BORDER[level] ?? "border-l-border",
			)}
		>
			<div className="mb-1.5 flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<span
						className={cn(
							"rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide",
							LEVEL_BADGE[level] ?? LEVEL_BADGE.INFO,
						)}
					>
						{level}
					</span>
					{source && (
						<span className="truncate rounded bg-secondary/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
							{source}
						</span>
					)}
				</div>

				<div className="flex shrink-0 items-center gap-1">
					<span
						className="font-mono text-[10px] text-muted-foreground tnum"
						title={entry.timestamp || undefined}
					>
						{time}
					</span>
					<CopyButton text={copyPayload} />
				</div>
			</div>

			<button
				type="button"
				onClick={() => setExpanded((prev) => !prev)}
				className="w-full text-left"
			>
				<p
					className={cn(
						"whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground/90",
						!expanded && "line-clamp-3",
					)}
				>
					{body}
				</p>
			</button>
		</div>
	);
};

export const LiveLogsCard: FC = () => {
	const [logs, setLogs] = useState<LogEntry[]>([]);
	const [logType, setLogType] = useState<"app" | "error">("app");
	const [logLevelFilter, setLogLevelFilter] = useState<string>("ALL");
	const [sourceFilter, setSourceFilter] = useState<string>("ALL");
	const [logSearch, setLogSearch] = useState("");
	const [newestFirst, setNewestFirst] = useState(true);
	const [autoRefresh, setAutoRefresh] = useState(false);
	const [isLoading, setIsLoading] = useState(false);

	const loadLogs = useCallback(async () => {
		try {
			setIsLoading(true);
			const data = await api.logs.get({
				type: logType,
				level: logLevelFilter,
				limit: 250,
			});
			setLogs(data.logs || []);
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : "Failed to fetch logs";
			toast.error(msg);
		} finally {
			setIsLoading(false);
		}
	}, [logType, logLevelFilter]);

	useEffect(() => {
		loadLogs();
	}, [loadLogs]);

	useEffect(() => {
		if (!autoRefresh) return;
		const id = setInterval(() => {
			loadLogs();
		}, 5000);
		return () => clearInterval(id);
	}, [autoRefresh, loadLogs]);

	const availableSources = useMemo(() => {
		const counts = new Map<string, number>();
		for (const l of logs) {
			const { source } = parseLogSource(l.message || "");
			if (source) counts.set(source, (counts.get(source) ?? 0) + 1);
		}
		return [...counts.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 8)
			.map(([name]) => name);
	}, [logs]);

	const filteredLogs = useMemo(() => {
		const query = logSearch.trim().toLowerCase();
		const list = logs.filter((l) => {
			if (sourceFilter !== "ALL") {
				const { source } = parseLogSource(l.message || "");
				if (source !== sourceFilter) return false;
			}
			if (!query) return true;
			return (
				l.message.toLowerCase().includes(query) ||
				l.timestamp?.toLowerCase().includes(query) ||
				l.level?.toLowerCase().includes(query)
			);
		});
		return newestFirst ? [...list].reverse() : list;
	}, [logs, logSearch, sourceFilter, newestFirst]);

	return (
		<Card>
			<CardHeader className="flex-row items-center justify-between gap-2 py-3">
				<div className="flex items-baseline gap-2">
					<CardTitle>Logs</CardTitle>
					<span className="font-mono text-[11px] text-muted-foreground tnum">
						{filteredLogs.length}
					</span>
				</div>
				<div className="flex items-center gap-1">
					<Button
						type="button"
						variant={autoRefresh ? "secondary" : "ghost"}
						size="sm"
						onClick={() => setAutoRefresh((v) => !v)}
						className={cn(
							"h-7 gap-1 px-2 text-[11px]",
							autoRefresh && "text-emerald-400",
						)}
						title="Auto-refresh every 5s"
					>
						<Radio className="h-3.5 w-3.5" />
						<span>{autoRefresh ? "Live" : "Paused"}</span>
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						onClick={() => setNewestFirst((v) => !v)}
						className="h-7 w-7"
						title={newestFirst ? "Newest first" : "Oldest first"}
					>
						<ArrowDownUp className="h-3.5 w-3.5" />
					</Button>
					<RefreshButton onClick={loadLogs} isLoading={isLoading} />
				</div>
			</CardHeader>

			<CardContent className="space-y-2.5">
				<div className="flex items-center gap-1.5">
					<Select
						value={logType}
						onValueChange={(val) => setLogType(val as "app" | "error")}
					>
						<SelectTrigger className="h-8 w-28 text-xs">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="app">app.log</SelectItem>
							<SelectItem value="error">error.log</SelectItem>
						</SelectContent>
					</Select>

					<SearchInput
						placeholder="Search logs..."
						value={logSearch}
						onChange={setLogSearch}
						showClearButton
						containerClassName="flex-1"
						className="h-8 text-xs"
					/>
				</div>

				<div className="flex items-center gap-1 overflow-x-auto pb-0.5 no-scrollbar">
					{LOG_LEVELS.map((level) => (
						<button
							type="button"
							key={level}
							onClick={() => setLogLevelFilter(level)}
							className={cn(
								"shrink-0 rounded-md border px-2.5 py-1 text-[11px] font-medium",
								logLevelFilter === level
									? "border-primary/40 bg-primary/15 text-primary"
									: "border-border/60 bg-secondary/40 text-muted-foreground hover:text-foreground",
							)}
						>
							{level}
						</button>
					))}
				</div>

				{availableSources.length > 0 && (
					<div className="flex items-center gap-1 overflow-x-auto pb-0.5 no-scrollbar">
						<button
							type="button"
							onClick={() => setSourceFilter("ALL")}
							className={cn(
								"shrink-0 rounded-md px-2 py-0.5 font-mono text-[10px]",
								sourceFilter === "ALL"
									? "bg-white/15 text-foreground"
									: "bg-secondary/40 text-muted-foreground hover:text-foreground",
							)}
						>
							All sources
						</button>
						{availableSources.map((src) => (
							<button
								type="button"
								key={src}
								onClick={() => setSourceFilter(src)}
								className={cn(
									"shrink-0 rounded-md px-2 py-0.5 font-mono text-[10px]",
									sourceFilter === src
										? "bg-white/15 text-foreground"
										: "bg-secondary/40 text-muted-foreground hover:text-foreground",
								)}
							>
								{src}
							</button>
						))}
					</div>
				)}

				<div className="space-y-2 pt-1">
					{isLoading && logs.length === 0 ? (
						<div className="py-10 text-center text-xs text-muted-foreground">
							Loading...
						</div>
					) : filteredLogs.length > 0 ? (
						filteredLogs.map((entry, index) => (
							<LogCardRow
								key={entry.id ?? `${entry.timestamp}-${index}`}
								entry={entry}
							/>
						))
					) : (
						<div className="py-10 text-center text-xs text-muted-foreground">
							No logs match your filters.
						</div>
					)}
				</div>
			</CardContent>
		</Card>
	);
};
