import {
	ThoughtSpotRestApi,
	createBearerAuthenticationConfig,
} from "@thoughtspot/rest-api-sdk";
import type {
	RequestContext,
	ResponseContext,
} from "@thoughtspot/rest-api-sdk";
import { of } from "rxjs";
import { ORG_HEADER, fetchApi } from "../rest-utils";
import {
	type ClientContext,
	type SessionInfo,
	ThoughtSpotApiError,
} from "../types";
import { searchAnalysts } from "./analysts/analysts-client";
import {
	exportUnsavedAnswerTML,
	getAnswerSession,
} from "./answer/answer-client";
import { getData } from "./get-data/get-data-client";
import { fetchOrgBearerToken, listOrgs } from "./orgs/orgs-client";
import { searchObjects } from "./search-objects/search-objects-client";
import {
	createSpotter3Conversation,
	loadSpotter3Answer,
	sendSpotter3MessageStreaming,
} from "./spotter-3/spotter-3-client";
import * as spotterModel from "./spotter-model/spotter-model-client";
import {
	createBachPinboardSession,
	saveBachPinboard,
} from "./spotter-viz/spotter-viz-client";
import {
	createSpotterXAnalystSession,
	createSpotterXConversation,
	fetchSpotterXAnswerArtifacts,
	fetchSpotterXAnswerRecipe,
	remintSpotterXAnswer,
	sendSpotterXMessageStreaming,
} from "./spotter-x/spotter-x-client";

// Re-exported for existing importers; definitions live with the handlers.
export type {
	SearchErrorCode,
	SearchObjectHeader,
	SearchObjectResult,
	SearchObjectsError,
	SearchObjectsNoResults,
	SearchObjectsParams,
	SearchObjectsResponse,
	SearchObjectsResult,
} from "./search-objects/search-objects-types";
export type {
	Analyst,
	AnalystListType,
	SearchAnalystsParams,
	SearchAnalystsResult,
} from "./analysts/analysts-types";
export type {
	GetDataParams,
	GetDataResult,
	GetDataViz,
} from "./get-data/get-data-types";
export type { ClientContext } from "../types";

// Second parameter (after ctx) of a custom handler
type Params<F> = F extends (ctx: ClientContext, params: infer P) => unknown
	? P
	: never;

function buildConfig({ instanceUrl, token, orgId }: ClientContext) {
	const config = createBearerAuthenticationConfig(instanceUrl, () =>
		Promise.resolve(token),
	);

	config.middleware.push({
		pre: (context: RequestContext) => {
			const headers = context.getHeaders();
			if (!headers || !headers["Accept-Language"]) {
				context.setHeaderParam("Accept-Language", "en-US");
			}
			// Scope every SDK call to the active org, if one is set.
			if (orgId) {
				context.setHeaderParam(ORG_HEADER, orgId);
			}
			return of(context) as any;
		},
		post: (context: ResponseContext) => {
			return of(context) as any;
		},
	});
	return config;
}

/*
 * The public REST API SDK, plus custom handlers for private APIs the SDK doesn't cover. Handler
 * implementations live in plain `fn(ctx, params)` functions; methods here just bind the context.
 */
export class ThoughtSpotClient extends ThoughtSpotRestApi {
	constructor(readonly ctx: ClientContext) {
		super(buildConfig(ctx));
	}

	get instanceUrl(): string {
		return this.ctx.instanceUrl;
	}

	get tenantId(): string {
		return this.ctx.tenantId;
	}

	get orgId(): string {
		return this.ctx.orgId;
	}

	get userId(): string {
		return this.ctx.userId;
	}

	exportUnsavedAnswerTML(params: Params<typeof exportUnsavedAnswerTML>) {
		return exportUnsavedAnswerTML(this.ctx, params);
	}

	getSessionInfo() {
		return getSessionInfo(this.ctx);
	}

	getAnswerSession(params: Params<typeof getAnswerSession>) {
		return getAnswerSession(this.ctx, params);
	}

	createSpotter3Conversation(
		params: Params<typeof createSpotter3Conversation>,
	) {
		return createSpotter3Conversation(this.ctx, params);
	}

	sendSpotter3MessageStreaming(
		params: Params<typeof sendSpotter3MessageStreaming>,
	) {
		return sendSpotter3MessageStreaming(this.ctx, params);
	}

	loadSpotter3Answer(params: Params<typeof loadSpotter3Answer>) {
		return loadSpotter3Answer(this.ctx, params);
	}

	createSpotterXConversation(
		params: Params<typeof createSpotterXConversation>,
	) {
		return createSpotterXConversation(this.ctx, params);
	}

	createSpotterXAnalystSession(
		params: Params<typeof createSpotterXAnalystSession>,
	) {
		return createSpotterXAnalystSession(this.ctx, params);
	}

	sendSpotterXMessageStreaming(
		params: Params<typeof sendSpotterXMessageStreaming>,
	) {
		return sendSpotterXMessageStreaming(this.ctx, params);
	}

	fetchSpotterXAnswerArtifacts(
		params: Params<typeof fetchSpotterXAnswerArtifacts>,
	) {
		return fetchSpotterXAnswerArtifacts(this.ctx, params);
	}

	fetchSpotterXAnswerRecipe(params: Params<typeof fetchSpotterXAnswerRecipe>) {
		return fetchSpotterXAnswerRecipe(this.ctx, params);
	}

	remintSpotterXAnswer(params: Params<typeof remintSpotterXAnswer>) {
		return remintSpotterXAnswer(this.ctx, params);
	}

	searchObjects(params: Params<typeof searchObjects>) {
		return searchObjects(this.ctx, params);
	}

	searchAnalysts(params: Params<typeof searchAnalysts>) {
		return searchAnalysts(this.ctx, params);
	}

	getData(params: Params<typeof getData>) {
		return getData(this.ctx, params);
	}

	createBachPinboardSession(params: Params<typeof createBachPinboardSession>) {
		return createBachPinboardSession(this.ctx, params);
	}

	saveBachPinboard(params: Params<typeof saveBachPinboard>) {
		return saveBachPinboard(this.ctx, params);
	}

	fetchOrgBearerToken(params: Params<typeof fetchOrgBearerToken>) {
		return fetchOrgBearerToken(this.ctx, params);
	}

	listOrgs() {
		return listOrgs(this.ctx);
	}

	mintModelSessionCookie() {
		return spotterModel.mintModelSessionCookie(this.ctx);
	}

	createModelSession(params: Params<typeof spotterModel.createModelSession>) {
		return spotterModel.createModelSession(this.ctx, params);
	}

	sendModelMessageStreaming(
		params: Params<typeof spotterModel.sendModelMessageStreaming>,
	) {
		return spotterModel.sendModelMessageStreaming(this.ctx, params);
	}

	saveModel(params: Params<typeof spotterModel.saveModel>) {
		return spotterModel.saveModel(this.ctx, params);
	}

	fetchWorksheetModel(params: Params<typeof spotterModel.fetchWorksheetModel>) {
		return spotterModel.fetchWorksheetModel(this.ctx, params);
	}
}

/*
 * Using custom handler because we don't have a public API for this
 */
export async function getSessionInfo(
	ctx: ClientContext,
	opts: { signal?: AbortSignal } = {},
): Promise<SessionInfo> {
	const endpoint = "/prism/preauth/info";
	const response = await fetchApi(ctx, endpoint, { signal: opts.signal });

	if (!response.ok) {
		const errorText = await response.text();
		throw new ThoughtSpotApiError(response.status, "getSessionInfo", errorText);
	}
	const data: any = await response.json();
	const info = data?.info;
	if (!info) {
		throw new Error("Could not extract session info from response.");
	}
	return info;
}
