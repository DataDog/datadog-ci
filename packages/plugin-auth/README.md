# Authentication

Authenticate `datadog-ci` with Datadog OAuth.

```bash
datadog-ci auth login [command-scope] [--site datadoghq.com] [--scope additional_scope] [--browser|--no-browser] [--callback-port 8000]
datadog-ci auth status [command-scope]
```

The command opens a browser when possible. In cloud shells and headless terminals it prints the authorization URL and asks you to paste the final `http://127.0.0.1` redirect URL. Credentials are stored in the operating system keychain when available. Otherwise, for example in the standalone binary or in a container, they are stored in a configuration file that only your user can read.

Commands that call Datadog API endpoints use the saved session as an access token when no access token or application key is set.

By default, `auth login` requests the OAuth scopes needed by every command that accepts the session. Pass a command scope, such as `datadog-ci auth login synthetics`, to request only the scopes of its commands. Repeat `--scope` to request additional scopes.

`auth status` prints the site, scopes, and expiration of the saved session, and exits with an error when there is none. Pass a command scope, such as `datadog-ci auth status synthetics`, to also check that the session has every scope its commands need. The site resolves from `--site`, `DATADOG_SITE`, or `DD_SITE`, and defaults to `datadoghq.com`.

With npm, this plugin is installed on demand. Its keychain binding (`@napi-rs/keyring`) is a native dependency that npm installs next to the plugin for your platform; it is not bundled, so the standalone binary always uses the configuration file.
