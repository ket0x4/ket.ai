import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Resolves `relativePath` inside `workspaceDir`, rejecting absolute paths,
 * `..` traversal, symlinks escaping the workspace, and symlink leaf targets.
 */
export function resolveSafePath(
	workspaceDir: string,
	relativePath: string,
	symlinkLeafError = "Access denied: Symbolic links are not writable.",
): string {
	const clean = relativePath.trim();
	if (
		!clean ||
		clean.includes("\0") ||
		isAbsolute(clean) ||
		clean.split(/[\\/]/).some((segment) => segment === "..")
	) {
		throw new Error(
			"Access denied: Absolute paths and path traversal are forbidden.",
		);
	}
	const normalizedWorkspace = resolve(workspaceDir);
	const targetPath = resolve(normalizedWorkspace, clean);
	const rel = relative(normalizedWorkspace, targetPath);

	if (rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(
			"Access denied: Path traversal outside workspace is forbidden.",
		);
	}

	// Existing symlinks must resolve inside the workspace. For new files,
	// validate the nearest existing parent instead.
	let existingPath = existsSync(targetPath) ? targetPath : dirname(targetPath);
	while (!existsSync(existingPath) && existingPath !== normalizedWorkspace) {
		existingPath = dirname(existingPath);
	}
	const realWorkspace = realpathSync(normalizedWorkspace);
	const realExistingPath = realpathSync(existingPath);
	const realRelative = relative(realWorkspace, realExistingPath);
	if (realRelative.startsWith("..") || isAbsolute(realRelative)) {
		throw new Error("Access denied: Symlink escapes workspace.");
	}

	if (existsSync(targetPath) && lstatSync(targetPath).isSymbolicLink()) {
		throw new Error(symlinkLeafError);
	}

	return targetPath;
}

/**
 * Symlink-safe recursive directory size calculation (uses `lstatSync` so
 * symlink loops can never hang or inflate quota).
 */
export function getDirectorySizeBytes(
	dirPath: string,
	skippedDirs?: ReadonlySet<string>,
): number {
	let total = 0;
	try {
		if (!existsSync(dirPath)) return 0;
		for (const entry of readdirSync(dirPath)) {
			const fullPath = join(dirPath, entry);
			try {
				const stats = lstatSync(fullPath);
				if (stats.isSymbolicLink()) continue;
				if (stats.isFile()) {
					total += stats.size;
				} else if (stats.isDirectory() && !skippedDirs?.has(entry)) {
					total += getDirectorySizeBytes(fullPath, skippedDirs);
				}
			} catch {}
		}
	} catch {}
	return total;
}
