<p align="center">
    <img src="https://cdn.jsdelivr.net/gh/thoughtspot/visual-embed-sdk@main/static/doc-images/images/ThoughtSpot_appicon.png" width=120 align="center" alt="ThoughtSpot" />
</p>

<br/>

# ThoughtSpot MCP Server <br/> ![MCP Server](https://badge.mcpx.dev?type=server 'MCP Server') ![Static Badge](https://img.shields.io/badge/cloudflare%20worker-deployed-green?link=https%3A%2F%2Fdash.cloudflare.com%2F485d90aa3d1ea138ad7ede769fe2c35e%2Fworkers%2Fservices%2Fview%2Fthoughtspot-mcp-server%2Fproduction%2Fmetrics) ![GitHub branch check runs](https://img.shields.io/github/check-runs/thoughtspot/mcp-server/main) [![Coverage Status](https://coveralls.io/repos/github/thoughtspot/mcp-server/badge.svg?branch=main)](https://coveralls.io/github/thoughtspot/mcp-server?branch=main) <a href="https://developer.thoughtspot.com/join-discord" target="_blank"> <img alt="Discord: ThoughtSpot" src="https://img.shields.io/discord/1143209406037758065?style=flat-square&label=Chat%20on%20Discord" /> </a>


ThoughtSpot Spotter MCP Server provides a set of tools for querying and retrieving relevant data from your ThoughtSpot instance. Spotter connects to your ThoughtSpot instance, handles authentication securely, and returns live answers from your own data.

* [ThoughtSpot Spotter MCP Server documentation](https://developers.thoughtspot.com/docs/mcp-integration)
* [Create a free ThoughtSpot account](https://www.thoughtspot.com/trial?utm_source=mcp&utm_medium=consent&tsref=MCP)
* [What is ThoughtSpot?](https://thoughtspot.com/)
* [Get support on Discord](https://developers.thoughtspot.com/join-discord)
* [Privacy statement](https://www.thoughtspot.com/privacy-statement)

## Table of Contents

- [Manual client registration](#manual-client-registration)
  - [Associating with a ThoughtSpot instance](#associate-with-a-thoughtspot-instance)
  - [Blocked redirect hosts](#blocked-redirect-hosts)
- [Contributing](#contributing)
  - [Local Development](#local-development)


## Manual client registration

For MCP hosts which do not(yet) support Dynamic client registration, or they require statically adding Oauth Client Id etc. Go to [this](https://agent.thoughtspot.app/clients) page, to register a new client and copy the details over. The most relevant values are `Oauth Client Id` and `Oauth Client Secret` which should be added when adding ThoughtSpot as an MCP connector in the MCP client (ChatGPT/Claude etc). The generated client details are only available when they are generated and are NOT available later for reference.

### Associate with a ThoughtSpot instance

Manual client registration also allows to associate with a specific ThoughtSpot instance, so that your users do not have to enter the Thoughtspot instance URL when doing the authorization flow. While registering the Oauth client add `ThoughtSpot URL` to the appropriate value.

The instance is pre-filled only when it is on `*.thoughtspot.cloud`, `*.thoughtspotstaging.cloud` or `*.thoughtspotdev.cloud`, on the default port. For any other instance the field starts empty and users type their instance URL; sign-in still works. To pre-fill a custom domain, contact ThoughtSpot support to have it added. When you deploy the Worker yourself, list custom instances in the `OAUTH_PREFILL_INSTANCE_HOSTS` environment variable, a JSON array of hostnames or https URLs such as `["analytics.example.com", "https://ts.example.org:8443"]`. Matching is on the exact origin, port included. An entry that isn't a hostname or https URL is logged and skipped; the others still work.

### Blocked redirect hosts

Any client can register with any redirect URI that uses `https`, an app scheme, or `http` on `localhost`, `127.0.0.1` or `[::1]`. Redirect URIs that contain a fragment (`#`) or credentials (`user@host`) are refused.

To make sure authorization codes are never sent to certain destinations, list them in the `OAUTH_DENIED_REDIRECT_HOSTS` environment variable, a JSON array of hosts and app schemes:

```json
["evil.example.com", "badapp://", "com.example.badapp://"]
```

- A host blocks that host and all its subdomains, on every scheme and port. `evil.example.com` also blocks `login.evil.example.com` and `myapp://evil.example.com`.
- An app scheme, written with `://`, blocks every redirect URI using that scheme. `http://` and `https://` can't be listed.
- Nothing else is accepted: no ports, paths, full URLs or wildcards.
- A registration, or a redirect URI update, that includes a blocked URI is refused as a whole, and the error names the URI. Clients registered before a host was blocked can no longer authorize to it, and logins already in progress are stopped before the code is sent.
- If the value is malformed, registration and authorization fail with a 500 instead of letting blocked hosts through.

### Allowed redirect domains

ThoughtSpot admins list the domains their own apps redirect to under **Admin > ThoughtSpot AI > Spotter MCP Server allowed domains** (all orgs only). The server checks a login's redirect URI when the user submits their instance on the consent page, before they are sent to sign in. It asks the instance at `POST /callosum/v1/system/config/mcp/redirect/validate`, which needs no session and answers only whether the redirect is allowed.

- `OAUTH_REDIRECT_ALLOWLIST_MODE`: `off` (default), `warn` or `enforce`.
  - `warn` lets every redirect through and logs the ones `enforce` would block.
  - `enforce` refuses a redirect that is neither on the default list nor allowed by the instance, so the user never reaches sign-in. They see one generic error, whatever the reason: "This application can't sign in to the Spotter MCP Server. Contact your ThoughtSpot administrator."
- `OAUTH_DEFAULT_ALLOWED_REDIRECTS`: redirect destinations every instance accepts, as a JSON array of hosts and app schemes:

  ```json
  ["claude.ai", "claude.com", "chatgpt.com", "vscode.dev", "global.consent.azure-apim.net", "localhost", "127.0.0.1", "[::1]"]
  ```

  A host must match exactly (subdomains are not included), on any port. Copilot Studio redirects to `global.consent.azure-apim.net`, with a path of its own for each connector. An app scheme such as `cursor://` allows every redirect URI using it. No ports, paths, full URLs or wildcards.
- Any other redirect is allowed only if the instance says so. Instances without the setting (an older release answers 404 or 401), or that can't be reached, count as not allowing it.
- The deny list above still applies to every redirect, allowed or not.
- Only new logins are checked. Connections made before enforcement keep working.
- If either value is malformed, logins fail with a 500 instead of skipping the check.
- Traces record the redirect:
  - Every `/store-token` request, in every mode, and every consent-form submit (`POST /authorize`) in `warn` and `enforce`:
    - `oauth.redirect_host`: the host, or the scheme and host of an app redirect.
    - `oauth.redirect_uri`: the redirect URI without its query (the query carries the authorization code).
  - Every consent-form submit:
    - `oauth.redirect_allowlist.mode`: `off`, `warn` or `enforce`.
  - Consent-form submits in `warn` and `enforce` only:
    - `oauth.instance_host`: the instance the user chose.
    - `oauth.redirect_allowlist.decision`: `default`, `instance_allowed`, `not_allowed` or `unreadable_state`.
    - `oauth.redirect_allowlist.blocked`: whether the login was refused.
    - `oauth.redirect_allowlist.instance_answer`, when the instance was asked: `allowed` or `denied` by its admin, `unsupported` (a release without the setting), `error` or `timeout`.

### Restrict instances per domain

When the Worker serves several custom domains, you can limit which ThoughtSpot instances each domain accepts with the `INSTANCE_ALLOWLIST_BY_HOST` environment variable. Its value is a JSON object that maps a hostname to its allowed instance URLs:

```json
{"mcp.example.com": ["https://instance-a.thoughtspot.cloud", "https://instance-b.thoughtspot.cloud"]}
```

On a listed hostname:
- The authorization page shows a dropdown of the allowed instances instead of a free-text field.
- `POST /authorize` rejects any other instance with a 400.
- MCP requests (`/mcp`, `/sse`, `/token/*`, `/bearer/*`) for any other instance get a 403.

Hostnames that aren't listed behave as before. If the value is not valid JSON, the server rejects requests with a 500 instead of lifting the restriction.


## Contributing

### Local Development

1. **Install dependencies**:
   ```sh
   npm install
   ```
2. **Set up environment variables**:
   - Copy `.dev.vars` and fill in your ThoughtSpot instance URL and access token.
   - To test OAuth over plain HTTP on a host other than `localhost` (for example a hosts-file alias like `http://myserver.com:8787`), also add `OAUTH_ALLOW_INSECURE_DEV_COOKIE=true`. Browsers otherwise drop the OAuth binding cookie on such hosts and the flow fails with a 403. Never set this in a deployed environment.
3. **Start the development server**:
   ```sh
   npm run dev
   ```

### Adding New Tools

When adding new MCP tools to the server:

1. **Define schemas and tools** in `src/servers/tool-definitions.ts`
2. **Implement handlers** in `src/servers/mcp-server.ts`
3. **Update version registry** in `src/servers/version-registry.ts`:
   - Add new tools to appropriate version(s) in `VERSION_REGISTRY`
   - For new stable features, update `DEFAULT_VERSION`
   - For beta features, add to the `beta` version entry
4. **Add tests** for new tools and version configurations
5. **Update documentation** in README.md

**Important:** The version registry controls which tools are available in each API version. Make sure to add new tools to the correct version configuration to ensure they're accessible to users.


MCP Server, © ThoughtSpot, Inc. 2026
