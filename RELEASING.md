# Release Process

To release a new version of `datadog-ci`:

1. Create a new branch for the version upgrade.
2. Run `yarn version:all <major|minor|patch>`.
3. Commit the change `vX.X.X` and tag it with `git tag -m vX.X.X vX.X.X`.
   - You may refer to [Semantic Versioning](https://semver.org/#summary) to determine what level to increment.
4. Push the branch along with the tag using `git push --tags`, and create a PR.
   - Find and open the workflow run corresponding to your tag [in this list](https://github.com/DataDog/datadog-ci/actions/workflows/publish-release.yml).
   - Copy the release notes from the draft release, and paste them in the description of your PR. This ensures the feature PRs have a link to your release PR.
   - Add the `release` label to your PR.
   - See this [example PR](https://github.com/DataDog/datadog-ci/pull/1215).
5. Request an approval from a datadog-ci admin.
   - If a `oidc-setup-required ⚠️` label is added to your PR, ask an admin for assistance.
6. Wait for your PR to be approved.
   - Once approved, retry the `pre-approval-checks` job.
7. The `npm-publish` job should now be waiting for an approval from a datadog-ci admin.
   - Ask for approval and wait for it and its downstream jobs to succeed.
   - The job publishes the base package and plugins first, then polls the public NPM registry for their exact versions in both full and installation metadata before publishing `datadog-ci`.
   - The availability check retries up to 40 times, waiting 15 seconds between attempts, with a 20-minute step timeout. If it fails, `datadog-ci` is not published. Check the logs for unavailable packages and retry the failed job once NPM has caught up; already published packages are skipped.
   - This checks the registry cache reached by the release runner; it cannot guarantee that every regional cache has refreshed.
8. Once all jobs are successful, merge the PR **with the "Create a merge commit" strategy**.
   - The "Create a merge commit" strategy is required for the GitHub Release to point to an existing commit once the PR is merged.
9. Go to the draft GitHub Release, and publish it as **latest**.
   - There should be 7 binaries available in the release's assets, along with a checksums.txt.
10. **Important**: Finally, release the Docker image from GitLab.
    - Go to the [**GitLab** pipelines](https://gitlab.ddbuild.io/DataDog/datadog-ci/-/pipelines?scope=all&status=manual)
    - Find the pipeline for your tag, and start the `build` stage to run the Docker image build jobs.
    - Make sure all the jobs and downstream jobs succeed.

Thanks for creating a release! 🎉

## Overwriting a release candidate

Some PRs were just merged and you want to release them, but you already started the release process? Follow these instructions.

> [!IMPORTANT]
> If you went through this section, please notify the reviewer so they can ensure everything is correct.

To overwrite a release candidate:

- Cancel the ["Publish package on NPM" workflow](https://github.com/DataDog/datadog-ci/actions/workflows/publish-release.yml) to make sure we don't approve it by mistake.
- Remove the [draft GitHub Release here](https://github.com/DataDog/datadog-ci/releases).
- Force push your PR:
  - Rebase your PR with `git rebase master` (make sure you pulled `master`).
  - Looking at `git log`, your `vX.X.X` bump commit should now be right _after_ the latest commit on `master`.
  - Overwrite the tag to point to your new commit with `git tag --force vX.X.X`.
  - Force push with `git push --force` and `git push --tags --force`.
- Update your PR description with the new release notes.
- Continue the release process as usual.
