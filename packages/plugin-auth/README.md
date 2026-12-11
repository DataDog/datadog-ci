# Authentication

Authenticate `datadog-ci` with Datadog OAuth.

```bash
datadog-ci auth login [--site datadoghq.com] [--scope additional_scope] [--browser|--no-browser] [--callback-port 8000]
```

The command opens a browser when possible. In cloud shells and headless terminals it prints the authorization URL and asks you to paste the final `http://127.0.0.1` redirect URL. Credentials are stored in the operating system keychain when available. Otherwise, for example in the standalone binary or in a container, they are stored in a configuration file that only your user can read.

By default, the Synthetics scopes (`synthetics_read`, `synthetics_write`, `synthetics_private_location_read`) are requested. Repeat `--scope` to request additional scopes. The site resolves from `--site`, `DATADOG_SITE`, or `DD_SITE`, and defaults to `datadoghq.com`.

With npm, this plugin is installed on demand. Its keychain binding (`@napi-rs/keyring`) is a native dependency that npm installs next to the plugin for your platform; it is not bundled, so the standalone binary always uses the configuration file.
