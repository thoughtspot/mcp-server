export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** Media types are case-insensitive. */
export function isHtml(response: Response): boolean {
	return Boolean(
		response.headers.get("Content-Type")?.toLowerCase().includes("text/html"),
	);
}
