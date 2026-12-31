# Security

Keep the dashboard on loopback, run as an unprivileged user, and protect the installation data directory. Never publish .env, browser authentication/session data, dashboard tokens, private database copies or third-party API keys.

Start in dry-run and grant data access only to approved chats. Use narrowly scoped, read-only credentials for diagnosis and GitHub; Linear issue creation and WhatsApp sending have their own explicit switches and allowlists. If a credential is exposed, revoke it from its provider and rotate it before reconnecting.

If you find a vulnerability, use a private vulnerability report to the repository maintainers where available. Do not include real WhatsApp chats, credentials, contact details, or tenant records in a public issue. Include a synthetic reproduction and the version or commit.
