import { wireHTTP } from '#pikku/http'
import { learnerHealth } from '../functions/health.function.js'

wireHTTP({ route: '/api/health', method: 'get', auth: false, func: learnerHealth })
