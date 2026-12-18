// Lets deploy/index.ts start on plain Node in tests (pass with --import). It pulls in
// @thoughtspot/mcp-auth, which imports the Workers-only `cloudflare:workers` module; that
// module is unused on this path, so these loader hooks replace it with an empty stub.
import { register } from "node:module";

const hooks = `
export async function resolve(specifier, context, nextResolve) {
	if (specifier.startsWith("cloudflare:")) {
		return { url: "cloudflare-stub:" + specifier, shortCircuit: true };
	}
	return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
	if (url.startsWith("cloudflare-stub:")) {
		return {
			format: "module",
			shortCircuit: true,
			source: "export class WorkerEntrypoint {}\\nexport default {};\\n",
		};
	}
	return nextLoad(url, context);
}
`;

register(`data:text/javascript,${encodeURIComponent(hooks)}`);
