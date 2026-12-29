import { ScrollText, Settings2, Wrench } from "lucide-react";
import type { FC } from "react";
import { PageHeader } from "@/components/common";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BotSettingsCard, LiveLogsCard, ToolTracesCard } from "./system";

export const SystemTab: FC = () => {
	return (
		<div className="space-y-4">
			<PageHeader title="System" />

			<Tabs defaultValue="config" className="w-full space-y-3">
				<TabsList className="rounded-xl border border-border bg-card">
					<TabsTrigger value="config">
						<Settings2 />
						<span>Config</span>
					</TabsTrigger>
					<TabsTrigger value="logs">
						<ScrollText />
						<span>Logs</span>
					</TabsTrigger>
					<TabsTrigger value="traces">
						<Wrench />
						<span>Traces</span>
					</TabsTrigger>
				</TabsList>

				<TabsContent value="config">
					<BotSettingsCard />
				</TabsContent>
				<TabsContent value="logs">
					<LiveLogsCard />
				</TabsContent>
				<TabsContent value="traces">
					<ToolTracesCard />
				</TabsContent>
			</Tabs>
		</div>
	);
};
