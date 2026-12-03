// Checks the HTTPS server's sign-in behaviour without contacting Cognito or
// Yahoo: a fake verifier accepts one known token and rejects everything else.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { createApp } from "../src/app.js";
import type { AuthConfig } from "../src/auth.js";
import type { ServerConfig } from "../src/config.js";
import { MemoryPendingStore } from "../src/pending.js";

const GOOD = "good-token";
let server: Server;
let base: string;
// A stand-in for Cognito's token endpoint that records what it was sent.
let fakeCognito: Server;
let cognitoBase: string;
let lastTokenBody = "";

const config: ServerConfig = {
  accounts: [
    { name: "personal", email: "me@yahoo.com", appPassword: "x" },
    { name: "work", email: "me.work@yahoo.com", appPassword: "y" },
  ],
  imapHost: "invalid.example", imapPort: 993,
  smtpHost: "invalid.example", smtpPort: 465, maxSendsPerDay: 20, saveSentCopy: true, confirmTtlMinutes: 10,
};

before(async () => {
  const { createServer } = await import("node:http");
  fakeCognito = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      lastTokenBody = data;
      const ok = new URLSearchParams(data).get("code") === "good-code";
      res.writeHead(ok ? 200 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify(ok ? { access_token: "a", token_type: "Bearer", expires_in: 3600 } : { error: "invalid_grant" }));
    });
  });
  fakeCognito.listen(0, "127.0.0.1");
  await new Promise((r) => fakeCognito.once("listening", r));
  cognitoBase = `http://127.0.0.1:${(fakeCognito.address() as AddressInfo).port}`;

  const auth: AuthConfig = {
    publicUrl: new URL("http://localhost:3000"),
    region: "us-east-2",
    userPoolId: "us-east-2_Test",
    clientId: "client123",
    cognitoDomain: new URL(cognitoBase),
  };
  const app = createApp({
    config, auth, store: new MemoryPendingStore(),
    verifier: {
      async verifyAccessToken(token) {
        if (token !== GOOD) throw new InvalidTokenError("bad");
        return { token, clientId: "client123", scopes: ["openid"], expiresAt: Math.floor(Date.now() / 1000) + 3600 };
      },
    },
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  fakeCognito.close();
});

const rpc = (body: unknown, token?: string) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };

test("without a token, /mcp answers 401 and points to the sign-in metadata", async () => {
  const res = await rpc(init);
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/localhost:3000\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test("a wrong token is rejected", async () => {
  assert.equal((await rpc(init, "forged")).status, 401);
});

test("protected resource metadata names this server and its login server", async () => {
  const meta = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(meta.resource, "http://localhost:3000/mcp");
  assert.deepEqual(meta.authorization_servers, ["http://localhost:3000"]);
});

test("authorization server metadata points at the sign-in relay and advertises PKCE", async () => {
  const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(meta.issuer, "http://localhost:3000");
  assert.equal(meta.authorization_endpoint, "http://localhost:3000/oauth/authorize");
  assert.equal(meta.token_endpoint, "http://localhost:3000/oauth/token");
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
});

test("with a valid token, the MCP server answers and lists all eleven tools", async () => {
  const res = await rpc(init, GOOD);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /"serverInfo"/);
  const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, GOOD);
  const text = await list.text();
  for (const name of ["list_accounts", "list_folders", "search_mail", "read_message", "create_draft", "send_email", "delete_message", "confirm_action", "move_message", "archive_message", "mark_message"]) {
    assert.match(text, new RegExp(`"${name}"`));
  }
  // Tools offer exactly the configured account names.
  assert.match(text, /"enum":\s*\[\s*"personal",\s*"work"\s*\]/);
});

test("list_accounts names each account and the default, never a password", async () => {
  await rpc(init, GOOD);
  const res = await rpc(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_accounts", arguments: {} } },
    GOOD,
  );
  const text = await res.text();
  assert.match(text, /personal/);
  assert.match(text, /me\.work@yahoo\.com/);
  assert.doesNotMatch(text, /appPassword/);
});

test("an unknown account is refused before any mail server is contacted", async () => {
  await rpc(init, GOOD);
  const res = await rpc(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_folders", arguments: { account: "other" } } },
    GOOD,
  );
  const text = await res.text();
  assert.match(text, /"isError":\s*true/);
});

test("requests for another host name are refused", async () => {
  // fetch() won't let us change the Host header, so use the lower-level http module.
  const { request } = await import("node:http");
  const status = await new Promise<number>((resolve, reject) => {
    const u = new URL(`${base}/.well-known/oauth-protected-resource/mcp`);
    request({ host: u.hostname, port: u.port, path: u.pathname, headers: { host: "evil.example" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }).on("error", reject).end();
  });
  assert.equal(status, 403);
});

for (const [publicUrl, allowed, refused] of [
  ["https://mail.example", ["mail.example", "mail.example:443"], ["localhost", "127.0.0.1", "[::1]", "evil.example"]],
  ["http://localhost:3000", ["localhost", "127.0.0.1"], ["evil.example"]],
  ["http://127.0.0.1:3000", ["localhost", "127.0.0.1"], ["evil.example"]],
  ["https://[::1]:3000", ["[::1]", "localhost", "127.0.0.1"], ["evil.example"]],
] as const) {
  test(`host validation for ${publicUrl}`, async () => {
    const app = createApp({
      config,
      auth: {
        publicUrl: new URL(publicUrl), region: "us-east-2", userPoolId: "us-east-2_Test",
        clientId: "client123", cognitoDomain: new URL(cognitoBase),
      },
      store: new MemoryPendingStore(),
      verifier: { async verifyAccessToken() { throw new InvalidTokenError("bad"); } },
    });
    const instance = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => instance.once("listening", resolve));
    try {
      const { request } = await import("node:http");
      for (const [hosts, expected] of [[allowed, 200], [refused, 403]] as const) {
        for (const host of hosts) {
          const status = await new Promise<number>((resolve, reject) => {
            request({
              host: "127.0.0.1", port: (instance.address() as AddressInfo).port,
              path: "/.well-known/oauth-authorization-server", headers: { host },
            }, (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            }).on("error", reject).end();
          });
          assert.equal(status, expected, `Host: ${host}`);
        }
      }
    } finally {
      await new Promise<void>((resolve, reject) => instance.close((err) => err ? reject(err) : resolve()));
    }
  });
}

test("the login relay forwards to Cognito without the resource parameter", async () => {
  const q = new URLSearchParams({
    response_type: "code", client_id: "client123", redirect_uri: "http://localhost:6274/oauth/callback",
    code_challenge: "abc", code_challenge_method: "S256", state: "xyz", scope: "openid",
    resource: "http://localhost:3000/mcp",
  });
  const res = await fetch(`${base}/oauth/authorize?${q}`, { redirect: "manual" });
  assert.equal(res.status, 302);
  const to = new URL(res.headers.get("location") ?? "");
  assert.equal(to.origin + to.pathname, `${cognitoBase}/oauth2/authorize`);
  assert.equal(to.searchParams.get("code_challenge"), "abc");
  assert.equal(to.searchParams.get("state"), "xyz");
  assert.equal(to.searchParams.has("resource"), false);
});

test("the token relay strips resource and passes Cognito's answer through", async () => {
  const post = (code: string) =>
    fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: "v", client_id: "client123", redirect_uri: "http://localhost:6274/oauth/callback", resource: "http://localhost:3000/mcp" }),
    });
  const ok = await post("good-code");
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).access_token, "a");
  const sent = new URLSearchParams(lastTokenBody);
  assert.equal(sent.has("resource"), false);
  assert.equal(sent.get("code_verifier"), "v");

  const bad = await post("bad-code");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "invalid_grant");
});
