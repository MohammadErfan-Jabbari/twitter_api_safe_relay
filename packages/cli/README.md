# x-cli

A command for two X accounts that reads, searches X, manages lists and bookmark folders, and changes account settings. It cannot post. It works through the relay's browser bridge: X's own web client, in a signed-in page, sends every request.

```sh
x-cli lists --account personal
x-cli home --account pro -n 20
x-cli search 'from:someone "exact phrase"' --latest --account personal
x-cli tweet https://x.com/someone/status/1234567890 --account personal
x-cli list create reading --account pro        # private unless --public
```

Every command except `serve`, `stop`, and `--version` needs `--account`. There is no default account. Output is JSON on stdout. A failure prints `{"error":{"type":…,"message":…}}` and exits non-zero. The types are under [Errors](#errors).

## Commands

| Reads | Writes |
|---|---|
| `whoami [--redact]`, `health [--redact]` | `list create <name> [--description <text>] [--public]` |
| `home [-n N]` (the Following timeline) | `list update <id> [--name] [--description] [--public\|--private]` |
| `lists [-n N]`, `list read <id>`, `list members <id>` | `list delete <id>`, `list add\|remove <id> <user>` |
| `bookmarks [--folder <id>] [-n N \| --all]`, `bookmark-folders` | `folder create <name>`, `folder rename <id> <name>`, `folder delete <id>` |
| `following [--user <name>] [-n N]` | `folder add\|remove <folder-id> <tweet-id>` |
| `settings` | `settings set <field>=<value> ...` |
| `search "<query>" [--latest] [-n N]` | |
| `tweet <id-or-url>` | |

**Long reads.** A read of a timeline (`home`, `lists`, `list read`, `list members`, `search`, `bookmarks`, `following`) returns `{account, count, items, cursor}`. `-n` takes 1 to 200 items and the default is 20. `cursor` is where the next page starts, and it is missing when the timeline ended. `--cursor <value>` starts a read from a cursor instead of the top. `bookmarks --all` reads every bookmark, with or without `--folder`. It asks for 100 a page and waits 2 s between pages (`pacing.pageIntervalMs`), so with the time X takes to answer, 1,000 bookmarks take about 40 s (2,332 took 94 s on a real account on 2026-12-04). It stops after 300 pages and returns `cursor`, so you continue with `--cursor`. `--all` works only on `bookmarks`, and not together with `-n`. When a page fails after an earlier page returned items, the command prints those items with `error` (the typed error) and `cursor` (the page that failed), and exits with that error's exit code. Run it again with `--cursor` to resume. A failure on the first page prints only `error`, as every other failure does.

**Search.** `search "<query>"` sends X's `SearchTimeline` and pages like the other timeline reads: it returns `{account, count, items, cursor}`, and `-n` and `--cursor` work as under Long reads. Quote the query, so it arrives as one argument. X gets it exactly as typed, so its search operators work: `from:`, `to:`, `since:YYYY-MM-DD`, `until:`, `min_faves:N`, `min_retweets:N`, `lang:`, `filter:media`, `"exact phrase"`, `a OR b` and `#tag`. `--latest` searches the Latest tab, newest first. Without it the search reads the Top tab, which X ranks. Each page is one search, so a search that needs several pages waits 5 s between them (`pacing.searchIntervalMs`), and so do two searches in a row on one account. What to expect from X:

- Search is fuzzy. The same call returns different results and a different order each time, and every operator is a hint, not a guarantee: `since:`, `until:` and `min_faves:` all let results through past their limit. Check the text, date and author of what comes back, and read a post with `tweet` before you rely on it.
- The Top tab bundles replies, and other people's thread roots, with the post that matched. So even `from:someone` can return a post by another author. An item carries no field that marks a reply, so check `author` and `text`.
- `-filter:replies` on a compound query can make X return nothing, or unrelated posts. Leave it off and drop replies yourself.

**Reading a post.** `tweet <id-or-url>` sends X's `TweetDetail` once and returns `{account, tweet, thread, replies}`. It takes a bare id or an `https` status URL on `x.com` or `twitter.com`, with or without `www.` or `mobile.`, such as `https://x.com/someone/status/1234567890`, and anything else is `invalid_arguments`. `tweet` is the post. `thread` holds the posts above it in the conversation, oldest first, and is empty when the post starts one. `replies` holds the first page of replies in the order X sends them, and the replies to those replies that X shows with them. When the author continued the thread, their next post comes first in `replies` (seen on a real post on 2026-12-07). Each is a post in the shape `bookmarks` prints: `id`, `author`, `text`, `createdAt`, `url`, and `media`, `card`, `links`, `retweetOf` and `quoted` when the post has them. X's related posts and ads are left out, and `tweet` has no `--cursor`, so it cannot read past the first page of replies. A deleted post, or an id X has no post for, is `not_found`.

**Searching bookmarks.** `search` searches X, not an account's bookmarks. Search by meaning over every bookmark's text, photos and videos is built on `bookmarks --all` outside this repository, as `bin/oikos x search` in Oikos.

`health` loads the account's page, returns the signed-in screen name, and reads the account's settings to prove that X accepts the page's request signature (`"signature": "accepted"`). Otherwise it returns a typed failure: `logged_out`, `challenge`, `client_not_found`, `signature_rejected`, `browser_down` or `timeout`. `client_not_found` includes `url`, `xServer` (the document's `x-server` header, if any), `hasWebpack`, and `scriptPrefixes` (up to five external script origin/path prefixes) so a frontend migration shows on the first failure. Pass `--redact` to `health` or `whoami` to replace `screenName`, `name`, `expected`, and `actual` with `"<redacted>"` in output and error JSON. `--version` (`-v`) prints `{version, commit}` from `package.json` and `.git/HEAD` immediately without loading config or running a command. Bookmark folders are an X Premium feature. When X refuses a folder request for that reason, the command returns `premium_required`.

`lists` returns the lists the account owns or follows, and leaves out the lists X suggests.

**Settings.** `settings` returns the account's settings as X's settings pages read them. `settings set` changes these fields:

| Field | Values | Checked on a real account |
|---|---|---|
| `protected` | `true`, `false` | no |
| `discoverable_by_email` | `true`, `false` | no |
| `discoverable_by_mobile_phone` | `true`, `false` | yes, set to its current value on 2026-11-27 |
| `display_sensitive_media` | `true`, `false` | no |
| `nsfw_user` | `true`, `false` | no |
| `allow_media_tagging` | `all`, `following`, `none` | no |
| `allow_dms_from` | `all`, `following`, `verified` | no |
| `allow_dm_groups_from` | `all`, `following` | no |
| `lang` | a language code such as `en` or `pt-br` (a read shows it as `language`) | no |

X's own settings pages change the first six through the same request. X's direct message settings page reads its settings through GraphQL, so X may stop taking `allow_dms_from` and `allow_dm_groups_from` here. `allow_contributor_request` is left out, because X asks for the account's password to change it (error 114).

## Errors

A caller branches on the error's `type`. The exit code groups the types.

| Type | Exit code | Meaning |
|---|---|---|
| `usage` | 2 | Bad command line, including a missing `--account` |
| `missing_account` | 2 | A relay request without `x-profile-name` |
| `unknown_account` | 2 | The account is not in the configuration |
| `unknown_operation` | 2 | The operation is not in the registry, so it cannot be sent |
| `invalid_arguments` | 2 | The operation does not take these arguments, or X does not take this value |
| `forbidden_host` | 2 | A relay request whose Host is not 127.0.0.1 or localhost on the relay's port |
| `unauthorized` | 2 | An exposed relay got no key, or a wrong one |
| `relay_unreachable` | 3 | The relay did not start or answer |
| `browser_down` | 3 | Moli did not start, or went away during a request |
| `timeout` | 4 | A step passed its deadline; `step` names it |
| `logged_out` | 5 | X shows a login page: the session cookies are missing or expired |
| `challenge` | 5 | X shows a challenge, lock or suspension page instead of the app |
| `wrong_account` | 5 | The session belongs to another screen name than configured |
| `client_not_found` | 5 | The page loaded but X's API client never appeared |
| `operation_not_on_page` | 6 | The page holds no definition for this GraphQL operation |
| `signature_rejected` | 6 | X refused the page's `x-client-transaction-id` with 404 code 34, so the request signer is wrong |
| `rate_limited` | 7 | X rate-limited the account; `retryAt` says when to try again |
| `flagged` | 7 | X answered 226, 326 or 344 (automation suspected, account locked, or daily limit); the account rests for an hour |
| `premium_required` | 8 | Bookmark folders need X Premium on this account |
| `not_found` | 9 | No such account, or no such post (X error 144, a deleted post, or a post `tweet` finds no entry for) |
| `x_error` | 10 | X answered with an error this tool has no name for; `status` and `codes` say what X sent |
| `internal` | 1 | A bug in x-cli |

## How it is built

- **Registry.** `src/registry.ts` is the only list of operations. Each entry gives a name, read or write, the GraphQL operation or REST path, an argument schema, a variables builder and a response reader. The relay refuses any other name before it starts a browser. The writes are list create, update, delete, add member and remove member; bookmark folder create, rename, delete, add tweet and remove tweet; and account settings.
- **Query IDs from the page.** The GraphQL query IDs and feature switches come from the webpack modules of the loaded x.com page (`src/page.ts`), not from a recorded catalog. The bridge keeps each module's original factory reachable for this (`packages/inject/setup.js`).
- **Relay.** `x-cli serve` is a local HTTP server on 127.0.0.1 that owns the browser. It refuses any request whose Host header is not 127.0.0.1 or localhost on its port, so a web page that rebinds its domain to 127.0.0.1 cannot call it. The command starts it when it is not running. It runs one account's Moli browser at a time and serves one request at a time. After 3 minutes without a request, it stops the browser and exits, because X's page runs its own timers while it is open. An exposed relay stops the browser and keeps running ([Remote accounts](#remote-accounts-and-the-exposed-relay)). x-cli itself runs nothing on a timer against X.
- **Pacing.** `src/pacing.ts` ports the request limiter of `transitive-bullshit/bird`: 100 ms between requests, 5 s between searches, and a 15-minute cooldown after a 429. Writes wait 10 s between each other, and the pages of a `--all` read 2 s. An account that X flags with error 226, 326 or 344 rests for an hour. The state lives in one file per account, under a lock, so separate processes share it.
- **Deadlines.** Browser start, page load, client startup and every request have a deadline, so a dead or signed-out page gives a typed error instead of a hang.
- **Signed requests.** X's page signs each request with an `x-client-transaction-id` header that it computes from a paused CSS animation. Moli does not apply animations to the computed style the page reads, so the page computed a wrong value, and X answered 404 (code 34) to the account settings request and to its own settings page. `src/animations.ts` computes those animation values in the page before X's scripts load, so the signature matches Chrome's. `test/animations.test.ts` checks this against 64 animations recorded from Chromium 156: the color matches exactly and the rotation to five decimal places, closer than the two places the signature uses. The replaced functions keep the natives' name, length and properties, and the page's own `Function.prototype.toString` prints them as native code. Two differences remain, and the proxies cannot remove them: a fresh frame's own `toString` prints each as `function () { [native code] }` without its name, and a stack trace taken inside one has two more frames than the native's.

## Configuration

Defaults suit one machine. `~/.config/x-relay/config.json` (or the file `X_CLI_CONFIG` names) overrides any part. A typical file names the screen name each account must be signed in as. A session signed in as anyone else is stopped with `wrong_account`:

```json
{ "accounts": { "personal": { "screenName": "…" }, "pro": { "screenName": "…" } } }
```

Session cookies come from the environment: `X_PERSONAL_AUTH_TOKEN` and `X_PERSONAL_CT0` for `personal`, `X_PRO_*` for `pro`. The relay sets them in the browser over CDP before the page opens. State, Moli profiles and logs live in `~/.local/state/x-relay/<account>/` (mode 700). The relay listens on port 9360, and Moli on 9361.

## Remote accounts and the exposed relay

One machine can hold an account's cookies and browser, and every other machine can use that account through it. The machine that holds the account runs an exposed relay. The others list the account as remote.

**The exposed relay.** Its config lists the account with its cookies, as any local account, and sets `relay.exposed`:

```json
{
  "accounts": { "agent": { "cookieEnv": "X_AGENT" } },
  "relay": { "exposed": { "keyEnv": "X_CLI_REMOTE_KEY", "ops": ["search.timeline", "tweet.detail", "account.viewer"] } }
}
```

`x-cli serve` starts it with `X_AGENT_AUTH_TOKEN`, `X_AGENT_CT0` and `X_CLI_REMOTE_KEY` in its environment. It still listens only on `relay.host` and `relay.port` (127.0.0.1:9360 unless set), so reach it from other machines through a tunnel that forwards to that port, such as `tailscale serve --tcp`.

**A remote account.** The config of each other machine lists the account with where its relay is and the variable that holds the key:

```json
{ "accounts": { "agent": { "relay": { "url": "http://100.64.0.1:9362", "keyEnv": "X_CLI_REMOTE_KEY" } } } }
```

```sh
x-cli search "streaming" -n 5 --account agent
```

An account is local (`cookieEnv`, with `screenName` and `homeUrl` if wanted) or remote (`relay`, with `screenName` if wanted), never both and never neither. When a file lists `accounts`, only those names exist: a machine that lists only `agent` has no `personal` or `pro`. Each listed name is merged over the default of the same name, so a remote account cannot be called `personal` or `pro`, whose defaults bring a `cookieEnv`. A config that fails these checks is a `usage` error.

**The key.** An exposed relay asks every request for `Authorization: Bearer <key>`, where the key is the value of `relay.exposed.keyEnv`, and compares it in constant time. A missing or wrong key is `unauthorized` (HTTP 401). The key replaces the Host guard, which would refuse a tunnel's address. When that variable is unset or empty, `x-cli serve` fails at once with `usage` and never listens. A client reads the key from the variable that `relay.keyEnv` names, and an unset one is `usage`.

**What is refused.** An exposed relay can only read:

- Config load fails with `usage` when `ops` is empty, names an operation that is not in the registry or is a write, or when the config has a remote account.
- `/v1/call` serves only the operations in `ops`, and answers any other, a write or a read that is not listed, with `unknown_operation` before a browser starts. It checks again that the operation is a read.
- It mounts only `GET /health` and `POST /v1/call`. It has no `/v1/stop` and no `/v1/health`.
- It serves only the accounts its config lists. Any other name is `unknown_account`.

**Idle.** After `idleMs` without a call, an exposed relay stops its browser and keeps running, because nothing else starts it again. A call in progress is never cut: the time starts again when the last call ends. A request to `/health` does not count as a call.

**Commands.** A call for a remote account goes to its `url` and never starts or probes a relay on this machine. If nothing answers there, the command fails with `relay_unreachable`. `health` has no remote form and fails with `usage`; run `whoami` to prove that the account works. `serve` and `stop` work only on this machine's relay.

**Limit.** The relay has one browser and serves one call at a time, and its pacing holds across every machine that uses the account. Searches wait 5 s each, and a wait over 30 s is `rate_limited`, so several machines searching at once will see it. Honour `retryAt` and do not fan searches out.

## Tests

`pnpm --filter twitter-api-safe-x-cli test` runs offline. A mock x.com page (`test/support/mock-x.ts`) serves a webpack chunk with fake operation modules and a fake API client. The real command, relay, Moli and bridge run against it. A second relay in exposed mode, with its own config and ports and a client config of remote accounts (`test/support/exposed.ts`), covers the key, the refusals and idle. Moli must be at `~/.local/bin/moli`. The mock signs with an animation's reading recorded from real Chromium in `test/fixtures/chromium-animations.json`; `node test/support/record-chromium-animations.ts` records it again.
