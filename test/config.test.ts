import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { accountList, forAccount, loadConfig, passwordVar } from "../src/config.js";

const KEYS = ["YAHOO_ACCOUNTS", "YAHOO_EMAIL", "YAHOO_APP_PASSWORD", "YAHOO_APP_PASSWORD_PERSONAL", "YAHOO_APP_PASSWORD_WORK", "YAHOO_APP_PASSWORD_SIDE_GIG"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
function setEnv(values: Record<string, string>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, values);
}
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

test("without YAHOO_ACCOUNTS, the old single-account settings still work", () => {
  setEnv({ YAHOO_EMAIL: "me@yahoo.com", YAHOO_APP_PASSWORD: "abcd efgh ijkl mnop" });
  const config = loadConfig();
  assert.deepEqual(config.accounts, [{ name: "main", email: "me@yahoo.com", appPassword: "abcdefghijklmnop" }]);
  assert.equal(forAccount(config).email, "me@yahoo.com");
});

test("several accounts: the first is the default, each has its own password", () => {
  setEnv({
    YAHOO_ACCOUNTS: "personal=me@yahoo.com, work=me.work@yahoo.com",
    YAHOO_APP_PASSWORD: "aaaa",
    YAHOO_APP_PASSWORD_WORK: "bbbb",
  });
  const config = loadConfig();
  assert.equal(forAccount(config).account, "personal");
  assert.equal(forAccount(config).appPassword, "aaaa");
  assert.equal(forAccount(config, "work").email, "me.work@yahoo.com");
  assert.equal(forAccount(config, "work").appPassword, "bbbb");
  assert.throws(() => forAccount(config, "other"), /No account named "other".*personal, work/);
});

test("only the default account may fall back to YAHOO_APP_PASSWORD", () => {
  setEnv({ YAHOO_ACCOUNTS: "personal=me@yahoo.com,work=me.work@yahoo.com", YAHOO_APP_PASSWORD: "aaaa" });
  assert.throws(() => loadConfig(), /"work" account \(YAHOO_APP_PASSWORD_WORK\)/);
});

test("bad account lists are explained", () => {
  setEnv({ YAHOO_ACCOUNTS: "personal" });
  assert.throws(() => accountList(), /name=address/);
  setEnv({ YAHOO_ACCOUNTS: "Work=a@yahoo.com" });
  assert.throws(() => accountList(), /lowercase/);
  setEnv({ YAHOO_ACCOUNTS: "a=x@yahoo.com,a=y@yahoo.com" });
  assert.throws(() => accountList(), /used twice/);
});

test("password variable names", () => {
  assert.equal(passwordVar("side-gig"), "YAHOO_APP_PASSWORD_SIDE_GIG");
});
