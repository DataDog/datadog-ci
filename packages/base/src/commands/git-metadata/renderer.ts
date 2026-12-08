import chalk from 'chalk'

import {ICONS} from '../../helpers/formatting'

export const renderConfigurationError = (error: Error) => `${ICONS.FAILED} Configuration error: ${error}.`

export const renderFailedUpload = (errorMessage: string) => `${ICONS.FAILED} Failed upload: ${errorMessage}`

export const renderSuccessfulCommand = (duration: number, dryRun: boolean) => {
  if (dryRun) {
    return chalk.green(`${ICONS.SUCCESS} [DRYRUN] Handled in ${duration} seconds.`)
  } else {
    return chalk.green(`${ICONS.SUCCESS} Uploaded in ${duration} seconds.`)
  }
}

export const renderDryRunWarning = () => `${ICONS.WARNING} DRY-RUN MODE ENABLED. WILL NOT UPLOAD`
