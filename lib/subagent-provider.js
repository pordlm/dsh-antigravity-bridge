/**
 * Thin DSH SubagentProvider (`antigravity-acp`) for @pordlm/dsh-antigravity-bridge (0.7.0).
 *
 * Bridges `ctx.subagents.registerProvider` to an isolated per-activation
 * `AcpClient` + in-memory `Bridge` approval carrier so every external run
 * inherits 0.6.7/0.6.8 live permission policy, multi-pending queue, and audit
 * without touching `state.json`, `antigravity_list`, or Bridge wake delivery.
 */

import { randomUUID } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  AcpClient,
  pickModelOption,
  pickThoughtOption,
  resolveConfigValue,
} from './acp.js'

const LOG_PREFIX = 'antigravity-subagent:'
const MAX_DIAGNOSTIC_BYTES = 4096
const TRUNCATION_SUFFIX = '\n[diagnostic truncated]'
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

const LOG_ALLOWED_FIELDS = [
  'event',
  'provider',
  'contractSource',
  'runId',
  'parentAgentId',
  'carrierJobId',
  'acpSessionId',
  'childGeneration',
  'model',
  'effort',
  'stopReason',
  'errorCode',
  'elapsedMs',
  'pendingDrained',
  'exitCode',
  'exitSignal',
]

function formatLogMeta(meta) {
  const parts = []
  for (const key of LOG_ALLOWED_FIELDS) {
    const val = meta?.[key]
    if (val === undefined || val === null || val === '') continue
    parts.push(`${key}=${typeof val === 'string' ? JSON.stringify(val) : String(val)}`)
  }
  return parts.join(' ')
}

function createAbortError(message = 'antigravity-acp: aborted') {
  const err = new Error(message)
  err.name = 'AbortError'
  err.code = 'aborted'
  return err
}

function createCodedError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function truncateUtf8(text, maxBytes = MAX_DIAGNOSTIC_BYTES) {
  const str = String(text ?? '')
  const bytes = utf8Encoder.encode(str)
  if (bytes.byteLength <= maxBytes) return str
  const suffixBytes = utf8Encoder.encode(TRUNCATION_SUFFIX).byteLength
  let prefixBytes = Math.max(0, maxBytes - suffixBytes)
  while (prefixBytes > 0 && (bytes[prefixBytes] & 0b1100_0000) === 0b1000_0000) {
    prefixBytes -= 1
  }
  return utf8Decoder.decode(bytes.subarray(0, prefixBytes)) + TRUNCATION_SUFFIX
}

function sanitizeDiagnostic(code, detail = '') {
  const cleanCode = String(code ?? 'error').replace(/[\r\n\t]/g, ' ').trim() || 'error'
  const cleanDetail = String(detail ?? '')
    .replace(/(?:Bearer\s+|token=|key=|secret=|password=)[^\s,;]+/gi, '[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  const combined = cleanDetail ? `antigravity-acp: ${cleanCode} (${cleanDetail})` : `antigravity-acp: ${cleanCode}`
  return truncateUtf8(combined, MAX_DIAGNOSTIC_BYTES)
}

function extractTextPrompt(prompt) {
  if (!Array.isArray(prompt) || prompt.length === 0) {
    throw createCodedError('invalid_prompt', 'antigravity-acp: request.prompt must be a non-empty ContentBlock array')
  }
  const texts = []
  for (const block of prompt) {
    if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
      const kind = block && typeof block === 'object' ? String(block.type ?? 'unknown') : typeof block
      throw createCodedError(
        'unsupported_content_block',
        `antigravity-acp: unsupported content block type ${JSON.stringify(kind)}; only text blocks are supported`,
      )
    }
    texts.push(block.text)
  }
  return texts.join('\n')
}

const SUBAGENT_PACKAGE = '@deepseek-ai/dsh-subagent'
const importModule = (specifier) => import(specifier)

function hostContractEntries() {
  // Bundles can live outside the host's Node search path. Anchor resolution at
  // the live install or launcher rather than guessing a DSH version directory.
  const resources = process.resourcesPath
  const roots = [process.env.DSH_INSTALL_DIR]
  if (typeof resources === 'string' && isAbsolute(resources)) {
    roots.push(join(resources, 'app.asar'), join(resources, 'app'), resources)
  }
  if (process.argv[1] && isAbsolute(process.argv[1])) roots.push(dirname(process.argv[1]))

  const entries = new Set()
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue
    try {
      const entry = createRequire(join(root, 'package.json')).resolve(SUBAGENT_PACKAGE)
      entries.add(pathToFileURL(entry).href)
    } catch {
      // Try the next installation anchor.
    }
  }
  return entries
}

async function loadSubagentContract(importContract) {
  for (const specifier of [...hostContractEntries(), SUBAGENT_PACKAGE]) {
    try {
      const mod = await importContract(specifier)
      if (
        mod?.NO_START_CAPABILITIES &&
        typeof mod.assertPositiveFinite === 'function' &&
        typeof mod.assertUsableCwd === 'function' &&
        typeof mod.settleRunResult === 'function' &&
        typeof mod.subprocessRunHandle === 'function'
      ) return mod
    } catch {
      // A missing or unloadable package must not disable registration.
    }
  }
  return null
}

// Compatibility adapter for this provider's out-of-process contract when the
// host helpers cannot be imported. Keep diagnostics on the existing byte limit.
const fallbackContract = {
  NO_START_CAPABILITIES: Object.freeze({ agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }),

  assertPositiveFinite(prefix, name, value) {
    if (!(Number.isFinite(value) && value > 0)) {
      throw new Error(`${prefix}: ${name} must be a positive finite number`)
    }
  },

  assertUsableCwd(prefix, label, cwd) {
    if (!isAbsolute(cwd)) throw new Error(`${prefix}: ${label} must be an absolute path: ${cwd}`)
    try {
      if (statSync(cwd).isDirectory()) {
        accessSync(cwd, constants.X_OK)
        return cwd
      }
    } catch {
      // stat or search-permission failure means the child cannot enter cwd.
    }
    throw new Error(`${prefix}: ${label} is not an accessible directory: ${cwd}`)
  },

  async settleRunResult({ attempt, collectOutput, collectDiagnostic, cancelled, onError, signal, onAbort }) {
    const aborted = () => ({ output: collectOutput(), stopReason: 'aborted' })
    try {
      const result = await attempt()
      if (cancelled()) return aborted()
      return result.diagnostic === undefined ? result : { ...result, diagnostic: truncateUtf8(result.diagnostic) }
    } catch (cause) {
      if (cancelled()) return aborted()
      try {
        onError?.(cause instanceof Error ? cause : new Error(String(cause)), 'error')
      } catch {
        // Diagnostics must not reject a published run result.
      }
      const result = { output: collectOutput(), stopReason: 'error' }
      const diagnostic = collectDiagnostic?.()
      if (diagnostic !== undefined) result.diagnostic = truncateUtf8(diagnostic)
      return result
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  },

  subprocessRunHandle({ id, result, signal, onAbort, requestCancel, teardown }) {
    let disposal
    return {
      id,
      result,
      dispose() {
        if (!disposal) {
          signal?.removeEventListener('abort', onAbort)
          requestCancel()
          disposal = teardown()
        }
        return disposal
      },
    }
  },
}

function raceWithStartBounds(promise, timeoutMs, signal, label) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError('antigravity-acp: aborted during start'))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(createAbortError(`antigravity-acp: aborted during ${label}`))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(createCodedError('start_timeout', `antigravity-acp: ${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (err) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      },
    )
  })
}

/**
 * Register the thin `antigravity-acp` SubagentProvider when `ctx.subagents` is
 * available. Returns a synchronous disposer. The importer can be injected for tests.
 */
export async function registerAgySubagentProvider({ ctx, bridge, config, createAcpClient, importContract = importModule } = {}) {
  const logger = ctx?.logger
  const log = (level, meta) => {
    const line = `${LOG_PREFIX} ${formatLogMeta(meta)}`
    if (level === 'warn') logger?.warn?.(line)
    else if (level === 'error') logger?.error?.(line)
    else logger?.info?.(line)
  }

  const subagents = typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined
  if (!subagents || typeof subagents.registerProvider !== 'function') {
    log('info', { event: 'skipped', errorCode: 'subagents_service_unavailable' })
    return () => {}
  }

  const officialContract = await loadSubagentContract(importContract)
  const contract = officialContract ?? fallbackContract
  if (!officialContract) log('info', { event: 'contract_fallback' })

  const subConfig = config.subagentProvider
  const activeRuns = new Map()
  const clientFactory =
    typeof createAcpClient === 'function'
      ? createAcpClient
      : (clientConfig) => new AcpClient(clientConfig, logger)

  const startActivation = async (request) => {
    const startedAt = Date.now()
    const parentAgentId = String(request?.parent?.id ?? '')
    const runId = `ags-${randomUUID()}`
    const carrierJobId = `agsub-${randomUUID()}`

    // Step 1: cwd, timing bounds, and pre-start abort check.
    const cwd = contract.assertUsableCwd(subConfig.providerName, 'request.cwd', String(request?.cwd ?? ''))
    contract.assertPositiveFinite(subConfig.providerName, 'startTimeoutMs', subConfig.startTimeoutMs)
    contract.assertPositiveFinite(subConfig.providerName, 'runTimeoutMs', subConfig.runTimeoutMs)
    contract.assertPositiveFinite(subConfig.providerName, 'cancelGraceMs', subConfig.cancelGraceMs)
    contract.assertPositiveFinite(subConfig.providerName, 'teardownGraceMs', subConfig.teardownGraceMs)
    contract.assertPositiveFinite(subConfig.providerName, 'maxConcurrentRuns', subConfig.maxConcurrentRuns)

    const signal = request?.signal
    if (signal?.aborted) {
      throw createAbortError('antigravity-acp: aborted before start')
    }

    // Step 2: concurrency ceiling (isolated per-run subprocesses; never queue or share).
    if (activeRuns.size >= subConfig.maxConcurrentRuns) {
      throw createCodedError(
        'subagent_concurrency_limit',
        `antigravity-acp: active runs (${activeRuns.size}) reached maxConcurrentRuns (${subConfig.maxConcurrentRuns})`,
      )
    }
    activeRuns.set(runId, { starting: true })

    let promptText
    let acpClient
    try {
      // Step 3: ContentBlock[] validation (explicitly reject non-text blocks).
      promptText = extractTextPrompt(request?.prompt)

      // Step 4: independent AcpClient per activation (live policy authority, never fixed allow).
      const subprocessService = typeof ctx?.get === 'function' ? ctx.get('subprocess') : undefined
      const clientConfig = {
        agyExecutable: config.agyExecutable,
        agyArgs: Array.isArray(config.agyArgs) ? [...config.agyArgs] : ['acp'],
        cwd,
        mcpServers: [],
        scrubEnv: true,
        teardownGraceMs: subConfig.teardownGraceMs,
        ...(subprocessService && typeof subprocessService.spawn === 'function'
          ? { subprocess: subprocessService }
          : {}),
        get permissionPolicy() {
          return bridge.getPermissionPolicyState().policy
        },
        permissionDecider: (permRequest) => bridge.handlePermissionRequest(permRequest),
      }
      acpClient = clientFactory(clientConfig)
    } catch (error) {
      activeRuns.delete(runId)
      throw error
    }

    let acpSessionId = ''
    let carrierRegistered = false
    let runTimeoutTimer = null
    let promptPromise = null
    let promptSettled = false
    let localCancelled = false
    let timedOut = false
    let finalAssistantText = ''
    let finalDiagnostic = undefined

    const cleanupPrePublish = async () => {
      if (runTimeoutTimer) {
        clearTimeout(runTimeoutTimer)
        runTimeoutTimer = null
      }
      if (carrierRegistered) {
        bridge.releaseExternalRunCarrier(carrierJobId, 'cancelled')
        carrierRegistered = false
      }
      try {
        await acpClient.closeAsync({ graceMs: subConfig.teardownGraceMs })
      } catch {
        acpClient.close()
      } finally {
        activeRuns.delete(runId)
      }
    }

    try {
      // Step 5: initialize -> session/new (mcpServers: []) -> two-step configOptions + dual readback.
      const startDeadlineAt = startedAt + subConfig.startTimeoutMs
      const remainingStartMs = () => Math.max(1, startDeadlineAt - Date.now())

      await raceWithStartBounds(acpClient.ready(), remainingStartMs(), signal, 'initialize')
      const created = await raceWithStartBounds(
        acpClient.createSession({ cwd }),
        remainingStartMs(),
        signal,
        'session/new',
      )
      acpSessionId = String(created?.sessionId ?? '')
      if (!acpSessionId) {
        throw createCodedError('session_create_failed', 'antigravity-acp: session/new returned empty sessionId')
      }

      let snapshot = Array.isArray(created?.configOptions) ? created.configOptions : []
      let expectedModelValue = ''
      let expectedEffortValue = ''

      if (subConfig.model !== '') {
        const modelOpt = pickModelOption(snapshot)
        const resolvedModel = modelOpt ? resolveConfigValue(modelOpt, subConfig.model) : null
        if (!modelOpt || !resolvedModel) {
          throw createCodedError(
            'config_mismatch',
            `antigravity-acp: model ${JSON.stringify(subConfig.model)} is not available in configOptions`,
          )
        }
        expectedModelValue = resolvedModel
        const modelRes = await raceWithStartBounds(
          acpClient.setConfigOption(acpSessionId, modelOpt.id, resolvedModel),
          remainingStartMs(),
          signal,
          'set_config_option(model)',
        )
        snapshot = Array.isArray(modelRes?.configOptions) ? modelRes.configOptions : snapshot
      }

      if (subConfig.effort !== '') {
        // Must resolve thought_level from the latest snapshot AFTER model took effect.
        const effortOpt = pickThoughtOption(snapshot)
        const resolvedEffort = effortOpt ? resolveConfigValue(effortOpt, subConfig.effort) : null
        if (!effortOpt || !resolvedEffort) {
          throw createCodedError(
            'config_mismatch',
            `antigravity-acp: effort ${JSON.stringify(subConfig.effort)} is not available in configOptions`,
          )
        }
        expectedEffortValue = resolvedEffort
        const effortRes = await raceWithStartBounds(
          acpClient.setConfigOption(acpSessionId, effortOpt.id, resolvedEffort),
          remainingStartMs(),
          signal,
          'set_config_option(effort)',
        )
        snapshot = Array.isArray(effortRes?.configOptions) ? effortRes.configOptions : snapshot
      }

      // Final dual readback verification before sending session/prompt.
      if (expectedModelValue !== '') {
        const finalModel = pickModelOption(snapshot)
        if (!finalModel || finalModel.currentValue !== expectedModelValue) {
          throw createCodedError(
            'config_mismatch',
            `antigravity-acp: model readback mismatch (expected=${expectedModelValue}, actual=${finalModel?.currentValue ?? ''})`,
          )
        }
      }
      if (expectedEffortValue !== '') {
        const finalEffort = pickThoughtOption(snapshot)
        if (!finalEffort || finalEffort.currentValue !== expectedEffortValue) {
          throw createCodedError(
            'config_mismatch',
            `antigravity-acp: effort readback mismatch (expected=${expectedEffortValue}, actual=${finalEffort?.currentValue ?? ''})`,
          )
        }
      }

      log('info', {
        event: 'configured',
        runId,
        parentAgentId,
        acpSessionId,
        childGeneration: acpClient.childGeneration,
        model: expectedModelValue || undefined,
        effort: expectedEffortValue || undefined,
      })

      // Step 6: re-check abort, register in-memory carrier, and send single session/prompt.
      if (signal?.aborted) {
        throw createAbortError('antigravity-acp: aborted before session/prompt')
      }

      bridge.registerExternalRunCarrier({
        jobId: carrierJobId,
        ownerAgentId: parentAgentId,
        conversationId: acpSessionId,
        runId,
        model: expectedModelValue,
        effort: expectedEffortValue,
      })
      carrierRegistered = true

      promptPromise = acpClient.promptSession({
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text: promptText }],
      })
      log('info', {
        event: 'prompt_sent',
        runId,
        parentAgentId,
        carrierJobId,
        acpSessionId,
        childGeneration: acpClient.childGeneration,
      })
    } catch (error) {
      log('warn', {
        event: 'start_failed',
        runId,
        parentAgentId,
        carrierJobId,
        acpSessionId: acpSessionId || undefined,
        errorCode: String(error?.code ?? error?.name ?? 'start_failed'),
        elapsedMs: Date.now() - startedAt,
      })
      await cleanupPrePublish()
      throw error
    }

    // Post-publication lifecycle: never reject result; idempotent cancel & teardown.
    let resolveRace = null
    const cancelOrTimeoutRace = new Promise((resolve) => {
      resolveRace = resolve
    })

    let teardownStarted = false
    let teardownPromise = null
    const teardown = () => {
      if (teardownPromise) return teardownPromise
      teardownStarted = true
      teardownPromise = (async () => {
        if (runTimeoutTimer) {
          clearTimeout(runTimeoutTimer)
          runTimeoutTimer = null
        }
        let pendingDrained = 0
        if (carrierRegistered) {
          const carrier = bridge.externalRunCarriers?.get?.(carrierJobId) ?? null
          if (carrier) {
            pendingDrained = bridge.drainJobPendingPermissions(
              carrier,
              localCancelled ? 'cancel' : timedOut ? 'timeout' : 'turn_end',
            )
          }
        }
        if (!promptSettled && acpSessionId) {
          try {
            acpClient.cancelSession(acpSessionId)
          } catch {
            // Best effort.
          }
          await Promise.race([
            Promise.resolve(promptPromise).catch(() => undefined),
            new Promise((resolve) => {
              const t = setTimeout(resolve, subConfig.cancelGraceMs)
              t.unref?.()
            }),
          ])
        }
        let exitInfo = { exitCode: null, signal: null }
        try {
          exitInfo = (await acpClient.closeAsync({ graceMs: subConfig.teardownGraceMs })) ?? exitInfo
        } catch {
          acpClient.close()
        }
        if (carrierRegistered) {
          bridge.releaseExternalRunCarrier(carrierJobId, localCancelled ? 'cancel' : 'turn_end')
          carrierRegistered = false
        }
        activeRuns.delete(runId)
        log('info', {
          event: 'teardown_done',
          runId,
          parentAgentId,
          carrierJobId,
          acpSessionId,
          pendingDrained,
          exitCode: exitInfo?.exitCode,
          exitSignal: exitInfo?.signal,
          elapsedMs: Date.now() - startedAt,
        })
      })()
      return teardownPromise
    }

    const requestCancel = () => {
      if (localCancelled || promptSettled) return
      localCancelled = true
      finalDiagnostic = sanitizeDiagnostic('aborted')
      log('info', {
        event: 'cancel_requested',
        runId,
        parentAgentId,
        carrierJobId,
        acpSessionId,
      })
      resolveRace?.({ kind: 'aborted' })
      if (!teardownStarted) void teardown()
    }

    const onAbort = () => {
      requestCancel()
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })

    runTimeoutTimer = setTimeout(() => {
      if (promptSettled || localCancelled || timedOut) return
      timedOut = true
      finalDiagnostic = sanitizeDiagnostic('run_timeout', `${subConfig.runTimeoutMs}ms`)
      resolveRace?.({ kind: 'timeout' })
      if (!teardownStarted) void teardown()
    }, subConfig.runTimeoutMs)
    runTimeoutTimer.unref?.()

    const maxChars = Number.isFinite(config?.maxReplyChars) && config.maxReplyChars > 0 ? config.maxReplyChars : 20000
    const collectOutput = () => {
      try {
        const text = typeof finalAssistantText === 'string' ? finalAssistantText : ''
        if (text.trim() === '') return []
        const limited =
          text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…（已截断，共 ${text.length} 字符）`
        return [{ type: 'text', text: limited }]
      } catch {
        return []
      }
    }
    const collectDiagnostic = () => {
      try {
        return finalDiagnostic
      } catch {
        return undefined
      }
    }

    const attempt = async () => {
      const outcome = await Promise.race([
        Promise.resolve(promptPromise).then(
          (res) => ({ kind: 'prompt', res }),
          (err) => ({ kind: 'prompt_error', err }),
        ),
        cancelOrTimeoutRace,
      ])
      promptSettled = true
      if (runTimeoutTimer) {
        clearTimeout(runTimeoutTimer)
        runTimeoutTimer = null
      }

      if (localCancelled || outcome.kind === 'aborted') {
        finalDiagnostic = sanitizeDiagnostic('aborted')
        return { output: collectOutput(), diagnostic: finalDiagnostic, stopReason: 'aborted' }
      }
      if (timedOut || outcome.kind === 'timeout') {
        finalDiagnostic = sanitizeDiagnostic('run_timeout', `${subConfig.runTimeoutMs}ms`)
        return { output: collectOutput(), diagnostic: finalDiagnostic, stopReason: 'error' }
      }
      if (outcome.kind === 'prompt_error') {
        const err = outcome.err
        const code = String(err?.code ?? 'acp_process_exited')
        finalDiagnostic = sanitizeDiagnostic(code, err?.message ?? '')
        if (code === 'aborted') {
          return { output: collectOutput(), diagnostic: finalDiagnostic, stopReason: 'aborted' }
        }
        return { output: collectOutput(), diagnostic: finalDiagnostic, stopReason: 'error' }
      }

      const res = outcome.res ?? {}
      const rawText = typeof res.text === 'string' ? res.text : ''
      finalAssistantText = rawText
      const rawStop = String(res.stopReason ?? '')

      if (rawStop === 'cancelled') {
        finalDiagnostic = sanitizeDiagnostic('aborted')
        return { output: collectOutput(), diagnostic: finalDiagnostic, stopReason: 'aborted' }
      }
      if (rawStop === 'end_turn') {
        if (rawText.trim() !== '') {
          return { output: collectOutput(), stopReason: 'completed' }
        }
        finalDiagnostic = sanitizeDiagnostic('empty_reply')
        return { output: [], diagnostic: finalDiagnostic, stopReason: 'error' }
      }
      if (rawStop === 'max_tokens') {
        finalDiagnostic = sanitizeDiagnostic('max_tokens')
        return { output: collectOutput(), diagnostic: finalDiagnostic, stopReason: 'max-tokens' }
      }
      if (rawStop === 'refusal') {
        const reason = Array.isArray(res.permissions) && res.permissions.length > 0 ? 'permission_denied' : 'refusal'
        finalDiagnostic = sanitizeDiagnostic(reason)
        return { output: collectOutput(), diagnostic: finalDiagnostic, stopReason: 'refusal' }
      }

      finalDiagnostic = sanitizeDiagnostic('unknown_stop_reason', rawStop)
      return { output: collectOutput(), diagnostic: finalDiagnostic, stopReason: 'error' }
    }

    const result = contract
      .settleRunResult({
        attempt,
        collectOutput,
        collectDiagnostic,
        cancelled: () => localCancelled,
        onError: (err) => {
          finalDiagnostic = sanitizeDiagnostic(err?.code ?? 'error', err?.message ?? '')
        },
        signal,
        onAbort,
      })
      .then((settled) => {
        log('info', {
          event: 'settled',
          runId,
          parentAgentId,
          carrierJobId,
          acpSessionId,
          stopReason: settled.stopReason,
          elapsedMs: Date.now() - startedAt,
        })
        return settled
      })

    const handle = contract.subprocessRunHandle({
      id: runId,
      result,
      signal,
      onAbort,
      requestCancel,
      teardown,
    })

    activeRuns.set(runId, handle)
    log('info', {
      event: 'start',
      runId,
      parentAgentId,
      carrierJobId,
      acpSessionId,
      childGeneration: acpClient.childGeneration,
    })
    return handle
  }

  const unregister = subagents.registerProvider({
    name: subConfig.providerName,
    capabilities: contract.NO_START_CAPABILITIES,
    inheritsParentContext: false,
    start: (request) => startActivation(request),
  })

  log('info', {
    event: 'registered',
    provider: subConfig.providerName,
    contractSource: officialContract ? 'official' : 'fallback',
    model: subConfig.model || undefined,
    effort: subConfig.effort || undefined,
  })

  return () => {
    try {
      unregister?.()
    } catch {
      // Ignore unregister failure on teardown.
    }
    for (const handle of [...activeRuns.values()]) {
      if (handle && typeof handle.dispose === 'function') {
        void handle.dispose().catch(() => {})
      }
    }
  }
}
