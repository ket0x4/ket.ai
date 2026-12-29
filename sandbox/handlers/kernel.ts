import { resetPythonKernel } from "../lib/pythonKernel";

export async function handleKernelReset(req: Request): Promise<Response> {
	try {
		const body = (await req.json()) as { sessionId?: string };
		const sessionId = body.sessionId?.trim();
		if (!sessionId) {
			return Response.json(
				{ success: false, error: "Missing 'sessionId'" },
				{ status: 400 },
			);
		}
		const reset = resetPythonKernel(sessionId);
		return Response.json({
			success: true,
			sessionId,
			reset,
		});
	} catch (error) {
		return Response.json(
			{
				success: false,
				error: error instanceof Error ? error.message : String(error),
			},
			{ status: 400 },
		);
	}
}
