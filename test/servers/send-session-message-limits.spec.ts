import { connect } from "mcp-testing-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCPServer } from "../../src/servers/mcp-server";
import { ThoughtSpotService } from "../../src/services/thoughtspot-service";
import { SpotterResponseFormat } from "../../src/services/types";

vi.mock("../../src/metrics/mixpanel/mixpanel", () => ({
	MixpanelTracker: class {
		track() {}
	},
}));

const baseProps = {
	instanceUrl: "https://test.thoughtspot.cloud",
	accessToken: "test-access-token",
	clientName: {
		clientId: "test-client-id",
		clientName: "test-client",
		registrationDate: 0,
	},
};

function sessionInfo(privileges: string[]) {
	return {
		clusterId: "c",
		clusterName: "c",
		releaseVersion: "10.13.0.cl-110",
		userGUID: "u",
		configInfo: {
			mixpanelConfig: { devSdkKey: "d", prodSdkKey: "p", production: false },
			selfClusterName: "c",
			selfClusterId: "c",
			enableSpotterDataSourceDiscovery: true,
		},
		userName: "user",
		currentOrgId: "org",
		privileges,
	};
}

async function newServer({
	privileges = ["DATADOWNLOADING"],
	apiVersion = "beta",
}: { privileges?: string[]; apiVersion?: string } = {}) {
	vi.spyOn(ThoughtSpotService.prototype, "getSessionInfo").mockResolvedValue(
		sessionInfo(privileges) as any,
	);
	const server = new MCPServer({
		props: { ...baseProps, apiVersion } as any,
		env: {} as any,
	});
	await server.init();
	return server;
}

describe("session message limits", () => {
	beforeEach(() => {
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe("send_session_message", () => {
		function stubStorage(server: MCPServer) {
			const storage = {
				initializeConversation: vi.fn().mockResolvedValue(undefined),
				appendMessages: vi.fn().mockResolvedValue(undefined),
			};
			vi.spyOn(server as any, "getStorageService").mockReturnValue(storage);
			return storage;
		}

		it("rejects a message over the length limit", async () => {
			const server = await newServer();
			const storage = stubStorage(server);
			const send = vi.spyOn(
				ThoughtSpotService.prototype,
				"sendSpotter3MessageStreaming",
			);
			const { callTool } = connect(server);

			const result = await callTool("send_session_message", {
				analytical_session_id: "conv-1",
				message: "x".repeat(5001),
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("too long");
			expect(storage.initializeConversation).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
		});

		it("counts characters, not UTF-16 units, toward the length limit", async () => {
			const server = await newServer();
			stubStorage(server);
			const send = vi
				.spyOn(ThoughtSpotService.prototype, "sendSpotter3MessageStreaming")
				.mockResolvedValue(undefined);
			const { callTool } = connect(server);

			const result = await callTool("send_session_message", {
				analytical_session_id: "conv-1",
				message: "😀".repeat(5000),
			});

			expect(result.isError).toBeFalsy();
			expect(send).toHaveBeenCalled();
		});

		it("counts additional_context toward the length limit", async () => {
			const server = await newServer();
			const storage = stubStorage(server);
			const send = vi.spyOn(
				ThoughtSpotService.prototype,
				"sendSpotter3MessageStreaming",
			);
			const { callTool } = connect(server);

			const result = await callTool("send_session_message", {
				analytical_session_id: "conv-1",
				message: "x".repeat(100),
				additional_context: "y".repeat(5000),
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain(
				"`message` and `additional_context` together",
			);
			expect(storage.initializeConversation).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
		});

		it("rejects a message over the length limit on the SpotterX path", async () => {
			const server = await newServer();
			(server as any).sessionInfo.configInfo.isSpotterXEnabled = true;
			const storage = stubStorage(server);
			const send = vi.spyOn(
				ThoughtSpotService.prototype,
				"sendSpotterXMessageStreaming",
			);
			const { callTool } = connect(server);

			const result = await callTool("send_session_message", {
				analytical_session_id: "conv-1",
				message: "x".repeat(5001),
			});

			expect(result.isError).toBe(true);
			expect((result.content as any)[0].text).toContain("too long");
			expect(storage.initializeConversation).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
		});

		it.each(["beta", "latest"])(
			"sends a message at the limit unchanged on %s",
			async (apiVersion) => {
				const server = await newServer({ apiVersion });
				stubStorage(server);
				const send = vi
					.spyOn(ThoughtSpotService.prototype, "sendSpotter3MessageStreaming")
					.mockResolvedValue(undefined);
				const { callTool } = connect(server);

				await callTool("send_session_message", {
					analytical_session_id: "conv-1",
					message: "x".repeat(5000),
				});

				expect(send).toHaveBeenCalledWith(
					"conv-1",
					"x".repeat(5000),
					SpotterResponseFormat.SIMPLIFIED,
					expect.any(Function),
					undefined,
					false,
				);
			},
		);
	});
});
