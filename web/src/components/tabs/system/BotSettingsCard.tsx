import { Cpu, Gauge, RotateCcw, Sliders, Terminal } from "lucide-react";
import { type FC, useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { LoadingState, RefreshButton } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { api } from "@/lib/api";
import type { BotSettings } from "@/types";

interface ToggleRowProps {
	id: string;
	title: string;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
}

const ToggleRow: FC<ToggleRowProps> = ({
	id,
	title,
	checked,
	onCheckedChange,
}) => (
	<div className="flex items-center justify-between gap-3 py-2">
		<label htmlFor={id} className="text-xs text-foreground">
			{title}
		</label>
		<Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
	</div>
);

function parseClampedInt(
	raw: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const parsed = Number.parseInt(raw, 10);
	if (Number.isNaN(parsed)) return fallback;
	return Math.min(max, Math.max(min, parsed));
}

interface ClampedNumberFieldProps {
	id: string;
	label: string;
	value: number;
	min: number;
	max: number;
	onChange: (next: number) => void;
}

const ClampedNumberField: FC<ClampedNumberFieldProps> = ({
	id,
	label,
	value,
	min,
	max,
	onChange,
}) => {
	const [draft, setDraft] = useState(String(value));

	useEffect(() => {
		setDraft(String(value));
	}, [value]);

	return (
		<div className="space-y-1.5">
			<label htmlFor={id} className="text-xs text-muted-foreground">
				{label}
			</label>
			<Input
				id={id}
				type="number"
				min={min}
				max={max}
				value={draft}
				onChange={(e) => {
					const raw = e.target.value;
					setDraft(raw);
					const num = Number.parseInt(raw, 10);
					if (!Number.isNaN(num)) {
						onChange(Math.min(max, Math.max(min, num)));
					}
				}}
				onBlur={() => {
					const clamped = parseClampedInt(draft, value, min, max);
					setDraft(String(clamped));
					onChange(clamped);
				}}
			/>
		</div>
	);
};

interface SectionProps {
	settings: BotSettings;
	onPatch: (patch: Partial<BotSettings>) => void;
}

const ModelSettingsTab: FC<SectionProps> = ({ settings, onPatch }) => (
	<div className="grid grid-cols-1 gap-3 pt-3 sm:grid-cols-2">
		<div className="space-y-1.5">
			<label
				htmlFor="input-model-sys"
				className="text-xs text-muted-foreground"
			>
				Chat model
			</label>
			<Input
				id="input-model-sys"
				placeholder="default"
				value={settings.openai_model ?? ""}
				onChange={(e) => onPatch({ openai_model: e.target.value })}
			/>
		</div>

		<div className="space-y-1.5">
			<label
				htmlFor="input-fast-model-sys"
				className="text-xs text-muted-foreground"
			>
				Fast / utility model (optional)
			</label>
			<Input
				id="input-fast-model-sys"
				placeholder="Falls back to chat model"
				value={settings.openai_fast_model ?? ""}
				onChange={(e) => onPatch({ openai_fast_model: e.target.value })}
			/>
		</div>

		<div className="space-y-1.5">
			<label
				htmlFor="input-vision-model-sys"
				className="text-xs text-muted-foreground"
			>
				Vision model (optional)
			</label>
			<Input
				id="input-vision-model-sys"
				placeholder="Falls back to chat model"
				value={settings.openai_vision_model ?? ""}
				onChange={(e) => onPatch({ openai_vision_model: e.target.value })}
			/>
		</div>

		<div className="space-y-1.5">
			<label
				htmlFor="input-openai-baseurl-sys"
				className="text-xs text-muted-foreground"
			>
				Chat base URL
			</label>
			<Input
				id="input-openai-baseurl-sys"
				placeholder="http://localhost:8080/v1"
				value={settings.openai_base_url ?? ""}
				onChange={(e) => onPatch({ openai_base_url: e.target.value })}
			/>
		</div>

		<div className="space-y-1.5 sm:col-span-2">
			<label
				htmlFor="input-openai-apikey-sys"
				className="text-xs text-muted-foreground"
			>
				Chat API key (leave blank to keep current)
			</label>
			<Input
				id="input-openai-apikey-sys"
				type="password"
				placeholder="••••••••"
				value={settings.openai_api_key ?? ""}
				onChange={(e) => onPatch({ openai_api_key: e.target.value })}
			/>
		</div>

		<div className="space-y-1.5">
			<label
				htmlFor="input-embedding-model-sys"
				className="text-xs text-muted-foreground"
			>
				Embedding model
			</label>
			<Input
				id="input-embedding-model-sys"
				placeholder="text-embedding-3-small"
				value={settings.openai_embedding_model ?? ""}
				onChange={(e) => onPatch({ openai_embedding_model: e.target.value })}
			/>
		</div>

		<div className="space-y-1.5">
			<label
				htmlFor="input-embedding-baseurl-sys"
				className="text-xs text-muted-foreground"
			>
				Embedding base URL
			</label>
			<Input
				id="input-embedding-baseurl-sys"
				placeholder="http://localhost:8080/v1"
				value={settings.openai_embedding_base_url ?? ""}
				onChange={(e) => onPatch({ openai_embedding_base_url: e.target.value })}
			/>
		</div>

		<div className="space-y-1.5 sm:col-span-2">
			<label
				htmlFor="input-embedding-apikey-sys"
				className="text-xs text-muted-foreground"
			>
				Embedding API key (leave blank to keep current)
			</label>
			<Input
				id="input-embedding-apikey-sys"
				type="password"
				placeholder="••••••••"
				value={settings.openai_embedding_api_key ?? ""}
				onChange={(e) => onPatch({ openai_embedding_api_key: e.target.value })}
			/>
		</div>
	</div>
);

const ContextSettingsTab: FC<SectionProps> = ({ settings, onPatch }) => (
	<div className="space-y-3 pt-3">
		<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
			<ClampedNumberField
				id="input-history-limit-sys"
				label="History turns"
				value={settings.chat_history_limit ?? 20}
				min={1}
				max={100}
				onChange={(val) => onPatch({ chat_history_limit: val })}
			/>

			<ClampedNumberField
				id="input-context-tokens-sys"
				label="Max context tokens"
				value={settings.max_context_tokens ?? 32768}
				min={2048}
				max={2000000}
				onChange={(val) => onPatch({ max_context_tokens: val })}
			/>

			<ClampedNumberField
				id="input-daily-token-limit-sys"
				label="Daily token limit / chat (0 = off)"
				value={settings.daily_token_limit_per_chat ?? 0}
				min={0}
				max={100000000}
				onChange={(val) => onPatch({ daily_token_limit_per_chat: val })}
			/>
		</div>

		<div className="divide-y divide-border/60 border-t border-border/60 pt-1">
			<ToggleRow
				id="toggle-prompt-cache-key"
				title="Send prompt_cache_key (cloud endpoints)"
				checked={settings.enable_prompt_cache_key ?? false}
				onCheckedChange={(val) => onPatch({ enable_prompt_cache_key: val })}
			/>
		</div>
	</div>
);

const SandboxSettingsTab: FC<SectionProps> = ({ settings, onPatch }) => (
	<div className="space-y-3 pt-3">
		<div className="divide-y divide-border/60">
			<ToggleRow
				id="toggle-code-execution"
				title="Code execution & workspace tools"
				checked={settings.enable_code_execution ?? true}
				onCheckedChange={(val) => onPatch({ enable_code_execution: val })}
			/>
			<ToggleRow
				id="toggle-fetch-url"
				title="URL reader (fetch_url)"
				checked={settings.enable_fetch_url ?? true}
				onCheckedChange={(val) => onPatch({ enable_fetch_url: val })}
			/>
			<ToggleRow
				id="toggle-web-search"
				title="Web search (SearXNG)"
				checked={settings.enable_web_search ?? true}
				onCheckedChange={(val) => onPatch({ enable_web_search: val })}
			/>
		</div>

		<div className="grid grid-cols-1 gap-3 border-t border-border/60 pt-3 sm:grid-cols-2">
			<ClampedNumberField
				id="input-agent-steps-sys"
				label="Max agent steps"
				value={settings.max_agent_steps ?? 6}
				min={1}
				max={100}
				onChange={(val) => onPatch({ max_agent_steps: val })}
			/>

			<ClampedNumberField
				id="input-sandbox-timeout-sys"
				label="Sandbox timeout (ms)"
				value={settings.sandbox_timeout_ms ?? 45000}
				min={1000}
				max={300000}
				onChange={(val) => onPatch({ sandbox_timeout_ms: val })}
			/>

			<div className="space-y-1.5 sm:col-span-2">
				<label
					htmlFor="input-sandbox-url-sys"
					className="text-xs text-muted-foreground"
				>
					Sandbox URL
				</label>
				<Input
					id="input-sandbox-url-sys"
					placeholder="http://ket-sandbox:8080"
					value={settings.sandbox_url ?? ""}
					onChange={(e) => onPatch({ sandbox_url: e.target.value })}
				/>
			</div>

			<div className="space-y-1.5 sm:col-span-2">
				<label
					htmlFor="input-searxng-url-sys"
					className="text-xs text-muted-foreground"
				>
					SearXNG URL
				</label>
				<Input
					id="input-searxng-url-sys"
					placeholder="http://ket-searxng:8080"
					value={settings.searxng_url ?? ""}
					onChange={(e) => onPatch({ searxng_url: e.target.value })}
				/>
			</div>
		</div>
	</div>
);

const BehaviorSettingsTab: FC<SectionProps> = ({ settings, onPatch }) => {
	const isSpontaneousOn = settings.enable_spontaneous_replies ?? true;
	const replyProbPct = Math.round(
		(settings.default_reply_probability ?? 0.05) * 100,
	);

	return (
		<div className="space-y-4 pt-3">
			<ToggleRow
				id="toggle-spontaneous"
				title="Spontaneous replies"
				checked={isSpontaneousOn}
				onCheckedChange={(val) => onPatch({ enable_spontaneous_replies: val })}
			/>

			<div className="space-y-2">
				<div className="flex items-center justify-between text-xs">
					<span className="text-muted-foreground">Default reply rate</span>
					<span className="font-mono font-medium text-foreground tnum">
						{replyProbPct}%
					</span>
				</div>
				<Slider
					value={[replyProbPct]}
					min={0}
					max={100}
					step={1}
					disabled={!isSpontaneousOn}
					onValueChange={(val) =>
						onPatch({ default_reply_probability: val[0] / 100 })
					}
					aria-label="Default reply rate"
				/>
			</div>

			<div className="max-w-xs space-y-1.5 border-t border-border/60 pt-3">
				<label
					htmlFor="select-log-level-sys"
					className="text-xs text-muted-foreground"
				>
					Log level
				</label>
				<Select
					value={settings.log_level || "info"}
					onValueChange={(val) => onPatch({ log_level: val })}
				>
					<SelectTrigger id="select-log-level-sys" className="w-full">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="debug">debug</SelectItem>
						<SelectItem value="info">info</SelectItem>
						<SelectItem value="warn">warn</SelectItem>
						<SelectItem value="error">error</SelectItem>
					</SelectContent>
				</Select>
			</div>
		</div>
	);
};

export const BotSettingsCard: FC = () => {
	const [savedSettings, setSavedSettings] = useState<BotSettings | null>(null);
	const [settings, setSettings] = useState<BotSettings | null>(null);
	const [isLoading, setIsLoading] = useState(true);

	const { isLoading: isSaving, execute: executeSave } = useAsyncAction();
	const { isLoading: isReindexing, execute: executeReindex } = useAsyncAction();

	const applySnapshot = useCallback((data: BotSettings) => {
		const normalized: BotSettings = {
			...data,
			openai_api_key: "",
			openai_embedding_api_key: "",
		};
		setSavedSettings(normalized);
		setSettings(normalized);
	}, []);

	const loadSettings = useCallback(async () => {
		try {
			setIsLoading(true);
			const data = await api.settings.get();
			applySnapshot(data);
		} catch (err: unknown) {
			const msg =
				err instanceof Error ? err.message : "Failed to load settings";
			toast.error(msg);
		} finally {
			setIsLoading(false);
		}
	}, [applySnapshot]);

	useEffect(() => {
		loadSettings();
	}, [loadSettings]);

	const handlePatch = useCallback((patch: Partial<BotSettings>) => {
		setSettings((prev) => (prev ? { ...prev, ...patch } : prev));
	}, []);

	const dirtyPatch = useMemo(() => {
		const patch: Partial<BotSettings> = {};
		if (!settings || !savedSettings) return patch;

		const keys = Object.keys(settings) as Array<keyof BotSettings>;
		for (const key of keys) {
			const nextVal = settings[key];
			if (nextVal === savedSettings[key]) continue;
			if (
				(key === "openai_api_key" || key === "openai_embedding_api_key") &&
				!String(nextVal ?? "").trim()
			) {
				continue;
			}
			// biome-ignore lint/suspicious/noExplicitAny: dynamic key assignment on Partial<BotSettings>
			(patch as any)[key] = nextVal;
		}
		return patch;
	}, [settings, savedSettings]);

	const hasChanges = Object.keys(dirtyPatch).length > 0;

	const handleSaveSettings = async () => {
		const current = settings;
		if (!hasChanges || !current) return;
		await executeSave(
			async () => {
				const res = await api.settings.update(dirtyPatch);
				applySnapshot(res.settings ?? current);
			},
			{
				successMessage: "Saved.",
				errorMessage: "Save failed",
			},
		);
	};

	return (
		<Card>
			<CardHeader className="flex-row items-center justify-between gap-2 py-3">
				<CardTitle>Configuration</CardTitle>
				<RefreshButton onClick={loadSettings} isLoading={isLoading} />
			</CardHeader>

			<CardContent className="space-y-4">
				{!settings ? (
					<LoadingState className="py-6" />
				) : (
					<>
						<Tabs defaultValue="model" className="w-full">
							<TabsList className="rounded-lg border border-border/60 bg-secondary/40">
								<TabsTrigger value="model">
									<Cpu />
									<span>Model</span>
								</TabsTrigger>
								<TabsTrigger value="context">
									<Gauge />
									<span>Context</span>
								</TabsTrigger>
								<TabsTrigger value="sandbox">
									<Terminal />
									<span>Sandbox</span>
								</TabsTrigger>
								<TabsTrigger value="behavior">
									<Sliders />
									<span>Behavior</span>
								</TabsTrigger>
							</TabsList>

							<TabsContent value="model">
								<ModelSettingsTab settings={settings} onPatch={handlePatch} />
							</TabsContent>
							<TabsContent value="context">
								<ContextSettingsTab settings={settings} onPatch={handlePatch} />
							</TabsContent>
							<TabsContent value="sandbox">
								<SandboxSettingsTab settings={settings} onPatch={handlePatch} />
							</TabsContent>
							<TabsContent value="behavior">
								<BehaviorSettingsTab
									settings={settings}
									onPatch={handlePatch}
								/>
							</TabsContent>
						</Tabs>

						<div className="flex items-center justify-between gap-1.5 border-t border-border/60 pt-4">
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={isReindexing}
								onClick={() =>
									executeReindex(
										async () => {
											const res = await api.memories.reindex();
											toast.success(
												`Reindexed ${res.reindexed} memories${res.remaining > 0 ? " (continuing in background)" : ""}.`,
											);
										},
										{ errorMessage: "Reindex failed" },
									)
								}
							>
								{isReindexing ? "Reindexing..." : "Reindex memories"}
							</Button>
							<div className="flex items-center gap-1.5">
								{hasChanges && (
									<Button
										type="button"
										variant="ghost"
										size="sm"
										onClick={() => setSettings(savedSettings)}
										disabled={isSaving}
										className="gap-1"
									>
										<RotateCcw className="h-3.5 w-3.5" />
										<span>Reset</span>
									</Button>
								)}
								<Button
									onClick={handleSaveSettings}
									disabled={!hasChanges || isSaving}
									size="sm"
								>
									{isSaving ? "Saving" : "Save"}
								</Button>
							</div>
						</div>
					</>
				)}
			</CardContent>
		</Card>
	);
};
