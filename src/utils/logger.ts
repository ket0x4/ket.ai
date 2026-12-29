import fs from "node:fs";
import path from "node:path";
import { IS_TEST } from "../config/env.js";
import {
	formatArgs,
	formatConsoleLine,
	formatFileLine,
	formatTimestamp,
} from "./log/format";
import { LOG_LEVEL_SEVERITY } from "./log/levels";
import { RotatingFileSink } from "./log/sink";
import type { LogLevel } from "./log/types";

interface LoggerConfigProvider {
	LOG_LEVEL: LogLevel;
	LOG_DIR: string;
	LOG_MAX_SIZE_MB: number;
}

interface ScopedLogger {
	debug: (message: string, ...args: unknown[]) => void;
	info: (message: string, ...args: unknown[]) => void;
	warn: (message: string, ...args: unknown[]) => void;
	error: (message: string | Error, ...args: unknown[]) => void;
}

class Logger {
	private appSink: RotatingFileSink | null = null;
	private errorSink: RotatingFileSink | null = null;
	private configProvider: (() => LoggerConfigProvider) | null = null;
	private readonly isTestEnv: boolean;
	private appBuffer: string[] = [];
	private errorBuffer: string[] = [];
	private flushScheduled = false;

	constructor() {
		this.isTestEnv = IS_TEST;
	}

	/**
	 * Binds runtime config lazily so importing `logger` in standalone scripts or
	 * utilities never forces `config.json` validation.
	 */
	public bindConfig(provider: () => LoggerConfigProvider): void {
		this.configProvider = provider;
		this.ensureSinks();
	}

	private getLevel(): LogLevel {
		try {
			return this.configProvider?.().LOG_LEVEL ?? "info";
		} catch {
			return "info";
		}
	}

	private ensureSinks(): void {
		if (this.appSink && this.errorSink) return;
		const cfg = this.configProvider?.();
		const logDirRel = cfg?.LOG_DIR || "logs";
		const maxMb = cfg?.LOG_MAX_SIZE_MB || 5;
		try {
			const logDir = path.resolve(process.cwd(), logDirRel);
			if (!fs.existsSync(logDir)) {
				fs.mkdirSync(logDir, { recursive: true });
			}
			const maxBytes = maxMb * 1024 * 1024;
			this.appSink = new RotatingFileSink(
				path.join(logDir, "app.log"),
				maxBytes,
			);
			this.errorSink = new RotatingFileSink(
				path.join(logDir, "error.log"),
				maxBytes,
			);
		} catch {
			// Fallback to console-only logging if filesystem is unavailable
		}
	}

	private drain(): { app: string[]; error: string[] } {
		const app = this.appBuffer;
		const error = this.errorBuffer;
		this.appBuffer = [];
		this.errorBuffer = [];
		return { app, error };
	}

	private scheduleFlush(): void {
		if (this.flushScheduled) return;
		this.flushScheduled = true;
		setImmediate(() => this.flush());
	}

	/** Flushes buffered lines without blocking the event loop. */
	public flush(): void {
		this.flushScheduled = false;
		this.ensureSinks();
		const { app, error } = this.drain();
		this.appSink?.write(app, false);
		this.errorSink?.write(error, false);
	}

	/** Synchronously flushes buffers; use during shutdown to avoid losing logs. */
	public flushSync(): void {
		this.flushScheduled = false;
		this.ensureSinks();
		const { app, error } = this.drain();
		this.appSink?.write(app, true);
		this.errorSink?.write(error, true);
	}

	public log(level: LogLevel, message: string, ...args: unknown[]): void {
		if (LOG_LEVEL_SEVERITY[level] < LOG_LEVEL_SEVERITY[this.getLevel()]) {
			return;
		}

		const timestamp = formatTimestamp();
		const argsText = formatArgs(args);
		const fullText = argsText ? `${message} ${argsText}` : message;

		const consoleLine = formatConsoleLine(level, timestamp, fullText);
		if (level === "error") {
			console.error(consoleLine);
		} else if (level === "warn") {
			console.warn(consoleLine);
		} else {
			console.log(consoleLine);
		}

		if (!this.configProvider) return;
		this.ensureSinks();

		const fileLine = formatFileLine(level, timestamp, fullText);
		if (this.isTestEnv) {
			this.appSink?.write([fileLine], true);
			if (level === "warn" || level === "error") {
				this.errorSink?.write([fileLine], true);
			}
			return;
		}

		this.appBuffer.push(fileLine);
		if (level === "warn" || level === "error") {
			this.errorBuffer.push(fileLine);
		}
		this.scheduleFlush();
	}

	public debug(message: string, ...args: unknown[]): void {
		this.log("debug", message, ...args);
	}

	public info(message: string, ...args: unknown[]): void {
		this.log("info", message, ...args);
	}

	public warn(message: string, ...args: unknown[]): void {
		this.log("warn", message, ...args);
	}

	public error(message: string | Error, ...args: unknown[]): void {
		if (message instanceof Error) {
			this.log("error", message.message, message, ...args);
		} else {
			this.log("error", message, ...args);
		}
	}

	/**
	 * Returns a lightweight scoped logger that prefixes every entry with `[scope]`.
	 */
	public child(scope: string): ScopedLogger {
		const prefix = `[${scope}]`;
		return {
			debug: (message, ...args) => this.debug(`${prefix} ${message}`, ...args),
			info: (message, ...args) => this.info(`${prefix} ${message}`, ...args),
			warn: (message, ...args) => this.warn(`${prefix} ${message}`, ...args),
			error: (message, ...args) => {
				if (message instanceof Error) {
					this.log("error", `${prefix} ${message.message}`, message, ...args);
				} else {
					this.error(`${prefix} ${message}`, ...args);
				}
			},
		};
	}
}

const logger = new Logger();
export default logger;
