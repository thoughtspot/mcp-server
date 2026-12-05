import { FileDownloadGrantStoreSQLite } from "../../src/servers/file-download-grant-store";

/**
 * A stand-in for the FILE_DOWNLOAD_OBJECT namespace: one real grant store per name,
 * each over an in-memory storage, so tests exercise the store itself.
 */
export function fakeFileDownloadNamespace() {
	const instances = new Map<string, FileDownloadGrantStoreSQLite>();
	const alarms = new Map<string, number>();
	const instanceFor = (name: string) => {
		let instance = instances.get(name);
		if (!instance) {
			const data = new Map<string, unknown>();
			const storage = {
				get: async (key: string) => data.get(key),
				put: async (key: string, value: unknown) => {
					data.set(key, structuredClone(value));
				},
				deleteAll: async () => {
					data.clear();
				},
				setAlarm: async (time: number) => {
					alarms.set(name, time);
				},
			};
			instance = new FileDownloadGrantStoreSQLite({ storage } as any);
			instances.set(name, instance);
		}
		return instance;
	};
	const namespace = {
		idFromName: (name: string) => name,
		get: (name: string) => ({
			fetch: (url: string, init?: RequestInit) =>
				instanceFor(name).fetch(new Request(url, init)),
		}),
	};
	// Run every alarm that is due, as the runtime would.
	const runAlarms = async (now = Date.now()) => {
		for (const [name, time] of [...alarms]) {
			if (time <= now) {
				alarms.delete(name);
				await instanceFor(name).alarm();
			}
		}
	};
	return {
		namespace: namespace as unknown as DurableObjectNamespace,
		instances,
		alarms,
		runAlarms,
	};
}
