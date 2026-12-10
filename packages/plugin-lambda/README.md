You can use the CLI to instrument your AWS Lambda functions with Datadog. The CLI enables instrumentation by modifying existing Lambda functions' configuration and hence does *not* require redeployment. It is the quickest way to get started with Datadog serverless monitoring.

You can also add the command to your CI/CD pipelines to enable instrumentation for *all* your serverless applications. Run the command *after* your normal serverless application deployment, so that changes made by the Datadog CLI command do not get overridden.

## Installation

To instrument your Lambda functions using the `datadog-ci lambda instrument` command, follow the instructions for a specific runtime listed below:

- [.NET](https://docs.datadoghq.com/serverless/installation/dotnet/?tab=datadogcli)
- [Go](https://docs.datadoghq.com/serverless/installation/go/?tab=datadogcli)
- [Java](https://docs.datadoghq.com/serverless/installation/java/?tab=datadogcli)
- [Node.js](https://docs.datadoghq.com/serverless/installation/nodejs/?tab=datadogcli)
- [Python](https://docs.datadoghq.com/serverless/installation/python/?tab=datadogcli)
- [Ruby](https://docs.datadoghq.com/serverless/installation/ruby/?tab=datadogcli)

## Commands

### `instrument`

Run `datadog-ci lambda instrument` to apply Datadog instrumentation to a Lambda. This command adds the Datadog Lambda Library and/or the Datadog Lambda Extension as Lambda Layers to the instrumented Lambda functions and modifies their configurations.

```bash
# Instrument multiple functions specified by names
datadog-ci lambda instrument -f <function-name> -f <another-function-name> -r us-east-1 -v 81 -e 49

# Instrument multiple functions specified by full ARNs
datadog-ci lambda instrument -f <lambda-arn> -f <another-lambda-arn> -f <a-third-lambda-arn> -v 81 -e 49

# Instrument function(s) in interactive mode
datadog-ci lambda instrument -i

# Instrument multiple functions that match a regex pattern
datadog-ci lambda instrument --functions-regex <valid-regex-pattern> -r us-east-1 -v 81 -e 49

# Dry run of all updates
datadog-ci lambda instrument -f <function-name> -f <another-function-name> -r us-east-1 -v 81 -e 49 --dry-run
```

**Note**: The Datadog Lambda Extension and tracer add memory overhead (about 70 MB for Python). If `instrument` adds the Datadog library layer or extension to a function with less than 256 MB of memory, it prints a `lambda_low_memory` warning but still instruments the function. The warning also appears in dry-run and interactive modes. Functions that already have these layers, and runs with `--layerVersion none --extensionVersion none`, don't get the warning. To silence the warning, increase the function's memory to at least 256 MB, pass `--suppress-low-memory-warning`, or set `"suppressLowMemoryWarning": true` in the configuration file.

### `uninstrument`

Run `datadog-ci lambda uninstrument` to revert Datadog instrumentation in a Lambda. This command automatically removes the Datadog configuration, such as the Datadog Lambda Library and the Datadog Lambda Extension layers, as well as other configurations applied by the datadog-ci.

```bash
# Uninstrument multiple functions specified by names
datadog-ci lambda uninstrument -f <function-name> -f <another-function-name> -r us-east-1

# Uninstrument function(s) in interactive mode
datadog-ci lambda uninstrument -i

# Uninstrument multiple functions that match a regex pattern
datadog-ci lambda uninstrument --functions-regex <valid-regex-pattern> -r us-east-1

# Dry run of all updates
datadog-ci lambda uninstrument -f <function-name> -f <another-function-name> -r us-east-1 --dry-run
```

See the configuration section for additional settings.

### `cloudwatch`

Run `datadog-ci lambda cloudwatch` to enable or disable CloudWatch Logs for Lambda functions by attaching or removing a deny policy on the function's IAM role.

**Note:** If you have multiple Lambda functions which share the same log group and execution role, disabling CloudWatch logs for one of the functions will affect the other functions using the execution role and log group. If you would only like to disable only a subset, consider using one log group per function.

```bash
# Disable CloudWatch Logs for functions specified by names
datadog-ci lambda cloudwatch disable -f <function-name> -f <another-function-name> -r us-east-1

# Re-enable CloudWatch Logs for functions specified by ARNs
datadog-ci lambda cloudwatch enable -f <lambda-arn> -f <another-lambda-arn>

# Disable CloudWatch Logs for functions matching a regex pattern
datadog-ci lambda cloudwatch disable --functions-regex <valid-regex-pattern> -r us-east-1

# Dry run of all updates
datadog-ci lambda cloudwatch disable -f <function-name> -r us-east-1 --dry-run
```

#### Arguments

<!-- BEGIN_USAGE:cloudwatch -->
| Argument | Shorthand | Description | Default |
| -------- | --------- | ----------- | ------- |
| `<action>` |  | One of "disable" or "enable" |  |
| `--config` |  | Path to the configuration file |  |
| `--dry` or `--dry-run` | `-d` | Preview the changes from running the command | `false` |
| `--function` | `-f` | The ARN of the Lambda function, or the name of the Lambda function (`--region` must be defined) |  |
| `--profile` |  | Specify the AWS named profile credentials to use. Learn more about AWS named profiles here: https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-profiles.html#using-profiles |  |
| `--functions-regex` or `--functionsRegex` |  | A regex pattern to match with the Lambda function name |  |
| `--region` | `-r` | Default region to use, when `--function` is specified by the function name instead of the ARN |  |
<!-- END_USAGE:cloudwatch -->

## Configuration

### AWS Credentials

You must have valid [AWS credentials][1] configured with access to the Lambda and CloudWatch services where you are running any `datadog-ci lambda` command.

### Environment variables

You must expose these environment variables in the environment where you are running `datadog-ci lambda instrument`:

| Environment Variable         | Description                                                                                                                                                                                                                                                                                                                                          | Example                                                            |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `DATADOG_API_KEY`            | Datadog API Key. Sets the `DD_API_KEY` environment variable on your Lambda function configuration. For more information about getting a Datadog API key, see the [API key documentation][5].                                                                                                                                                         | `export DATADOG_API_KEY=<API_KEY>`                                 |
| `DATADOG_API_KEY_SECRET_ARN` | The ARN of the secret storing the Datadog API key in AWS Secrets Manager. Sets the `DD_API_KEY_SECRET_ARN` on your Lambda function configuration. Notes: `DD_API_KEY_SECRET_ARN` is ignored when `DD_KMS_API_KEY` is set. Add the `secretsmanager:GetSecretValue` permission to the Lambda execution role.                                           | `export DATADOG_API_KEY_SECRET_ARN=<SECRETS_MANAGER_RESOURCE_ARN>` |
| `DATADOG_API_KEY_SSM_ARN`    | The ARN of the parameter storing the Datadog API key in AWS Systems Manager Parameter Store. Sets the `DD_API_KEY_SSM_ARN` on your Lambda function configuration. Notes: `DD_API_KEY_SSM_ARN` is ignored when `DD_KMS_API_KEY` or `DD_API_KEY_SECRET_ARN` is set. Add the `ssm:GetParameter` permission to the Lambda execution role.                  | `export DATADOG_API_KEY_SSM_ARN=<SSM_PARAMETER_ARN>`               |
| `DATADOG_KMS_API_KEY`        | Datadog API Key encrypted using KMS. Sets the `DD_KMS_API_KEY` environment variable on your Lambda function configuration. Note: `DD_API_KEY` is ignored when `DD_KMS_API_KEY` is set.                                                                                                                                                               | `export DATADOG_KMS_API_KEY=<KMS_ENCRYPTED_API_KEY>`               |
| `DATADOG_SITE`               | Set which Datadog site to send data. Only needed when using the Datadog Lambda Extension. Possible values are  `datadoghq.com` , `datadoghq.eu` , `us3.datadoghq.com`, `us5.datadoghq.com`, `ap1.datadoghq.com`, `ap2.datadoghq.com`, `uk1.datadoghq.com`, `ddog-gov.com`, and `us2.ddog-gov.com`. The default is `datadoghq.com`. Sets the `DD_SITE` environment variable on your Lambda function configurations. | `export DATADOG_SITE="datadoghq.com"`                              |


### Arguments

Configuration can be done using command-line arguments or a JSON configuration file (see the next section).

#### `instrument`
You can pass the following arguments to `instrument` to specify its behavior. These arguments will override the values set in the configuration file, if any.

<!-- BEGIN_USAGE:instrument -->
| Argument | Shorthand | Description | Default |
| -------- | --------- | ----------- | ------- |
| `--apm-flush-deadline` |  | Used to determine when to submit spans before a timeout occurs, in milliseconds. When the remaining time in an AWS Lambda invocation is less than the value set, the tracer attempts to submit the current active spans and all finished spans. Supported for NodeJS and Python. | `100` |
| `--appsec` |  | Enable Application Security Monitoring for the Lambda function. | `false` |
| `--capture-lambda-payload` or `--captureLambdaPayload` |  | Whether to capture and store the payload and response of a lambda invocation. | `false` |
| `--config` |  | Path to the configuration file |  |
| `--dry` or `--dry-run` | `-d` | Preview changes running command would apply | `false` |
| `--env` |  | Use --env to separate out your staging, development, and production environments. Learn more about the env tag here: https://docs.datadoghq.com/serverless/troubleshooting/serverless_tagging/#the-env-tag |  |
| `--extension-version` or `--extensionVersion` | `-e` | Version of the Datadog Lambda Extension layer to apply. Setting this to 'latest' will use version 105. When using the extension, make sure to export DATADOG_API_KEY (or if encrypted, DATADOG_KMS_API_KEY or DATADOG_API_KEY_SECRET_ARN) in your environment as well. Mutually exclusive with the forwarder. Set to 'none' to explicitly disable adding the extension layer. Learn more about the Lambda Extension here: https://docs.datadoghq.com/serverless/libraries_integrations/extension | `latest` |
| `--extra-tags` or `--extraTags` |  | Add custom tags to your Lambda function in Datadog. Must be a list of <key>:<value> separated by commas such as: layer:api,team:intake |  |
| `--flush-metrics-to-logs` or `--flushMetricsToLogs` |  | Whether to send metrics via the Datadog Forwarder asynchronously (https://docs.datadoghq.com/serverless/custom_metrics?tab=python#enabling-asynchronous-custom-metrics). If you disable this parameter, it's required to export DATADOG_API_KEY (or if encrypted, DATADOG_KMS_API_KEY or DATADOG_API_KEY_SECRET_ARN). | `true` |
| `--forwarder` |  | The ARN of the datadog forwarder (https://docs.datadoghq.com/logs/guide/forwarder/) to attach this function's LogGroup to |  |
| `--function` | `-f` | The ARN of the Lambda function to be instrumented, or the name of the Lambda function (--region must be defined) |  |
| `--interactive` | `-i` | Allows the user to interactively choose how their function gets instrumented. There is no need to provide any other flags if you choose to use interactive mode since you will be prompted for the information instead | `false` |
| `--layer-version` or `--layerVersion` | `-v` | Version of the Datadog Lambda Library layer to apply. Setting this to 'latest' will use one of the following versions based on your runtime: dotnet - 28, java - 31, node - 144, python - 131, ruby - 31. Setting to 'none' will disable adding the language layer. | `latest` |
| `--logging` |  | Whether to collect logs using the Lambda Extension. | `true` |
| `--log-level` or `--logLevel` |  | Set to debug to see additional output from the Datadog Lambda Library and/or Lambda Extension for troubleshooting purposes |  |
| `--merge-xray-traces` or `--mergeXrayTraces` |  | Whether to join dd-trace traces to AWS X-Ray traces. Useful for tracing API Gateway spans. | `false` |
| `--profile` |  | Specify the AWS named profile credentials to use to instrument. Learn more about AWS named profiles here: https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-profiles.html#using-profiles |  |
| `--functions-regex` or `--functionsRegex` |  | A regex pattern to match with the Lambda function name |  |
| `--region` | `-r` | Default region to use, when --function is specified by the function name instead of the ARN |  |
| `--service` |  | Use --service to group related functions belonging to similar workloads. Learn more about the service tag here: https://docs.datadoghq.com/serverless/troubleshooting/serverless_tagging/#the-service-tag |  |
| `--suppress-low-memory-warning` |  | Suppress the warning printed when instrumenting a Lambda function with less than 256 MB of memory. The Datadog Lambda Extension and tracer add memory overhead, which can cause out-of-memory errors and timeouts on low-memory functions. | `false` |
| `--source-code-integration` or `--sourceCodeIntegration` | `-s` | Whether to enable Datadog Source Code Integration (https://docs.datadoghq.com/integrations/guide/source-code-integration). This will tag your lambda(s) with the Git repository URL and the latest commit hash of the current local directory. Note: Git repository must not be ahead of remote, and must not be dirty. | `true` |
| `--upload-git-metadata` or `--uploadGitMetadata` | `-u` | Whether to enable Git metadata uploading, as a part of source code integration. Git metadata uploading is only required if you don't have the Datadog Github Integration installed. | `true` |
| `--tracing` |  | Whether to enable dd-trace tracing on your Lambda. | `true` |
| `--version` |  | Add the --version tag to correlate spikes in latency, load or errors to new versions. Learn more about the version tag here: https://docs.datadoghq.com/serverless/troubleshooting/serverless_tagging/#the-version-tag |  |
| `--llmobs` |  | If specified, enables LLM Observability for the instrumented function(s) with the provided ML application name. | `false` |
| `--lambda-fips` |  | Enable FIPS support in the Lambda functions deployed using this tool. Note that for full FIPS compliance, a FIPS endpoint such as ddog-gov.com is required | `false` |
<!-- END_USAGE:instrument -->


#### `uninstrument`
The following arguments are passed to `uninstrument` to specify its behavior. These arguments will override the values set in the configuration file, if any.

Any other argument stated on the `instrument` table, but not below, will be ignored, this to allow you to uninstrument quicker, if needed.

<!-- BEGIN_USAGE:uninstrument -->
| Argument | Shorthand | Description | Default |
| -------- | --------- | ----------- | ------- |
| `--config` |  | Path to the configuration file |  |
| `--dry` or `--dry-run` | `-d` | Preview changes running command would apply | `false` |
| `--forwarder` |  | The ARN of the datadog forwarder (https://docs.datadoghq.com/logs/guide/forwarder/) to remove from this function |  |
| `--function` | `-f` | The ARN of the Lambda function to be uninstrumented, or the name of the Lambda function (--region must be defined) |  |
| `--interactive` | `-i` | Allows the user to interactively choose how their function gets uninstrumented. There is no need to provide any other flags if you choose to use interactive mode since you will be prompted for the information instead | `false` |
| `--profile` |  | Specify the AWS named profile credentials to use to uninstrument. Learn more about AWS named profiles here: https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-profiles.html#using-profiles |  |
| `--functions-regex` or `--functionsRegex` |  | A regex pattern to match with the Lambda function name to be uninstrumented |  |
| `--region` | `-r` | Default region to use, when --function is specified by the function name instead of the ARN |  |
<!-- END_USAGE:uninstrument -->

<br/>

### Configuration file

Instead of supplying arguments, you can create a configuration file in your project and simply run the `datadog-ci lambda {instrument|uninstrument} --config datadog-ci.json` command on each deployment. Specify the `datadog-ci.json` using the `--config` argument, and use this configuration file structure:

```json
{
    "lambda": {
        "layerVersion": 10,
        "extensionVersion": 8,
        "functions": ["arn:aws:lambda:us-east-1:000000000000:function:autoinstrument"],
        "region": "us-east-1",
        "tracing": true,
        "mergeXrayTraces": true,
        "captureLambdaPayload": true,
        "forwarder": "arn:aws:lambda:us-east-1:000000000000:function:datadog-forwarder",
        "logLevel": "debug",
        "service": "some-service",
        "version": "b17s47h3w1n",
        "profile": "my-credentials",
        "environment": "staging",
        "extraTags": "layer:api,team:intake",
        "suppressLowMemoryWarning": false
    }
}
```

## Troubleshooting Lambda Instrumentation

To troubleshoot issues you encounter with Datadog monitoring on your Lambda functions, run the `datadog-ci lambda flare` command in the root of your project directory. This command collects important data about the Lambda function, such as environment variables and the config file. These files will be submitted to Datadog support via a ticket matching the provided Zendesk case ID.

**Note**: This command works whether or not your Lambda functions were instrumented using `datadog-ci lambda instrument`.

**Examples**
```bash
# Collect and send files to Datadog support for a single function
datadog-ci lambda flare -f <function-arn> -c <case-id> -e <email-on-case-id>

# Include recent CloudWatch logs
datadog-ci lambda flare -f <function-name> -r <AWS region> -c <case-id> -e <email-on-case-id> --with-logs

# Dry run: collect data, but don't send to Datadog support
datadog-ci lambda flare -f <function-arn> -c <case-id> -e <email-on-case-id> --with-logs --dry-run
```

**Arguments**

<!-- BEGIN_USAGE:flare -->
| Argument | Shorthand | Description | Default |
| -------- | --------- | ----------- | ------- |
| `--dry` or `--dry-run` | `-d` | Preview collected data which would be sent to Datadog support | `false` |
| `--with-logs` |  | Collect recent CloudWatch logs for the specified function | `false` |
| `--function` | `-f` | The ARN of the Lambda function to gather data for, or the name of the Lambda function (--region must be defined) |  |
| `--region` | `-r` | Default region to use, when --function is specified by the function name instead of the ARN |  |
| `--case-id` | `-c` | The Datadog case ID to send the files to |  |
| `--email` | `-e` | The email associated with the specified case ID |  |
| `--start` |  | Only gather logs within the time range (--with-logs must be included). This argument is a number in milliseconds since Unix Epoch. Must be used with --end |  |
| `--end` |  | Only gather logs within the time range (--with-logs must be included). This argument is a number in milliseconds since Unix Epoch. Must be used with --start |  |
<!-- END_USAGE:flare -->

**Permissions**

To run this command, you must have the following IAM permissions:
- `lambda:GetFunction`
- `lambda:ListTags`
- `logs:DescribeLogStreams` (required if `--with-logs` is set)
- `logs:GetLogEvents` (required if `--with-logs` is set)

## Community

For product feedback and questions, join the `#serverless` channel in the [Datadog community on Slack](https://chat.datadoghq.com/).

[1]: https://docs.aws.amazon.com/sdk-for-javascript/v2/developer-guide/setting-credentials-node.html
[2]: https://github.com/DataDog/datadog-lambda-layer-js/releases
[3]: https://github.com/DataDog/datadog-lambda-layer-python/releases
[4]: https://docs.datadoghq.com/serverless/libraries_integrations/extension
[5]: https://docs.datadoghq.com/account_management/api-app-keys/#api-keys
[6]: https://docs.datadoghq.com/serverless/troubleshooting/serverless_tagging/#the-env-tag
[7]: https://docs.datadoghq.com/serverless/troubleshooting/serverless_tagging/#the-version-tag
[8]: https://docs.datadoghq.com/serverless/troubleshooting/serverless_tagging/#the-service-tag
[9]: https://docs.datadoghq.com/logs/guide/forwarder/
[10]: https://docs.datadoghq.com/serverless/custom_metrics?tab=python#enabling-asynchronous-custom-metrics
[11]: https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-profiles.html#using-profiles
[12]: https://docs.datadoghq.com/integrations/guide/source-code-integration

<!--
  This page is single-sourced:
  https://github.com/DataDog/documentation/blob/7007931530baf7da59310e7224a26dc9a71c53c5/local/bin/py/build/configurations/pull_config_preview.yaml#L301
-->
