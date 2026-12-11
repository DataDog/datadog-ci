# tag command

Tag CI Visibility pipeline and job spans.

## Usage

```bash
datadog-ci tag [--no-fail] [--no-retry] [--level <levels>] [--tags]
```

For example:

```bash
datadog-ci tag --level job --tags "go.version:`go version`"
```

- `--level` is a comma-separated list of `{pipeline,job,stage,step}`. It determines in what span(s) the tags will be added.

  If `pipeline` is selected then the tags will be added to the pipeline trace span. If `job` is selected it will be added
  to the span for the currently running job. If `stage` is selected it will be added to the span for the currently
  running stage. If `step` is selected it will be added to the span for the currently running step.

  Pass a comma-separated list to add the same tags to multiple levels at once, e.g. `--level pipeline,job`.
  This is useful for tags that apply at every level (e.g. `team`, which does not propagate between spans) or that should 
  "flow down" to a few levels (e.g. `job_maintainer` on `--level job,step`). If any level fails the command exits non-zero (unless `--no-fail` is set),
  and the spans that did succeed remain tagged.

  ```bash
  datadog-ci tag --level pipeline,job --tags team:backend
  ```
- `--no-fail` (default: `false`) will prevent the tag command from failing if there are issues submitting the data.
- `--no-retry` sends at most one request per level. By default, the command retries transient failures up to five times.
- `--tags` is an array of key value pairs of the shape `key:value`. This will be the tags added to the pipeline or job span.
  The resulting dictionary will be merged with whatever is in the `DD_TAGS` environment variable and in the `--tags-file` argument.
- `--tags-file` is a file path to a JSON file that contains the tags in the form:
  ```json
  {
    "key1": "value1",
    "key2": "value2"
  }
  ```
  The JSON should be flat (without nested objects or arrays) and the keys and values should be strings.
  The resulting dictionary is merged with whatever is in the `DD_TAGS` environment variable and in the `--tags` argument.
- `--silent` (default: `false`) prevents the tag command from writing to stdout and stderr.
- `--dry-run` (default: `false`): runs the command without sending a request. All other checks are performed.

If a `key` is present in multiple sources, the order of precedence is:
1. Environment variable `DD_TAGS`
2. `--tags` argument
3. `--tags-file` argument

For example: if we define `key:foo` in the argument `--tags` and `key:bar` in the environment variable `DD_TAGS`, the value sent to Datadog is `key:bar` since `DD_TAGS` takes precedence.

### Environment variables

- `DD_API_KEY` (**required**): API key used to authenticate the requests.
- `DD_TAGS`: set tags applied to the pipeline or job span. The format must be `key1:value1,key2:value2`.
- `DD_SITE`: choose your Datadog site, e.g. datadoghq.com or datadoghq.eu.

### Supported providers

The tag command only works for the following CI providers: Buildkite, CircleCI, GitHub, GitLab, Azure Pipelines and Jenkins. If used in
any other provider it will fail.

#### GitHub Actions matrix jobs

When running `datadog-ci tag --level job` on GitHub Actions, matrix jobs are automatically tagged with:

- `ci.job.group`: YAML job-ID path derived from `ACTIONS_ORCHESTRATION_ID` (falling back to `system.github.job` from runner diagnostic logs)
- `ci.job.parallel.type`: `matrix`
- `ci.job.parallel.node.index`: 1-based leg index (when runner diagnostic logs are readable)
- `ci.job.parallel.node.total`: total leg count (when runner diagnostic logs are readable)

For `container:` jobs where runner diagnostic logs are not mounted, set `JOB_CHECK_RUN_ID: ${{ job.check_run_id }}` (and `DD_GITHUB_JOB_NAME` when needed for display-name correlation) in `env:` so tags correlate to the job (`ci.job.group` and `ci.job.parallel.type` are still derived from `ACTIONS_ORCHESTRATION_ID`). Any explicit value passed via `--tags`, `DD_TAGS`, or `--tags-file` overrides the corresponding auto-derived tag (for example, `--tags ci.job.parallel.type:shard`). Non-matrix jobs receive no parallelization tags.

### End-to-end testing process

To verify this command works as expected, you can tag a mock pipeline and validate the command returns 0:

```bash
export DD_API_KEY='<API key>'
export BUILDKITE=true
export BUILDKITE_BUILD_ID=uuid

yarn launch tag --level pipeline --tags foo:bar
```

Successful output should look like this:

```bash
Tags sent
```

## Further reading

Additional helpful documentation, links, and articles:

- [Learn about Adding Custom Tags and Measures to Pipeline Traces][1]

[1]: https://docs.datadoghq.com/continuous_integration/pipelines/custom_tags_and_measures/
