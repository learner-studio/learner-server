import { wireHTTP } from '#pikku/http'
import { rpcCaller } from '../functions/rpc.function.js'

wireHTTP({ route: '/rpc/:rpcName', method: 'post', auth: false, func: rpcCaller })
