# Mithu (মিঠু)

A self-hosted personal assistant for WhatsApp, powered by your own Claude Code sign-in. Connect your own Linear workspace and GitHub repository for team updates and use optional, scoped read-only tools to investigate software issues. Everything runs on your own computer.

## What it does

- Replies in selected WhatsApp DMs and groups, with name-call, mention and quoted-message support.
- Reads Linear issues, creates an issue only when explicitly asked by an allowlisted creator, and posts status changes with the current assignee.
- Posts new GitHub PRs, owner reviews and new commits on reviewed PRs. It does not merge PRs, rerun workflows or edit GitHub.
- Optional voice transcription with local whisper.cpp, image context, and read-only diagnosis of a configured Git branch, MongoDB database, R2 bucket, GitHub Actions and restricted production logs.
- Local dashboard for connection, allowed chats, switches, limits, memory, voice logs and runtime resource usage.

**Important:** This is an independent tool, not an official WhatsApp/Meta or Anthropic product. It uses the unofficial WhatsApp Web client library. Your linked session may disconnect or be restricted. Use an account you are authorized to automate, get consent where required, and start with a test chat. The Claude Code CLI uses your own account and is subject to its service terms and usage limits.

## Install

Prerequisites: macOS or Linux, Node.js 22.13+ (with npm), Git, a compatible Google Chrome or Chromium installation, and Claude Code installed and signed in to your own account for AI replies. Voice is optional and requires ffmpeg, whisper.cpp and a multilingual model. No API key for Claude is bundled.

After cloning or downloading this repository, open a terminal in its root:

```bash
bash scripts/install.sh
npm run simulate
npm run doctor
npm start
```

For a cached/offline dependency installation use `bash scripts/install.sh --offline`. The installer installs the locked dependencies and initializes a private local configuration; it does not install a background service, connect a real account, or enable messages. It will keep an existing `.env`.

Open <http://127.0.0.1:8787> (or your configured `ADMIN_PORT`). The initial dashboard token is stored privately at `data/admin-token`. Open it locally; do not share it or put the dashboard on the public internet.

Fresh installations start with mock WhatsApp, dry-run, empty allowlists, and all delivery switches off. Try the simulation before connecting any account.

## Connect your accounts

Use `.env.example` as the configuration reference. Edit your private `.env` for account-level settings. Never commit it, the `data/` directory, WhatsApp browser/session files, database copies, or tokens. Keep `.env` readable only by the installing user (`chmod 600 .env`).

### WhatsApp and AI replies

1. Set your owner and assistant names with `OWNER_NAME`, `OWNER_NAME_BN` (optional), and `ASSISTANT_LABEL`. Set `WA_TRIGGER_NAMES` for alternate names.
2. Configure `CLAUDE_BIN`, `CLAUDE_EXPECTED_EMAIL` and, if applicable, `CLAUDE_EXPECTED_ORG`. Check the account with `npm run doctor`. The app uses the installed Claude CLI, not a bundled subscription.
3. Set `WA_ADAPTER=whatsapp-web` and your local Chrome executable, if different from its default. Keep `DRY_RUN=true`. Start the app and use the WhatsApp screen to scan its QR code with your own account.
4. Allowlist only your test DM/group, using the WhatsApp discovery/Settings view as needed. Name-call or a verified mention/reply triggers group responses; a selected DM can receive replies. The owner-only issue creator list is separate.
5. Review dry-run activity. Once satisfied, stop other responders on the same WhatsApp account, set `LEGACY_INTEGRATION_DISABLED=true`, and set `DRY_RUN=false`. Turn on only the appropriate delivery switches in Settings. Use `npm run disable-all` to stop live sending if needed.

Keep the workstation running. `WA_HEADLESS=true` runs the dedicated browser without a visible window. Do not reuse an unrelated Chrome profile. If the account disconnects, relink from the local dashboard.

### Linear

Set `LINEAR_WORKSPACE` to the slug from your Linear URL, `LINEAR_TEAM_KEY` to your team key, `LINEAR_TEAM_ID` to the actual team UUID, `LINEAR_PROJECT_NAME` and `LINEAR_PROJECT_ID` to the actual project. All issue data is constrained to the configured project.

- `LINEAR_BACKEND=direct`: run `node scripts/linear-connect.js` and approve your own organization's access in the browser. Then run `node src/cli.js linear-check YOUR-123` using a real issue in that project. No issue is created by the check.
- Alternatively configure `LINEAR_BACKEND=graphql` (or leave the backend blank) and your own `LINEAR_API_KEY` with the minimum permissions you need. The optional older `mcp` backend can read issues via a separately configured Claude connection, but does not support automatic status polling.

Set `STATUS_GROUP_ID` to an authorized group and enable status posts only when you are ready for messages. Status alerts contain issue ID, old and new status, assignee name or safe handle, and the issue link. The first poll establishes a baseline, not a flood of historical alerts. The polling schedule is adjustable.

### GitHub

Create a fine-grained PAT restricted to the repository you intend to use. Give it read-only metadata, pull request and Actions permissions as required. Set `GITHUB_REPOSITORY=owner/repository`, `GITHUB_ACTIONS_TOKEN`, `GITHUB_OWNER_LOGIN`, and `PR_GROUP_ID`. Add the optional `GITHUB_WA_MAP` mapping of GitHub username to authorized WhatsApp contact. Enable only the desired GitHub features in Settings. Mentions are not trusted unless they resolve to group participants. Use repository notifications independently of AI replies; no Claude call is needed for each PR alert.

### Optional read-only diagnosis

Enable diagnosis only for designated DMs or groups with permission to see project information. Use a separate local clone of your own source repo and set `TRIAGE_REPO_PATH`, `TRIAGE_REF` to a full committed ref (for example `refs/remotes/origin/main`), `TRIAGE_MODEL`, and diagnosis allowlists. Refresh that clone yourself when you want current source. The assistant does not modify or execute source files.

- MongoDB: use a dedicated database user with only read privileges on one database. Configure `LIVE_USAGE_ENABLED`, `LIVE_USAGE_MONGO_URI`, `LIVE_USAGE_DB_NAME` and allowed chats. The broker checks effective privileges, restricts operations and masks credentials.
- R2: use credentials limited to object read/list in one configured bucket, never object write or delete. Enable only if needed. Some file formats are unsupported.
- GitHub Actions: read-only, repository scoped.
- Production logs: optional restricted SSH forced-command reader. The scripts in `deploy/log-access/` are for an administrator to review and install manually on a Linux host for a single journald tag. Do not use a general shell/SSH login. Pin the host key, use a separate read-only key, and run the verification script before enabling it.
- The `COMPAT_*` credit, AI-turn snapshot and attachment helpers assume particular MongoDB document schemas; leave them disabled unless your own application matches those schemas. Ordinary diagnosis can still use bounded generic reads.
- Voice: set `VOICE_ENABLED`, `FFMPEG_PATH`, `WHISPER_PATH`, `WHISPER_MODEL_PATH`. Model quality and CPU/GPU performance vary.
- Optional public documentation web research is restricted and never needs your private DB or logs.

The model is not given database write credentials or an unrestricted SSH shell. The read brokers have time, query, output and attachment limits. Authorized chat recipients can receive derived diagnostic information; select them carefully. Claude sees evidence needed for a reply, including allowed conversation text and evidence from enabled sources. Local state and credentials remain in the installation data directory; standard service providers receive only data needed for their own requests.

## Service control

```bash
npm start              # foreground, Ctrl-C to stop
npm run status
npm run health
npm run disable-all   # emergency stop for delivery switches
npm test              # offline regression tests
```

For unattended operation use your operating system's user-service manager. A launchd template is in `launchd/`. For Linux, use the example in [docs/background-service.md](docs/background-service.md). Do not run the assistant as root. A second installation needs a separate data directory, port and service label. When switching to a different workspace, repository, database, or other scoped source, use a new empty data directory. The app refuses to reuse bound state across different sources. Start manually and verify health before enabling autostart.

## Troubleshooting

- **Nothing is sent:** check WhatsApp Ready, correct group/DM allowlists, dry-run, disabled-legacy flag and delivery switches. Check the dashboard outbox/errors before resending.
- **Claude unavailable:** check expected sign-in, model availability and daily limits with the doctor/Settings. Uncertain replies fall back rather than claiming facts.
- **Linear unavailable:** check workspace/team/project UUIDs and direct sign-in or API key; run the read-only check.
- **No PR or status alerts on startup:** first poll records a baseline. Check current poll status, established group mapping and switches.
- **Dashboard unavailable:** make sure a service is running and port is unused; dashboard is deliberately bound to loopback.

For optional GitHub Actions CI, review `docs/ci.yml.example` and copy it to `.github/workflows/ci.yml` using an account authorized to manage workflows. It tests macOS and Linux with Node 22/24; no secrets or real accounts are needed. The template is not an active workflow by default.

This code has no bundled account, credentials, live customer data or private company repository. Use only your own permitted integrations.

## License

GNU Affero General Public License v3.0 (AGPL-3.0-only). See [LICENSE](LICENSE).
