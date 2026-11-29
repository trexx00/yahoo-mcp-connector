// A small relay between Claude (or the Inspector) and Cognito's sign-in pages.
//
// Why it exists: MCP clients add a "resource" parameter naming this server
// (RFC 8707). Cognito only accepts that parameter for addresses registered as
// resource servers, and otherwise refuses to issue a token ("invalid_grant").
// The relay removes "resource" and passes everything else through unchanged.
// We don't need it: the server already checks that each token was issued to
// your app client by your user pool.
//
// It also logs why Cognito refused a request, without logging any code or token.
import express, { type Router } from "express";
import type { AuthConfig } from "./auth.js";

const DROP = ["resource"];

export function signInRelay(auth: AuthConfig): Router {
  const router = express.Router();
  const cognito = (path: string) => new URL(path, auth.cognitoDomain);

  // Login page: send the browser on to Cognito with the same details.
  router.get("/oauth/authorize", (req, res) => {
    const target = cognito("/oauth2/authorize");
    for (const [key, value] of Object.entries(req.query)) {
      if (!DROP.includes(key) && typeof value === "string") target.searchParams.set(key, value);
    }
    res.redirect(302, target.href);
  });

  // Token exchange and refresh: forward to Cognito and return its answer as is.
  router.post("/oauth/token", express.urlencoded({ extended: false }), async (req, res) => {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(req.body ?? {})) {
      if (!DROP.includes(key) && typeof value === "string") body.set(key, value);
    }
    try {
      const upstream = await fetch(cognito("/oauth2/token"), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      const text = await upstream.text();
      if (!upstream.ok) {
        let error = "unknown";
        try {
          const parsed = JSON.parse(text) as { error?: string; error_description?: string };
          error = [parsed.error, parsed.error_description].filter(Boolean).join(": ") || error;
        } catch {
          /* not JSON */
        }
        // Safe to log: the grant type, redirect address and Cognito's error text. Never codes or tokens.
        console.error(
          `Cognito refused the token request (${upstream.status} ${error}). ` +
            `grant_type=${body.get("grant_type")} redirect_uri=${body.get("redirect_uri") ?? "(none)"} ` +
            `has_code_verifier=${body.has("code_verifier")} client_id_matches=${body.get("client_id") === auth.clientId}`,
        );
      }
      res
        .status(upstream.status)
        .set("content-type", upstream.headers.get("content-type") ?? "application/json")
        .set("cache-control", "no-store")
        .send(text);
    } catch (err) {
      console.error("Could not reach Cognito:", err instanceof Error ? err.message : err);
      res.status(502).json({ error: "temporarily_unavailable", error_description: "Could not reach the sign-in service" });
    }
  });

  return router;
}
