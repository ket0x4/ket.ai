import fs from "node:fs";

const ERROR_REPORT_COOLDOWN_MS = 60_000;

/**
 * Appends pre-formatted lines to a file and rotates to `<path>.1` when the
 * incoming batch would exceed the configured size. Rotation is best-effort.
 * Repeated write errors (e.g. EACCES on misconfigured volumes) are throttled
 * so they do not flood stderr on every log line.
 */
export class RotatingFileSink {
	private bytes: number;
	private lastErrorReportAt = 0;
	private suppressedErrors = 0;

	constructor(
		private readonly filePath: string,
		private readonly maxBytes: number,
	) {
		this.bytes = this.safeSize();
	}

	write(lines: string[], sync: boolean): void {
		if (lines.length === 0) return;

		const data = `${lines.join("\n")}\n`;
		const incomingBytes = Buffer.byteLength(data);
		this.rotateIfNeeded(incomingBytes);
		this.bytes += incomingBytes;

		if (sync) {
			try {
				fs.appendFileSync(this.filePath, data, "utf-8");
			} catch (error) {
				this.reportWriteError(error);
			}
			return;
		}

		fs.appendFile(this.filePath, data, (error) => {
			if (error) {
				this.reportWriteError(error);
			}
		});
	}

	private reportWriteError(error: unknown): void {
		const now = Date.now();
		if (now - this.lastErrorReportAt < ERROR_REPORT_COOLDOWN_MS) {
			this.suppressedErrors++;
			return;
		}
		const suppressedNote =
			this.suppressedErrors > 0
				? ` (${this.suppressedErrors} similar error(s) suppressed)`
				: "";
		this.lastErrorReportAt = now;
		this.suppressedErrors = 0;
		const reason = error instanceof Error ? error.message : String(error);
		console.error(
			`[Logger] Failed to write log to ${this.filePath}: ${reason}${suppressedNote}`,
		);
	}

	private rotateIfNeeded(incomingBytes: number): void {
		if (this.maxBytes <= 0) return;
		if (this.bytes + incomingBytes <= this.maxBytes) return;

		try {
			const rotated = `${this.filePath}.1`;
			fs.rmSync(rotated, { force: true });
			fs.renameSync(this.filePath, rotated);
		} catch {
			// Best-effort: if rotation fails we keep appending to the same file.
		}
		this.bytes = 0;
	}

	private safeSize(): number {
		try {
			return fs.statSync(this.filePath).size;
		} catch {
			return 0;
		}
	}
}
