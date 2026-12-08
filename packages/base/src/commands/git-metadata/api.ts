import {getDatadogSite} from '../../helpers/api'

export const datadogSite = getDatadogSite()

export const apiHost = 'api.' + datadogSite
