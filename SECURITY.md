# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's private vulnerability reporting instead: open the **Security** tab of this repository and choose **Report a vulnerability**.

## Scope and design notes

- SDK supervision stores decisions and tool data under DSHO_HOME. Keep this directory private and outside worker-writable locations. Local CLI access is trusted. The worker environment guard only prevents accidental self-approval.
- Review the actual arguments before granting one operation. Treat all worker text as untrusted. Sandbox presets can still permit reads and network traffic.

- dsh-cli starts DeepSeek Harness workers that can run shell commands. Their permissions come from your dsh configuration, not from dsh-cli.
- `dsho setup` copies MCP server definitions (which may contain API keys) from one dsh profile into another on the same machine. The target file is written with mode 0600 and the values are never printed.
- The DSH web UI cookie is cached in `~/.dsho/web-auth.json` with mode 0600. dsh-cli only talks to the configured local origin.
- dsh-cli sends no telemetry.
