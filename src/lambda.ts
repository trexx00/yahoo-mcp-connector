// Entry point on AWS Lambda.
//
// On the first request after a cold start it:
//   1. reads each account's Yahoo app password from SSM Parameter Store (encrypted),
//   2. builds the same app as http.ts, but with the DynamoDB store,
// and then reuses that setup for later requests while the copy stays warm.
import { configure as serverlessExpress } from "@codegenie/serverless-express";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { cognitoVerifier, loadAuthConfig } from "./auth.js";
import { createApp } from "./app.js";
import { accountList, loadConfig, passwordVar } from "./config.js";
import { DynamoPendingStore } from "./dynamo-store.js";

type Handler = (event: unknown, context: unknown) => Promise<unknown>;
let ready: Promise<Handler> | undefined;

async function setup(): Promise<Handler> {
  if (!process.env.PUBLIC_URL) {
    throw new Error("PUBLIC_URL is not set. Redeploy with PublicUrl set to this function's URL (see README).");
  }

  // One encrypted parameter per account: the default (first) account uses
  // YAHOO_APP_PASSWORD_PARAM itself, each other account adds -<name>, e.g.
  //   /yahoo-mcp/yahoo-app-password        (personal, the default)
  //   /yahoo-mcp/yahoo-app-password-work   (work)
  const paramBase = process.env.YAHOO_APP_PASSWORD_PARAM;
  if (paramBase) {
    const ssm = new SSMClient({});
    await Promise.all(
      accountList().map(async ({ name }, i) => {
        const envVar = passwordVar(name);
        // A password already in the environment wins, including the plain
        // YAHOO_APP_PASSWORD for the default account (as before accounts existed).
        if (process.env[envVar] || (i === 0 && process.env.YAHOO_APP_PASSWORD)) return;
        const paramName = i === 0 ? paramBase : `${paramBase}-${name}`;
        const res = await ssm
          .send(new GetParameterCommand({ Name: paramName, WithDecryption: true }))
          .catch((err) => {
            throw new Error(`Could not read SSM parameter ${paramName} for the "${name}" account: ${err.name ?? err}`);
          });
        if (!res.Parameter?.Value) throw new Error(`SSM parameter ${paramName} is empty`);
        process.env[envVar] = res.Parameter.Value; // held in memory only, never logged
      }),
    );
  }

  const table = process.env.PENDING_TABLE;
  if (!table) throw new Error("PENDING_TABLE is not set");

  const auth = loadAuthConfig();
  const app = createApp({
    config: loadConfig(),
    auth,
    store: new DynamoPendingStore(table),
    verifier: cognitoVerifier(auth),
  });
  return serverlessExpress({ app }) as unknown as Handler;
}

export const handler: Handler = async (event, context) => {
  ready ??= setup().catch((err) => {
    ready = undefined; // try again on the next request
    throw err;
  });
  try {
    return await (await ready)(event, context);
  } catch (err) {
    console.error("Setup failed:", err instanceof Error ? err.message : err);
    return {
      statusCode: 503,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: "server_not_configured" }),
    };
  }
};
