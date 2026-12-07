import {timingSafeEqual} from 'crypto'
import {Socket} from 'net'
import {pipeline} from 'stream'

import type {Agent} from 'http'
import type {
  AuthContext,
  Connection as SSHConnection,
  ParsedKey,
  ServerChannel as SSHServerChannel,
  ServerConfig,
} from 'ssh2'
import type {Duplex} from 'stream'
import type {Config as MultiplexerConfig} from 'yamux-js'

import {Server as SSHServer} from 'ssh2'
import {Server as Multiplexer} from 'yamux-js'

import {isAllowedHost} from './allowed-domains'
import {generateOpenSSHKeys, parseSSHKey} from './crypto'
import {WebSocket} from './websocket'

/**
 * Use `DEBUG=synthetics:tunnel` to enable debug logs.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-unsafe-call
const debug = require('debug')('synthetics:tunnel') as (arg: string) => void
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-var-requires -- SW-1310
const SSH_CONSTANTS = require('ssh2/lib/protocol/constants')
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-var-requires -- SW-1310
const {KexInit} = require('ssh2/lib/protocol/kex')

export interface TunnelInfo {
  host: string
  id: string
  privateKey: string
}

export interface TunnelReporter {
  error(message: string): void
  log(message: string): void
  warn(message: string): void
}

export class Tunnel {
  private FORWARDING_TIMEOUT = 40000 as const

  private sshConfig: ServerConfig
  private privateKey: string
  private publicKey: ParsedKey

  /** Used to catch SIGINT only once. */
  private started = false
  /** Used to log "Successfully connected" only once. */
  private connected = false

  private ws: WebSocket
  private multiplexer?: Multiplexer
  private forwardedSockets: Set<Socket> = new Set()
  private blockedHosts: Set<string> = new Set()

  constructor(
    private url: string,
    private testIDs: string[],
    proxyAgent?: Agent,
    private reporter?: TunnelReporter,
    private allowedDomains: string[] = []
  ) {
    // Setup SSH
    const {privateKey: hostPrivateKey} = generateOpenSSHKeys()
    const parsedHostPrivateKey = parseSSHKey(hostPrivateKey)

    const {publicKey, privateKey} = generateOpenSSHKeys()
    this.publicKey = parseSSHKey(publicKey)
    this.privateKey = privateKey

    this.sshConfig = {
      algorithms: {
        serverHostKey: [parsedHostPrivateKey.type],
      },
      // Greatly increase highWaterMark (32kb -> 255kb) to avoid hanging with large requests
      highWaterMark: 255 * 1024,
      hostKeys: [hostPrivateKey],
    }

    this.ws = new WebSocket(this.url, proxyAgent)
  }

  /**
   * keepAlive will return a promise that tracks the state of the tunnel (and reject in case of error)
   */
  public async keepAlive(): Promise<void> {
    if (!this.ws) {
      throw new Error('No WebSocket connection')
    }

    return this.ws.keepAlive()
  }

  /**
   * start the tunnel:
   *   - get the pre-signed URL to connect to the tunnel service
   *   - Set up SSH
   *   - establish a WebSocket connection to the tunnel service
   */
  public async start(): Promise<TunnelInfo> {
    this.started = true
    process.addListener('SIGINT', this.handleSIGINT)

    this.reporter?.log(`Opening tunnel for ${this.testIDs.length} tests…`)
    if (this.allowedDomains.length > 0) {
      this.reporter?.log(`Tunnel connections are restricted to: ${this.allowedDomains.join(', ')}`)
    } else {
      this.reporter?.warn(
        'Tunnel connections are not restricted: tests can reach any host this machine can reach. Use `tunnelAllowedDomains` to restrict them.'
      )
    }
    this.reporter?.log('Generating encryption key, setting up SSH and opening WebSocket connection…')
    try {
      // Establish a WebSocket connection to the tunnel service
      await this.ws.connect()
      // @todo: in case of reconnect, add tunnel ID to WebSocket URL to re-use the same tunnel (in the tunnel service)

      const connectionInfo = await this.forwardWebSocketToSSH()

      return connectionInfo
    } catch (err) {
      this.reporter?.error('Tunnel setup failed, cleaning up and exiting…')
      await this.stop() // Clean up
      throw err
    }
  }

  /**
   * stop the tunnel
   */
  public async stop(): Promise<void> {
    this.connected = false
    this.forwardedSockets.forEach((socket) => {
      if (socket) {
        socket.destroy()
      }
    })

    await this.ws.close()

    if (this.started) {
      this.reporter?.log('Tunnel closed.')
      this.started = false
    }
  }

  // Authenticate SSH with key authentication - username should be the test ID
  private authenticateSSHConnection(ctx: AuthContext) {
    const allowedUsers = this.testIDs.map((testId) => Buffer.from(testId))
    // Ensure username is allowed
    const user = Buffer.from(ctx.username)
    if (!allowedUsers.some((allowedUser) => user.length === allowedUser.length && timingSafeEqual(user, allowedUser))) {
      return ctx.reject()
    }

    // Only allow key authentication
    if (ctx.method !== 'publickey') {
      return ctx.reject()
    }
    const allowedPubSSHKey = Buffer.from(this.publicKey.getPublicSSH())
    if (
      ctx.key.algo !== this.publicKey.type ||
      ctx.key.data.length !== allowedPubSSHKey.length ||
      !timingSafeEqual(ctx.key.data, allowedPubSSHKey) ||
      (ctx.signature && ctx.blob && !this.publicKey.verify(ctx.blob, ctx.signature))
    ) {
      // Invalid key authentication
      return ctx.reject()
    }

    // A connection without a signature is only to check for public key validity
    if (!ctx.signature) {
      return ctx.accept()
    }

    // Username is allowed and key authentication was successful
    if (!this.connected) {
      // Limit to one log per tunnel
      this.connected = true
      this.reporter?.log('Successfully connected')
    }
    ctx.accept()
  }

  private forwardProxiedPacketsFromSSH(client: SSHConnection) {
    client
      .on('session', (accept) => {
        accept().on('close', () => {
          client.end()
        })
      })
      .on('tcpip', (accept, reject, {destIP, destPort}) => {
        if (this.allowedDomains.length > 0 && !isAllowedHost(destIP, this.allowedDomains)) {
          if (!this.blockedHosts.has(destIP)) {
            this.blockedHosts.add(destIP)
            this.reporter?.warn(
              `Blocked connection to ${JSON.stringify(destIP)}: host is not in \`tunnelAllowedDomains\``
            )
          }

          return reject()
        }

        // Forward packets
        // See https://github.com/mscdex/ssh2/issues/479#issuecomment-250416559
        let src: SSHServerChannel
        const dest = new Socket()

        dest.setTimeout(this.FORWARDING_TIMEOUT)
        this.forwardedSockets.add(dest)

        dest.on('timeout', () => {
          debug(`Connection timeout (${destIP})`)
          if (src) {
            src.destroy()
          } else {
            reject()
          }
          this.forwardedSockets.delete(dest)
          dest.end()
          dest.destroy()
        })

        dest.on('connect', () => {
          src = accept()
          if (!src) {
            return dest.end()
          }

          pipeline([dest, src], () => this.forwardedSockets.delete(dest))
          pipeline([src, dest], () => this.forwardedSockets.delete(dest))

          src.on('close', () => {
            dest.end()
            dest.destroy()
          })
        })
        dest.on('error', (error: NodeJS.ErrnoException) => {
          if (src) {
            if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
              debug(`Error on opened connection (${destIP}): ${error.code}`)
            }
            src.close()
          } else {
            if ('code' in error && error.code === 'ENOTFOUND') {
              this.reporter?.warn(`Unable to resolve host (${destIP})`)
            } else {
              this.reporter?.warn(`Connection error (${destIP}): ${error.code}`)
            }
            reject()

            this.forwardedSockets.delete(dest)
            dest.end()
            dest.destroy()
          }
        })
        dest.on('close', () => {
          if (src) {
            src.close()
          } else {
            reject()
          }
          this.forwardedSockets.delete(dest)
        })
        dest.connect(destPort, destIP)
      })
      .on('request', (accept, reject, name, info) => {
        if (accept) {
          accept()
        }
      })
  }

  private async forwardWebSocketToSSH(): Promise<TunnelInfo> {
    const connectionInfo = await this.getConnectionInfo()
    this.reporter?.log(`Websocket connection to tunnel ${connectionInfo.id} opened, proxy is ready!`)

    // Stop any existing multiplexing
    if (this.multiplexer) {
      this.multiplexer.close()
    }

    // Set up multiplexing
    const multiplexerConfig: MultiplexerConfig = {
      // Increase maximum backlog size to more easily handle
      // running multiple large browser tests in parallel.
      acceptBacklog: 2048,
      enableKeepAlive: false,
    }
    this.multiplexer = new Multiplexer((stream) => {
      stream.on('error', (error) => {
        debug(`Error in multiplexing: ${error}`)
      })

      void this.processSSHStream(stream)
    }, multiplexerConfig)

    // Pipe WebSocket to multiplexing
    const duplex = this.ws.duplex()
    this.multiplexer.on('error', (error) => {
      debug(`Multiplexer error: ${error.message}`)
    })
    duplex.on('error', (error) => {
      debug(`Websocket error: ${error.message}`)
    })

    pipeline(duplex, this.multiplexer, (err) => {
      if (err) {
        debug(`Error on duplex connection close: ${err}`)
      }
    })
    pipeline(this.multiplexer, duplex, (err) => {
      if (err) {
        debug(`Error on Multiplexer connection close: ${err}`)
      }
    })

    return connectionInfo
  }

  private async getConnectionInfo() {
    // `ws` delivers text frames as strings and binary frames as Buffers, so `toString()` returns the payload.
    // eslint-disable-next-line typescript/no-base-to-string
    const rawConnectionInfo = (await this.ws.waitForFirstMessage()).toString()

    try {
      const connectionInfo: TunnelInfo = {
        privateKey: this.privateKey,
        ...JSON.parse(rawConnectionInfo),
      }

      return connectionInfo
    } catch {
      throw new Error(`Unexpected response from tunnel service: ${rawConnectionInfo}\n`)
    }
  }

  private async processSSHStream(stream: Duplex) {
    // Process SSH stream - see https://github.com/mscdex/ssh2/blob/v0.8.x/lib/server.js#L24
    const serverConfig = {
      ...this.sshConfig,
      keepaliveInterval: 0,
    }
    SSHServer.KEEPALIVE_CLIENT_INTERVAL = 0
    const server = new SSHServer(serverConfig, () => {
      // 'connection' event listener is required otherwise connection wont proceed.
    })
    const {ident} = this.sshConfig
    const hostKeys = {'ecdsa-sha2-nistp256': parseSSHKey(this.sshConfig.hostKeys[0] as string)}

    const encryptionConfig = {
      cipher: SSH_CONSTANTS.DEFAULT_CIPHER,
      compress: SSH_CONSTANTS.DEFAULT_COMPRESSION,
      lang: [],
      mac: SSH_CONSTANTS.DEFAULT_MAC,
    }
    const algorithms = {
      cs: encryptionConfig,
      kex: SSH_CONSTANTS.DEFAULT_KEX,
      sc: encryptionConfig,
      serverHostKey: ['ecdsa-sha2-nistp256'],
    }

    const offer = new KexInit(algorithms)
    const clientConfig = {
      ...this.sshConfig,
      keepaliveInterval: 0,
    }

    // SW-1310: Typing does not include IncomingClient
    const client: SSHConnection = new (SSHServer as any).IncomingClient(
      stream,
      hostKeys,
      ident,
      offer,
      undefined,
      server,
      clientConfig
    )

    client
      .on('authentication', (ctx) => this.authenticateSSHConnection(ctx))
      .on('ready', () => this.forwardProxiedPacketsFromSSH(client))
      .on('close', () => {
        server.close()
      })
      .on('error', (err) => {
        debug(`SSH error in proxy: ${err.message}`)
      })
  }

  private handleSIGINT = () => {
    if (this.started) {
      // The tunnel is connected, so we stop it gracefully – all tests will be aborted.
      this.reporter?.log('Closing tunnel and waiting for results... (press Ctrl+C again to force quit)')
      void this.stop()
    } else {
      // The tunnel was already closed and we received a second Ctrl+C.
      // Removing the listener automatically stops the process.
      process.removeListener('SIGINT', this.handleSIGINT)
    }
  }
}
