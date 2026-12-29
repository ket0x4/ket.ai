import { ChevronDown, ChevronRight } from "lucide-react";
import { type FC, useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { CopyButton, RefreshButton, SearchInput } from "@/components/common";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api } from "@/lib/api";
import type { ToolTrace } from "@/types";

function formatPrettyJson(val: unknown): string {
	if (typeof val === "string") return val;
	try {
		return JSON.stringify(val, null, 2);
	} catch {
		return String(val);
	}
}

const TraceRow: FC<{ trace: ToolTrace }> = ({ trace }) => {
	const [expanded, setExpanded] = useState(false);
	const argsCompact = useMemo(() => {
		try {
			return JSON.stringify(trace.args ?? {});
		} catch {
			return "";
		}
	}, [trace.args]);

	const copyPayload = useMemo(
		() =>
			JSON.stringify(
				{
					tool: trace.toolName,
					timestamp: trace.timestamp,
					args: trace.args,
					result: trace.result,
				},
				null,
				2,
			),
		[trace],
	);

	return (
		<div className="rounded-lg border border-border/60 bg-background px-3 py-2.5">
			<div className="flex items-center justify-between gap-2">
				<button
					type="button"
					onClick={() => setExpanded((v) => !v)}
					className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
				>
					{expanded ? (
						<ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
					) : (
						<ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
					)}
					<span className="truncate font-mono text-xs font-semibold text-primary">
						{trace.toolName}
					</span>
				</button>

				<div className="flex shrink-0 items-center gap-1">
					<span className="font-mono text-[10px] text-muted-foreground tnum">
						{new Date(trace.timestamp).toLocaleTimeString()}
					</span>
					<CopyButton text={copyPayload} />
				</div>
			</div>

			{!expanded ? (
				<button
					type="button"
					onClick={() => setExpanded(true)}
					className="mt-1.5 w-full text-left"
				>
					<p className="truncate font-mono text-[11px] text-muted-foreground">
						{argsCompact}
					</p>
				</button>
			) : (
				<div className="mt-2 space-y-2 border-t border-border/50 pt-2 font-mono text-[11px]">
					<div>
						<div className="mb-1 text-[10px] uppercase tracking-wider text-muted-foreground">
							Args
						</div>
						<pre className="overflow-x-auto whitespace-pre-wrap break-words rounded bg-secondary/40 p-2 text-foreground/90">
							{formatPrettyJson(trace.args)}
						</pre>
					</div>
					{trace.result !== undefined && (
						<div>
							<div className="mb-1 text-[10px] uppercase tracking-wider text-muted-foreground">
								Result
							</div>
							<pre className="overflow-x-auto whitespace-pre-wrap break-words rounded bg-secondary/40 p-2 text-emerald-400/90">
								{formatPrettyJson(trace.result)}
							</pre>
						</div>
					)}
				</div>
			)}
		</div>
	);
};

export const ToolTracesCard: FC = () => {
	const [traces, setTraces] = useState<ToolTrace[]>([]);
	const [search, setSearch] = useState("");
	const [isLoading, setIsLoading] = useState(false);

	const loadTraces = useCallback(async () => {
		try {
			setIsLoading(true);
			const data = await api.traces.get();
			setTraces(data.traces || []);
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : "Failed to fetch traces";
			toast.error(msg);
		} finally {
			setIsLoading(false);
		}
	}, []);

	useEffect(() => {
		loadTraces();
	}, [loadTraces]);

	const filtered = useMemo(() => {
		const q = search.trim().toLowerCase();
		if (!q) return traces;
		return traces.filter(
			(t) =>
				t.toolName.toLowerCase().includes(q) ||
				JSON.stringify(t.args ?? {})
					.toLowerCase()
					.includes(q),
		);
	}, [traces, search]);

	return (
		<Card>
			<CardHeader className="flex-row items-center justify-between py-3">
				<div className="flex items-baseline gap-2">
					<CardTitle>Tool calls</CardTitle>
					<span className="font-mono text-[11px] text-muted-foreground tnum">
						{filtered.length}
					</span>
				</div>
				<RefreshButton onClick={loadTraces} isLoading={isLoading} />
			</CardHeader>

			<CardContent className="space-y-2.5">
				<SearchInput
					placeholder="Filter tool calls..."
					value={search}
					onChange={setSearch}
					showClearButton
					className="h-8 text-xs"
				/>

				<div className="space-y-2 pt-1">
					{isLoading && traces.length === 0 ? (
						<div className="py-10 text-center text-xs text-muted-foreground">
							Loading...
						</div>
					) : filtered.length > 0 ? (
						filtered.map((t) => (
							<TraceRow key={`${t.toolName}-${t.timestamp}`} trace={t} />
						))
					) : (
						<div className="py-10 text-center text-xs text-muted-foreground">
							No tool calls.
						</div>
					)}
				</div>
			</CardContent>
		</Card>
	);
};
