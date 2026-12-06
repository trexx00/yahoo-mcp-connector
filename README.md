# yahoo-mcp-connector

A custom connector that lets Claude (and Duet) review and act on email in one or more Yahoo Mail accounts.
It is an [MCP](https://modelcontextprotocol.io) server that talks to Yahoo over IMAP (reading) and, later, SMTP (sending).

## Status

| Step | What | State |
|---|---|---|
| 1 | Yahoo app password | Done (kept by the account owner, never in this repo) |
| 2 | Local, read-only server tested with MCP Inspector | Done |
| 3 | Action tools: draft, send, move, flag, delete | Done |
| 4 | HTTPS transport and Cognito sign-in | Done |
| 5 | Deploy to AWS Lambda | Done |
| 6 | Add as a custom connector in Claude | In progress |
| **6b** | **More than one Yahoo account** | **This step** |
| 7 | Test on desktop and in Duet | Next |

## Tools

Every tool except `list_accounts` and `confirm_action` takes an optional **`account`** (for example `personal` or `work`). Leaving it out uses the default account, the first one listed. See [More than one Yahoo account](#more-than-one-yahoo-account).

**Reading** (folders are opened read-only; reading never marks a message as read)

| Tool | What it does |
|---|---|
| `list_accounts` | Lists the account names and addresses, and which one is the default |
| `list_folders` | Lists folders with total and unread counts |
| `search_mail` | Searches one folder by sender, recipient, subject, text, date range, unread or flagged. Newest first, up to 50 results |
| `read_message` | Reads one message by `uid`: headers, plain-text body, attachment names |

**Acting**

| Tool | What it does |
|---|---|
| `create_draft` | Saves a new email or reply to Drafts. Sends nothing |
| `send_email` | **Preview only.** Prepares a new email, a reply (`replyToUid`), or a saved draft (`draftUid`) and returns a preview plus a one-time code |
| `delete_message` | **Preview only.** Shows which message would go to Trash and returns a one-time code |
| `confirm_action` | Carries out the send or delete for a code. The only tool that sends or deletes |
| `move_message` | Moves a message to another folder (returns its new `uid`) |
| `archive_message` | Moves a message to Archive |
| `mark_message` | Read/unread and flagged/unflagged |

## Safety design

1. **Preview, then confirm.** `send_email` and `delete_message` never act. They store exactly what would happen under a random one-time code (valid 10 minutes) and return a preview. `confirm_action` takes *only* the code, so what runs is exactly what was previewed, and each code works once. The tool descriptions tell Claude to show you the preview and wait for your clear OK before confirming.
2. **Claude's own approval prompt.** Each tool is labeled read-only, changing, or destructive (`confirm_action`). Claude apps use those labels to decide when to ask you before running a tool.
3. **Daily send limit.** The server refuses to send more than `MAX_SENDS_PER_DAY` (default 20) emails per day, whatever the AI asks. With several accounts the limit is shared: 20 in total, not 20 each.
4. **The code fixes the account.** A preview code remembers which account it was made for, and `confirm_action` uses that account. The preview shows the account and the From address, so you can see which mailbox will send.
5. **No permanent deletes.** Delete means "move to Trash", so anything can be recovered. The one exception: after a saved draft is sent, that draft is removed from Drafts, as Yahoo Mail itself does.

Limits for now: emails are plain text, attachments can't be added, and a draft with attachments must be sent from Yahoo Mail.

Locally, preview codes and the send counter are kept in memory. On AWS Lambda they live in a small DynamoDB table (`dynamo-store.ts`) with the same single-use, expiry and daily-limit rules.

## How the code is organised

```
src/
  config.ts    Reads settings from the environment (.env locally)
  imap.ts      Opens a TLS connection to imap.mail.yahoo.com:993, runs one job, closes it
  tools.ts     The three reading tools
  body.ts      Picks readable body text, converting HTML when the plain-text part is empty
  actions.ts   The acting tools, including preview/confirm
  pending.ts   One-time codes and the daily send counter
  compose.ts   Builds emails and works out reply recipients and threading headers
  folders.ts   Finds Yahoo's Drafts, Sent, Trash and Archive folders
  smtp.ts      Sends through smtp.mail.yahoo.com:465 (TLS)
  server.ts    Builds the MCP server with all ten tools
  index.ts     Local entry point over stdio (no sign-in; only your computer can reach it)
  auth.ts      Cognito sign-in: checks tokens and describes the login server to Claude
  app.ts       HTTPS entry point: /mcp plus the sign-in discovery documents
  signin-relay.ts  Passes login and token requests on to Cognito, minus the `resource` parameter Cognito rejects
  http.ts      Runs app.ts on localhost for testing
  lambda.ts    AWS Lambda entry point: reads the app password from SSM, then runs app.ts
  dynamo-store.ts  Preview codes and send counter in DynamoDB (used on Lambda)
template.yaml  AWS SAM template: every AWS resource this project creates
test/          Unit tests (run with `npm test`)
```

Both entry points build the same server from `server.ts`, so the tools behave identically locally and on AWS.

## What gets installed, and why

| Package | Why |
|---|---|
| `@modelcontextprotocol/sdk` | Official MCP toolkit: handles the protocol between Claude and this server |
| `imapflow` | IMAP client used to read the mailbox |
| `mailparser` | Turns a raw email into headers, text and attachment info |
| `html-to-text` | Converts HTML-only emails (receipts, newsletters) to readable text |
| `nodemailer` | Builds emails and sends them through Yahoo's SMTP server |
| `express` | Web server framework for the HTTPS endpoint |
| `aws-jwt-verify` | AWS's official library for checking Cognito tokens |
| `@codegenie/serverless-express` | Runs the Express app inside AWS Lambda |
| `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb`, `@aws-sdk/client-ssm` | Official AWS libraries for DynamoDB and Parameter Store |
| `zod` | Validates the inputs Claude sends to each tool |
| `dotenv` | Loads your `.env` file when running locally |
| `typescript`, `tsx`, `esbuild`, `@types/*` | Dev only: compile, run and bundle TypeScript |

`npm install` puts these in `node_modules/`, which is ignored by Git.

## Run it on your computer

**1. Install Node.js 20 or newer.** Check with `node -v`. If it's missing, install the LTS version from [nodejs.org](https://nodejs.org).

**2. Get the code.**
```bash
git clone https://github.com/trexx00/yahoo-mcp-connector.git
cd yahoo-mcp-connector
git checkout step-5-lambda   # until this step is merged
npm install
```

**3. Add your Yahoo details to a local `.env` file.**
```bash
cp .env.example .env
```
Open `.env` in a text editor and fill in `YAHOO_EMAIL` and `YAHOO_APP_PASSWORD` (spaces in the app password are fine).
`.env` is listed in `.gitignore`, so Git will never upload it. Don't paste these values anywhere else.

**4. Open the MCP Inspector.**
```bash
npm run inspect
```
This downloads and starts the [MCP Inspector](https://github.com/modelcontextprotocol/inspector), which starts this server and opens a page in your browser. Then:
1. Click **Connect**.
2. Open the **Tools** tab and click **List Tools**. You should see the three tools.
3. Run `list_folders`. You should see your folders, such as `Inbox`, `Sent`, `Archive`.
4. Run `search_mail` with `unreadOnly` checked, or a `from` value.
5. Copy a `uid` from the results and run `read_message` with it.
6. Check in Yahoo Mail that the message you read is still unread.

**Testing the acting tools (Step 3).** Use only your own address, or a test email you don't mind changing:

1. `create_draft` with `to` = your own address, a `subject` and `body`. Check it appears in Yahoo's **Drafts**.
2. `send_email` with the same kind of values. Check the result says **NOT SENT YET** and gives a `confirmationCode`. Nothing should arrive.
3. `confirm_action` with that code. The email should arrive in your Inbox. Run `confirm_action` with the same code again: it must be refused.
4. Look in **Sent**. If the email is there **twice**, set `SAVE_SENT_COPY=false` in `.env`.
5. Reply: `search_mail` to find the email you sent yourself, then `send_email` with `replyToUid` and a `body`, then `confirm_action`. The reply should show up in the same conversation in Yahoo.
6. Send a saved draft: `search_mail` with `folder` set to your Drafts path, then `send_email` with `draftUid`, then `confirm_action`. The draft should leave Drafts.
7. `mark_message` with `read: false` and `flagged: true`, and check in Yahoo.
8. `move_message` to another folder, then `archive_message`.
9. `delete_message`, then `confirm_action`. The message should be in **Trash**, not gone.

Press `Ctrl+C` in the terminal to stop.

## How sign-in works (Step 4)

```
Claude ──(1) POST /mcp, no token──────────────▶ this server ──▶ 401 + "sign-in info is here"
Claude ──(2) reads /.well-known/... ───────────▶ this server ──▶ "log in via /oauth/authorize, PKCE required"
Claude ──(3) /oauth/authorize ─────────────────▶ this server ──▶ redirects to the Cognito login page
            (you: username, password, MFA code)
Claude ──(4) /oauth/token ─────────────────────▶ this server ──▶ Cognito ──▶ access token back to Claude
Claude ──(5) POST /mcp + token ────────────────▶ this server checks the token, then runs the tool
```

The server never sees your Cognito password. It only checks that each token was signed by **your** user pool, issued to **your** app client, is an access token, and hasn't expired. Self sign-up is off, so the only account that can ever log in is the one you create.

## Set up Cognito (AWS console, region us-east-2)

You do these steps yourself. Nothing here is a secret to paste into chat. The pool ID, client ID and domain are identifiers, and your password and MFA stay with you.

**1. Create the user pool**
1. Open the AWS console, check the region (top right) says **US East (Ohio) us-east-2**, and go to **Amazon Cognito**.
2. Click **Create user pool**. On the setup screen:
   - **Application type:** *Single-page application (SPA)*. This makes a public app client with no secret, which is what Claude needs with PKCE.
   - **Name your application:** `claude-yahoo-mail`
   - **Options for sign-in identifiers:** *Username*
   - **Required attributes for sign-up:** *email*. Cognito asks for this when Username is the only sign-in option, so you have a way to reset a forgotten password.
   - **Self-registration:** leave **unchecked**. This keeps strangers from creating accounts.
   - **Return URL:** `https://claude.ai/api/mcp/auth_callback`
3. Click **Create user directory**.

**2. Check the feature plan (cost).** Open the pool and go to **Settings → Feature plan**. *Lite* or *Essentials* both work for us. Check the free monthly-active-user allowance shown on that page. One user should cost nothing, but confirm before continuing.

**3. Require MFA.** Go to **Authentication → Sign-in → Multi-factor authentication → Edit**. Choose **Require MFA**, tick **Authenticator apps**, and save.

**4. Configure the app client.** Go to **Applications → App clients → claude-yahoo-mail**.
- On the **Login pages** tab, click **Edit** and set:
  - **Allowed callback URLs:** `https://claude.ai/api/mcp/auth_callback`, `http://localhost:6274/oauth/callback` and `http://localhost:6274/oauth/callback/debug` (the last two are for the MCP Inspector)
  - **OAuth 2.0 grant types:** *Authorization code grant* only
  - **OpenID Connect scopes:** *OpenID* (untick the others)
- Under **App client information → Edit**, set the access token to **1 hour** and the refresh token to **30 days**.

**5. Note the login domain.** Go to **Branding → Domain**. If there's no domain yet, create a **Cognito domain** with a prefix like `yahoo-mcp-<something-unique>`. Copy the full domain, e.g. `https://yahoo-mcp-tj.auth.us-east-2.amazoncognito.com`.

**6. Create your user.** Go to **User management → Users → Create user**. Pick a username, enter your email address and tick **Mark email address as verified**, then set a strong temporary password. You'll change it, and set up your authenticator app, the first time you log in.

**7. Put the identifiers in `.env`** on your computer: `COGNITO_USER_POOL_ID` (Overview page), `COGNITO_CLIENT_ID` (App client page) and `COGNITO_DOMAIN` (step 5). See `.env.example`.

## Test sign-in on your computer

1. `npm install`, then `npm run dev:http`. It should print `listening at http://localhost:3000/mcp`.
2. In a second terminal, run `npm run inspect:http`.
3. In the Inspector (version 2.x), add or **Edit** a server entry: transport *Streamable HTTP*, URL `http://localhost:3000/mcp`. Save it.
4. On that server's card, click **Settings**. In the **Server Settings** window, open **OAuth Settings** and set **Client ID** to your `COGNITO_CLIENT_ID`, leave **Client Secret** empty, and set **Scopes** to `openid`. The same panel shows a **Redirect URI**. It must exactly match one of the callback URLs you added in Cognito (normally `http://localhost:6274/oauth/callback`; opening the Inspector at `127.0.0.1` instead of `localhost` changes it). Close the window, then click **Connect**. You should land on the Cognito login page. Log in, change your password and set up MFA.
5. Back in the Inspector, **List Tools** should show all ten tools. Try `list_folders`.
6. Check that the lock works: run `curl -i -X POST http://localhost:3000/mcp`. It must answer **401** with a `WWW-Authenticate` header.

If the Cognito page shows an error such as `redirect_mismatch` or `invalid_request`, copy only the error text (not any codes in the address bar) and send it to Claude. If the Inspector shows `invalid_grant`, look in the `npm run dev:http` terminal: a line starting `Cognito refused the token request` gives the reason, and never includes codes or tokens.

## Deploy to AWS Lambda (Step 5)

### What gets created

Everything is in [`template.yaml`](template.yaml). Read it before deploying; it is the complete list.

| Resource | What it's for |
|---|---|
| Lambda function `McpFunction` (Node.js 22, arm64, 512 MB, 30 s timeout) | Runs the server. At most 5 copies at once (`ReservedConcurrency`) |
| Function URL (HTTPS, auth type NONE) | The connector's public address. "NONE" means AWS doesn't check who's calling; **the app does**, by requiring a Cognito token on `/mcp` |
| DynamoDB table `PendingTable` | Preview codes and daily send counts. Items delete themselves after they expire |
| IAM role (made by SAM) | Lets the function use only that table, read only the one SSM parameter, and write logs |
| CloudWatch log group | Logs kept 14 days. Logs never contain mail content, codes or tokens |

Your Yahoo app password is **not** in the template or the function's settings. It lives in SSM Parameter Store as an encrypted SecureString, which the function reads when it starts.

### Expected cost

For one person's use this should fit inside AWS's free allowances: Lambda (1 million requests a month), DynamoDB (25 units of fixed capacity, and the table uses 2), standard SSM parameters (free), the AWS-managed `aws/ssm` encryption key, and a few MB of CloudWatch logs. SAM also keeps the uploaded code in a small S3 bucket. Free-tier terms differ between AWS accounts, so check **Billing → Free Tier** in the console, and consider setting a $1 **AWS Budget** alert.

### 1. Install the tools

- **AWS CLI v2:** <https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html>. Check with `aws --version`.
- **AWS SAM CLI:** <https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html>. Check with `sam --version`.

### 2. Sign the CLI in to AWS (not as root)

Don't use your root account's keys. The simplest safe option for a personal account:
1. In the console, open **IAM → Users → Create user**, e.g. `sam-deployer`. Leave **Provide user access to the AWS Management Console** unticked: this user is for the command line only. On the permissions page choose **Attach policies directly** and tick **AdministratorAccess** (SAM has to create IAM roles, which needs broad rights). Create the user.
2. The access key is a separate step **after** the user exists: open the user, go to the **Security credentials** tab, then **Access keys → Create access key**. Choose the use case *Command Line Interface (CLI)*, tick the confirmation, and create it. The secret access key is shown **only once**, so keep that page open (or download the .csv) for the next step, and don't paste it anywhere else.
3. In your terminal, run `aws configure` and enter the key, the secret, region `us-east-2` and output `json`. These are stored in `~/.aws/` on your computer only.
4. Check with `aws sts get-caller-identity`. It should show the `sam-deployer` user.

When you're done deploying, you can deactivate the access key and turn it on again for the next update.

### 3. Store the Yahoo app password in Parameter Store

This reads the password without showing it on screen or saving it in your shell history (macOS/Linux). Run the three lines **one at a time**:

```bash
printf "Yahoo app password: "; read -rs YP; echo
```
It prints `Yahoo app password:` and then waits **silently**, with nothing appearing as you type or paste. That's expected. Paste the app password and press Enter.

```bash
aws ssm put-parameter --region us-east-2 --name /yahoo-mcp/yahoo-app-password --type SecureString --value "$YP"
```
On success it prints something like `{"Version": 1, "Tier": "Standard"}`. To replace an existing value later, add `--overwrite`.

```bash
unset YP
```
This clears the password from your terminal's memory.

**Check it was stored, without showing it:**
```bash
aws ssm describe-parameters --region us-east-2 --parameter-filters "Key=Name,Values=/yahoo-mcp/yahoo-app-password" --query "Parameters[].[Name,Type,Version,LastModifiedDate]" --output table
aws ssm get-parameter --region us-east-2 --name /yahoo-mcp/yahoo-app-password --with-decryption --query "length(Parameter.Value)"
```
The first should show the name, `SecureString` and a version. The second prints only the number of characters: `16`, or `19` if you included Yahoo's spaces. Either is fine.

### 4. First deploy

```bash
npm install
npm run build:lambda     # bundles the server into .aws-build/lambda.mjs
sam deploy --guided
```

There's no `sam build` step: `npm run build:lambda` already produces the single file Lambda runs, and `sam deploy` uploads it. If you ran `sam build` earlier, delete the `.aws-sam` folder first (`rm -rf .aws-sam`), because `sam deploy` would otherwise use that old build.

Answers for `--guided`:
- Stack name: `yahoo-mcp`. AWS Region: `us-east-2`.
- `PublicUrl`: leave **empty** this first time.
- `YahooEmail` (or `YahooAccounts` for several accounts, see [More than one Yahoo account](#more-than-one-yahoo-account)), `CognitoUserPoolId`, `CognitoClientId`, `CognitoDomain`: the same values as in your `.env`.
- Other parameters: press Enter for the defaults.
- *Confirm changes before deploy*: **y**, so you see the list of changes and approve it.
- *Allow SAM CLI IAM role creation*: **y**.
- *McpFunction Function Url has no authentication. Is this okay?*: **y**. Sign-in is enforced by the app.
- *Save arguments to configuration file*: **y**. This writes `samconfig.toml`, which Git ignores.

At the end, SAM prints **Outputs**. Copy `FunctionUrl`, e.g. `https://abc123xyz.lambda-url.us-east-2.on.aws/`.

### 5. Second deploy: tell the server its own address

Run `sam deploy --guided` again. Accept the saved answers, and this time set **`PublicUrl`** to the FunctionUrl **without the trailing `/`**. Confirm and deploy.

(Until this is done, the function deliberately answers every request with `503 server_not_configured`.)

### 6. Check it

```bash
URL=https://abc123xyz.lambda-url.us-east-2.on.aws   # yours, no trailing /
curl -i -X POST $URL/mcp                              # expect 401 + WWW-Authenticate
curl -s $URL/.well-known/oauth-protected-resource/mcp # expect "resource": "$URL/mcp"
```

Then point the Inspector at `$URL/mcp`, clear its OAuth state, connect, sign in, and run `list_folders`.

### Updating and removing

- After code changes: run `npm run deploy`, which bundles and then runs `sam deploy` with your saved answers.
- **To remove everything** this template created, run `sam delete --stack-name yahoo-mcp`. The SSM parameters are separate: delete each with `aws ssm delete-parameter --name /yahoo-mcp/yahoo-app-password` (and `...-work` and so on for other accounts).

### Deploy troubleshooting

| Problem | Likely cause |
|---|---|
| Deploy fails mentioning `ReservedConcurrentExecutions` / `UnreservedConcurrentExecution` | New accounts can have a low concurrency quota. Redeploy with `ReservedConcurrency` set to `0` |
| `curl` gets `503 server_not_configured` | `PublicUrl` not set yet (step 5), or the SSM parameter name doesn't match. Check the logs: `sam logs --stack-name yahoo-mcp --tail` |
| `curl` gets `403 Forbidden` (an AWS page, not JSON) | The function URL's permissions are missing. Tell Claude |
| `403` with `Invalid Host` | `PublicUrl` doesn't exactly match the function URL |

## More than one Yahoo account

One connector can serve several Yahoo accounts. Each account gets a short name you choose, such as `personal` and `work`. Claude passes that name as `account`, so you can say *"search my work email for invoices"*. Without a name, the **default** account is used: the first one in the list.

Each account needs **its own Yahoo app password**. Make it while signed in to that account in Yahoo: **Account Info → Account Security → Generate app password**.

### On your computer (`.env`)

```bash
YAHOO_ACCOUNTS=personal=me@yahoo.com,work=me.work@yahoo.com
YAHOO_APP_PASSWORD=...          # the default (first) account, as before
YAHOO_APP_PASSWORD_WORK=...     # every other account: YAHOO_APP_PASSWORD_<NAME IN CAPITALS>
```

With `YAHOO_ACCOUNTS` set, `YAHOO_EMAIL` is ignored. Names are lowercase letters, digits or `-`, starting with a letter. A name like `side-gig` uses `YAHOO_APP_PASSWORD_SIDE_GIG`.

### On AWS

The default account keeps using `/yahoo-mcp/yahoo-app-password`. Every other account's password goes in that name **plus `-<name>`**, so `work` uses `/yahoo-mcp/yahoo-app-password-work`. Put the account whose password is already in Parameter Store **first** in the list.

1. **Store the new password**, with the same three commands as in [step 3](#3-store-the-yahoo-app-password-in-parameter-store), one at a time. Only the name in the middle one changes:
   ```bash
   printf "Yahoo app password: "; read -rs YP; echo
   aws ssm put-parameter --region us-east-2 --name /yahoo-mcp/yahoo-app-password-work --type SecureString --value "$YP"
   unset YP
   ```
2. **Deploy with the account list:** `npm run build:lambda`, then `sam deploy --guided`. Accept the saved answers, except set **`YahooAccounts`** to e.g. `personal=me@yahoo.com,work=me.work@yahoo.com` (no spaces needed). Leave `YahooEmail` as it is; it's ignored once `YahooAccounts` is set. The template already lets the function read any parameter whose name starts with `/yahoo-mcp/yahoo-app-password-`, besides the original one, and nothing else.
3. **Check:** in the Inspector or Claude, run `list_accounts`, then `list_folders` with `account` set to the new name. If a password is missing or misnamed, every request answers `503 server_not_configured`, and `sam logs --stack-name yahoo-mcp --tail` names the parameter it couldn't read.

Claude picks up the new `account` option by itself the next time it lists the tools, usually in a new chat. If it doesn't, disconnect and reconnect the connector in **Settings → Connectors**.

## Troubleshooting

| Error | Likely cause |
|---|---|
| `Missing YAHOO_EMAIL or YAHOO_APP_PASSWORD` | `.env` is missing or a value is empty |
| `AUTHENTICATIONFAILED` / `Invalid credentials` | Wrong app password, or using your normal Yahoo password. Generate a new app password |
| `Mailbox doesn't exist` | Folder name mismatch. Use the exact `path` from `list_folders` |
| `Could not find the Drafts folder` (or Sent, Trash, Archive) | Yahoo uses unusual names on your account. Run `list_folders` and tell Claude the names |
| `Daily send limit reached` | `MAX_SENDS_PER_DAY` sends already today (UTC). Raise it in `.env` if needed |
| `That code is unknown, already used, or expired` | Codes work once and expire after 10 minutes. Run `send_email` or `delete_message` again |
| `getaddrinfo ENOTFOUND` | No internet, or a network that blocks port 993 |

## Security notes

- No credentials are stored in the code or the repo.
- Email contents are written by whoever sent them, and can contain text that tries to instruct an AI. `read_message` labels its output as untrusted data. Sending and deleting always need a preview code first (see Safety design).
- You can revoke the app password at any time in Yahoo Account Security, which cuts off this server immediately.
