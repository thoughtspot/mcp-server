# Self hosted ThoughtSpot MCP Server

This guide explains how to deploy and use the ThoughtSpot MCP Server using the published Docker image [ghcr.io/thoughtspot/thoughtspot-mcp-server:latest](https://github.com/thoughtspot/mcp-server/pkgs/container/thoughtspot-mcp-server).

## Quick Start

### 1. Pull the Docker Image

```bash
docker pull ghcr.io/thoughtspot/thoughtspot-mcp-server:latest
```

### 2. Run the Container

```bash
docker run -d \
  --name thoughtspot-mcp-server \
  -p 3000:3000 \
  -e THOUGHTSPOT_INSTANCE_URL="https://your-instance.thoughtspot.cloud" \
  ghcr.io/thoughtspot/thoughtspot-mcp-server:latest
```

### 3. Connect a Client

Point your MCP client at the `/mcp` path, using the Streamable HTTP transport. With the Quick Start above, that's `http://localhost:3000/mcp`; otherwise, use your host and the port you mapped or set with `PORT`.

Every request must carry a ThoughtSpot access token for your instance:

```
Authorization: Bearer <access token>
```

In the MCP Inspector, for example, set the token as the bearer token. To get a token, see [ThoughtSpot's REST API authentication docs](https://developers.thoughtspot.com/docs/api-authv2).

## Authentication and Sessions

- The server checks the token with your ThoughtSpot instance before it starts a session.
- A session is tied to the token it started with. Requests that carry a different token, or none, get `404 Session not found`. To switch tokens, for example after refreshing one, start a new session.
- A session with no requests for `MCP_SESSION_IDLE_TTL_MS` (1 hour by default) is closed. Later requests to it get `404`, and the client needs to start a new session.

| Status | Meaning |
|--------|---------|
| `401` | The token is missing, or ThoughtSpot rejected it. |
| `404` | The session doesn't exist: it was closed or timed out, or the request has the wrong token. Start a new session. |
| `429` | This user is at the session limit and all their sessions are still starting. Try again shortly. |
| `503` | The server is at capacity, ThoughtSpot can't be reached, or too many tokens are being checked at once. Try again later. |

## Configuration

### Environment Variables

| Variable | Description | Required | Example |
|----------|-------------|----------|---------|
| `THOUGHTSPOT_INSTANCE_URL` | Your ThoughtSpot instance URL | Yes | `https://mycompany.thoughtspot.cloud` |
| `PORT` | Port to run the server on | No | `3000` (default) |
| `MCP_MAX_SESSIONS` | Most sessions open at once; beyond that, new sessions get `503` | No | `1000` (default) |
| `MCP_MAX_SESSIONS_PER_USER` | Most sessions per ThoughtSpot user; at the limit, a new session closes that user's least recently used one | No | `20` (default) |
| `MCP_SESSION_IDLE_TTL_MS` | Close a session after this long without requests, in milliseconds | No | `3600000` (default, 1 hour) |
| `MCP_SESSION_SWEEP_INTERVAL_MS` | How often to look for idle sessions, in milliseconds | No | `60000` (default, 1 minute) |
| `MCP_EVENT_STORE_MAX_BYTES` | Messages kept per session so a client can resume a dropped stream, in bytes | No | `262144` (default, 256 KB) |
| `MCP_EVENT_REPLAY_WINDOW_MS` | How long those messages are kept, in milliseconds | No | `300000` (default, 5 minutes) |
| `MCP_MAX_PENDING_TOKEN_CHECKS` | Most token checks waiting on ThoughtSpot at once; beyond that, new sessions get `503` | No | `100` (default) |

The `MCP_*` limits take positive numbers. A missing or invalid value uses the default.

### Example with Custom Port

```bash
docker run -d \
  --name thoughtspot-mcp-server \
  -p 8080:8080 \
  -e THOUGHTSPOT_INSTANCE_URL="https://your-instance.thoughtspot.cloud" \
  -e PORT=8080 \
  ghcr.io/thoughtspot/thoughtspot-mcp-server:latest
```

### Running in Production

The server speaks plain HTTP and doesn't limit request rates. In production, put it behind a reverse proxy or API gateway that serves HTTPS (every request carries an access token) and rate-limits requests to `/mcp`.

## Monitoring and Logs

### View Container Logs

```bash
docker logs thoughtspot-mcp-server
```

### Follow Logs in Real-time

```bash
docker logs -f thoughtspot-mcp-server
```

### Health Check

The container includes a built-in health check. You can verify it's healthy:

```bash
docker ps
```

Look for `(healthy)` status in the container list.


## Usage without docker

```bash
git clone https://github.com/thoughtspot/mcp-server
npm i
```
Then run the application.

```bash
THOUGHTSPOT_INSTANCE_URL="<your thoughtspot instance>" npm run run:deploy
```

## Getting Help

- Join our [Discord](https://developers.thoughtspot.com/join-discord) for support
- Create an issue on the [GitHub repository](https://github.com/thoughtspot/mcp-server)
- Submit a [ThoughtSpot support case](https://community.thoughtspot.com/s/article/How-to-submit-a-ThoughtSpot-Support-Case)

## License

This MCP Server is licensed under the ThoughtSpot End User License Agreement.