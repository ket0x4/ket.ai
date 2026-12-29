import type { AuthContext } from "../../../web/src/types";
import { handleBatchMemoryRoutes } from "./memories/batch";
import {
	handleIndividualMemoryRoutes,
	handleMemoriesGet,
	handleMemoriesPost,
} from "./memories/crud";

export function handleMemoryRoutes(
	pathname: string,
	req: Request,
	url: URL,
	auth: AuthContext,
): Promise<Response> | Response | null {
	if (pathname === "/api/memories") {
		if (req.method === "GET") return handleMemoriesGet(url, auth);
		if (req.method === "POST") return handleMemoriesPost(req, auth);
	}

	const batchRes = handleBatchMemoryRoutes(pathname, req, auth);
	if (batchRes) return batchRes;

	return handleIndividualMemoryRoutes(pathname, req, auth);
}
