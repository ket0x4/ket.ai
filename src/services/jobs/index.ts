import logger from "../../utils/logger";

const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000;

type MaintenanceTask = () => Promise<void> | void;

class BackgroundJobManager {
	private readonly inFlightLocks = new Set<string>();
	private readonly activeTasks = new Set<Promise<void>>();
	private readonly maintenanceTasks: Array<{
		name: string;
		fn: MaintenanceTask;
	}> = [];
	private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
	private shuttingDown = false;

	/**
	 * Schedules a keyed background job with single-flight locking: if a job with
	 * the same key (e.g. `extract:<chatId>`) is already running or shutdown has
	 * started, the duplicate call is skipped cleanly.
	 */
	enqueue(key: string, fn: () => Promise<void>): boolean {
		if (this.shuttingDown) return false;
		if (this.inFlightLocks.has(key)) {
			logger.debug(`[Jobs] Skipping overlapping job '${key}'.`);
			return false;
		}

		this.inFlightLocks.add(key);
		const startedAt = Date.now();
		logger.debug(`[Jobs] Started background job '${key}'.`);
		const promise = (async () => {
			try {
				await fn();
				logger.debug(
					`[Jobs] Completed background job '${key}' in ${Date.now() - startedAt}ms.`,
				);
			} catch (err) {
				logger.error(`[Jobs] Background job '${key}' failed:`, err);
			} finally {
				this.inFlightLocks.delete(key);
			}
		})();

		this.activeTasks.add(promise);
		void promise.finally(() => {
			this.activeTasks.delete(promise);
		});
		return true;
	}

	/**
	 * Registers a periodic maintenance callback (run hourly by the scheduler).
	 */
	registerMaintenanceTask(name: string, fn: MaintenanceTask): void {
		this.maintenanceTasks.push({ name, fn });
	}

	startMaintenanceLoop(): void {
		if (this.maintenanceTimer) return;
		logger.info(
			`[Jobs] Starting maintenance scheduler (${this.maintenanceTasks.length} task(s), interval=60m).`,
		);
		this.maintenanceTimer = setInterval(() => {
			if (this.shuttingDown) return;
			for (const task of this.maintenanceTasks) {
				this.enqueue(`maintenance:${task.name}`, async () => {
					await task.fn();
				});
			}
		}, MAINTENANCE_INTERVAL_MS);

		// Also run an initial maintenance sweep 15s after startup (non-blocking).
		const bootTimer = setTimeout(() => {
			if (this.shuttingDown) return;
			for (const task of this.maintenanceTasks) {
				this.enqueue(`maintenance:${task.name}`, async () => {
					await task.fn();
				});
			}
		}, 15_000);
		bootTimer.unref?.();
		this.maintenanceTimer.unref?.();
	}

	/**
	 * Stops scheduling new jobs and waits up to `timeoutMs` for all in-flight
	 * background tasks to finish before the database is closed.
	 */
	async shutdown(timeoutMs = SHUTDOWN_DRAIN_TIMEOUT_MS): Promise<void> {
		this.shuttingDown = true;
		if (this.maintenanceTimer) {
			clearInterval(this.maintenanceTimer);
			this.maintenanceTimer = null;
		}

		if (this.activeTasks.size === 0) return;

		logger.info(
			`[Jobs] Waiting for ${this.activeTasks.size} active background job(s) to drain (max ${timeoutMs}ms)...`,
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.allSettled([...this.activeTasks]),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, timeoutMs);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
		if (this.activeTasks.size > 0) {
			logger.warn(
				`[Jobs] Shutdown timeout reached with ${this.activeTasks.size} background job(s) still running.`,
			);
		}
	}
}

export const jobManager = new BackgroundJobManager();
