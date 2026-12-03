# JVM Mappings

Upload a JVM (R8 or ProGuard) mapping file to Datadog, keyed by a build ID. Datadog uses it to deobfuscate Java and Kotlin frames in errors from Android apps that aren't built with the Datadog Android Gradle plugin, such as .NET MAUI apps.

Apps built with Gradle should keep using the [Datadog Android Gradle plugin][3], which uploads mapping files for you.

## Setup

You need to set the `DATADOG_API_KEY` environment variable, or add it to your `datadog-ci.json` file with the `apiKey` field.

Additional environment variables available:

| Environment Variable | Description                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `DATADOG_API_KEY`    | (Required) The API key used to authenticate the requests.                                                          |
| `DD_SITE`            | The Datadog site to upload the symbols to, such as `datadoghq.com` or `datadoghq.eu`. Defaults to `datadoghq.com`. |

## Commands

### `upload`

Use the `upload` command to upload the mapping file of a build of your app.

```bash
datadog-ci jvm-mappings upload <mapping-file> --build-id-file <path> --service-name <service> --version <version>
```

- `<mapping-file>` (required): the mapping file the build produced, for example `mapping.txt`.
- Build ID (required): the ID the app ships in its `assets/datadog.buildId` file. Pass exactly one of `--build-id` or `--build-id-file`. See [Build ID](#build-id).

| Parameter             | Condition | Description                                                                                                                          |
| --------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `--build-id`          | Required¹ | The build ID of the app, as a UUID (for example, `01234567-89ab-cdef-0123-456789abcdef`).                                            |
| `--build-id-file`     | Required¹ | A file holding the build ID of the app, such as the `datadog.buildId` file it ships.                                                 |
| `--service-name`      | Required  | The service name of the app.                                                                                                         |
| `--version`           | Required  | The version of the app.                                                                                                              |
| `--variant`           | Optional  | The variant (flavor) of the app. Defaults to none.                                                                                   |
| `--dry-run`           | Optional  | Runs the command without the final upload step. All other checks are performed. Defaults to `false`.                                 |
| `--repository-url`    | Optional  | Overrides the remote repository URL used for Git metadata, instead of the one derived from the local `.git` directory.               |
| `--disable-git`       | Optional  | Disables the collection of Git metadata (repository URL, commit hash) for the uploaded file. Defaults to `false`.                    |
| `--config`            | Optional  | Path to a `datadog-ci.json` config file, as described in [Configuration][1]. Defaults to `datadog-ci.json` in the current directory. |
| `--fips`              | Optional  | Enables FIPS mode. See [FIPS support][2].                                                                                            |
| `--fips-ignore-error` | Optional  | Ignores errors related to FIPS mode. See [FIPS support][2].                                                                          |

¹ Exactly one of `--build-id` and `--build-id-file` is required.

#### Build ID

- The Datadog Android SDK sends the build ID with every event. When an event has one, Datadog uses only the build ID to find the mapping file.
- The build ID is sent exactly as it appears in the app, apart from surrounding whitespace. Datadog compares build IDs as text, so an ID in a different case doesn't match.
- Datadog keeps one mapping file per build ID, service, version, and variant. Later uploads with the same values are ignored, even though the command reports them as uploaded. Ship a new build ID with each build of the app.
- To fix a mapping file uploaded with the wrong service, version, or variant, delete it before you upload the corrected file. Otherwise, Datadog keeps both files for the same build ID and can use either one.
- Upload the mapping file before you release the app. Errors that arrive before the mapping file is available are grouped in Error Tracking with obfuscated frames.
- The build ID must not contain a byte order mark (BOM) anywhere, including at the start or end. The Datadog Android SDK keeps a BOM as part of the ID, so the command rejects any build ID or file that contains one.

**Note**: The command exits with `0` even when the upload fails. Check the summary line in the output to confirm the upload succeeded.

[1]: https://github.com/DataDog/datadog-ci#configuration
[2]: https://github.com/DataDog/datadog-ci#fips-support
[3]: https://github.com/DataDog/dd-sdk-android-gradle-plugin
