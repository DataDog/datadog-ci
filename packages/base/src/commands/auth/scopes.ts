/**
 * OAuth scopes requested by `datadog-ci auth login`, for each datadog-ci command scope that accepts the session.
 *
 * Keep this in sync with the endpoints called by those commands: a missing scope makes the API reject the request.
 */
export const OAUTH_SCOPES_BY_COMMAND_SCOPE = {
  // `deployment gate` (/api/v2/deployments/gates/evaluation) and `deployment correlate-image`.
  deployment: ['cd_visibility_read', 'deployment_gates_evaluate'],
  // `gate evaluate` (/api/v2/quality-gates/evaluate).
  gate: ['quality_gates_evaluations_read'],
  // `sbom upload` (/api/v2/static-analysis-sca/dependencies).
  sbom: ['code_analysis_read'],
  // `synthetics run-tests`, `deploy-tests`, `import-tests`, and `upload-application`: read and trigger tests,
  // read the default settings, and use private locations.
  synthetics: [
    'synthetics_default_settings_read',
    'synthetics_private_location_read',
    'synthetics_read',
    'synthetics_write',
  ],
} as const satisfies Record<string, readonly string[]>

export type OAuthCommandScope = keyof typeof OAUTH_SCOPES_BY_COMMAND_SCOPE

export const OAUTH_COMMAND_SCOPES = Object.keys(OAUTH_SCOPES_BY_COMMAND_SCOPE).sort() as OAuthCommandScope[]

/** The OAuth scopes needed by the commands of `commandScope`, or by all of them when it is omitted. */
export const getOAuthScopes = (commandScope?: OAuthCommandScope): string[] => {
  const scopes = commandScope
    ? OAUTH_SCOPES_BY_COMMAND_SCOPE[commandScope]
    : Object.values(OAUTH_SCOPES_BY_COMMAND_SCOPE).flat()

  return [...new Set<string>(scopes)].sort()
}
