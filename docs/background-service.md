# Background service (optional)

First complete the README, start in the foreground, and check health. Do not enable live sending merely because a service starts. The examples are for a single installation.

## macOS launchd
Use `launchd/assistant.plist.template`. Copy to a new file in `~/Library/LaunchAgents/` with a unique label. Replace `__NODE__` with the absolute Node executable from `command -v node` and `__PROJECT__` with the absolute installation path. Ensure that `data/` exists and is private. Validate with `plutil -lint` before using `launchctl bootstrap gui/$(id -u) <plist>`. Stop with `launchctl bootout gui/$(id -u)/<label>`. If you have another installation, use a unique label, port and data directory.

## Linux systemd user service
Create a file `~/.config/systemd/user/mithu.service` using actual absolute paths:

```ini
[Unit]
Description=Mithu personal assistant
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/absolute/path/to/mithu
ExecStart=/absolute/path/to/node /absolute/path/to/mithu/src/cli.js start
Restart=on-failure
RestartSec=15
UMask=0077

[Install]
WantedBy=default.target
```

Then `systemctl --user daemon-reload`, `systemctl --user start mithu`, and check `journalctl --user -u mithu`. Enable with `systemctl --user enable mithu` only after a successful manual test. Stop with `systemctl --user stop mithu` or disable with `systemctl --user disable --now mithu`. This is a user service, not a root service. The example has not been tested on a production Linux host.
