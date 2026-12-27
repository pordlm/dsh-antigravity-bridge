/**
 * 0.8.4 Scheme A offline verification suite:
 * - Module 1: native multimodal attachments (images + UTF-8 text files via ACP embeddedContext)
 *   including DSH 0.4.0-rc.1 real deriveMessages() file-handle extraction path.
 * - Module 2: acceptance_unknown message-granularity rebaseline with boundary trimming,
 *   dual-domain semantic hashing, tombstone persistence across failures/restarts,
 *   and bounded MAX_CONSECUTIVE_REBASELINES observability.
 *
 * Run standalone: `node scripts/native-multimodal-rebaseline-test.mjs`
 * Also invoked from `scripts/offline-test.mjs` via `runNativeMultimodalRebaselineTests({ check })`.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  AgyAcpAdapter,
  ERROR_CODES,
  MAX_CONSECUTIVE_REBASELINES,
  MAX_PROMPT_FILES,
  MAX_PROMPT_FILE_BYTES,
  MAX_PROMPT_TOTAL_FILE_BYTES,
  buildImageRequestTarget,
  computePromptMessageFingerprint,
  planRequest,
} from '../lib/model-adapter.js'
import {
  MODEL_DESCRIPTION,
  MODEL_DESCRIPTION_FILES,
  MODEL_DESCRIPTION_MULTIMODAL,
  MODEL_DESCRIPTION_VISION,
  PROVIDER_ID,
  modelInfo,
} from '../lib/model-catalog.js'
import { extractSessionFilesFromSession } from '../lib/index.js'

const sha256 = (data) => `sha256:${createHash('sha256').update(data).digest('hex')}`
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function makeHandleText(ref, hostPath = 'C:\\fake-store\\file') {
  const short = String(ref.attachmentId).slice('sha256:'.length, 'sha256:'.length + 8)
  return `[File ${JSON.stringify(ref.name)} (${ref.bytes} bytes, sha256:${short}): verbatim read-only copy saved at ${JSON.stringify(hostPath)}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it.]`
}

class ScriptTransport {
  constructor(opts = {}) {
    this.opts = opts
    this.requests = []
    this.closed = false
    this.notifications = []
    this.reqHandlers = []
    this.sessionSeq = 0
  }
  start() {}
  get isClosed() { return this.closed }
  onNotification(fn) {
    this.notifications.push(fn)
    return () => { const i = this.notifications.indexOf(fn); if (i >= 0) this.notifications.splice(i, 1) }
  }
  onRequest(fn) {
    this.reqHandlers.push(fn)
    return () => { const i = this.reqHandlers.indexOf(fn); if (i >= 0) this.reqHandlers.splice(i, 1) }
  }
  listenerCounts() { return { notifications: this.notifications.length, requests: this.reqHandlers.length } }
  close() { this.closed = true }
  notify() {}
  respond() {}
  async request(method, params, options) {
    this.requests.push({ method, params })
    if (method === 'initialize') {
      const promptCapabilities = this.opts.promptCapabilities ?? { image: true, audio: false, embeddedContext: true }
      return {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities,
          ...(this.opts.resume === false ? {} : { sessionCapabilities: { resume: {} } }),
        },
      }
    }
    if (method === 'session/new') {
      if (this.opts.failSessionNew) {
        throw Object.assign(new Error('session/new failed'), { code: 'AGY_ACP_SESSION_FAILED' })
      }
      this.sessionSeq += 1
      const id = this.opts.sessionIdPrefix ? `${this.opts.sessionIdPrefix}-${this.sessionSeq}` : `acp-${this.sessionSeq}`
      return {
        sessionId: id,
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'neon', options: [{ value: 'neon' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
        ],
      }
    }
    if (method === 'session/resume') {
      if (this.opts.failResume) throw Object.assign(new Error('resume failed'), { code: 'AGY_ACP_SESSION_RESTORE_FAILED' })
      return {
        sessionId: params.sessionId,
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'neon', options: [{ value: 'neon' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
        ],
      }
    }
    if (method === 'session/set_config_option') {
      return {
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'neon', options: [{ value: 'neon' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: params.configId === 'thought_level' ? params.value : 'low', options: [{ value: 'low' }, { value: 'high' }] },
        ],
      }
    }
    if (method === 'session/prompt') {
      if (this.opts.failPrompt) {
        this.closed = true
        throw Object.assign(new Error('transport disconnected during prompt'), { code: 'ACP_CLOSED' })
      }
      const reply = this.opts.replyText ?? 'ok'
      for (const fn of this.notifications) {
        fn({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } })
      }
      options?.onResponse?.({ result: { stopReason: 'end_turn' } })
      return { stopReason: 'end_turn' }
    }
    throw new Error(`unexpected method: ${method}`)
  }
}

const userMsg = (id, text, extra = {}) => ({
  role: 'user',
  ...(id ? { id } : {}),
  content: typeof text === 'string' ? [{ type: 'text', text }] : text,
  ...extra,
})
const assistantMsg = (id, text = 'ok') => ({
  role: 'assistant',
  ...(id ? { id } : {}),
  content: [{ type: 'text', text }],
})
const req = (messages, extra = {}) => ({
  provider: PROVIDER_ID,
  model: 'neon',
  sessionId: 'dsh-mm-1',
  messages,
  tools: [],
  ...extra,
})
const collect = async (adapter, options) => {
  const chunks = []
  for await (const c of adapter.stream(options)) chunks.push(c)
  return chunks
}

function makeFileRef(name, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  return { attachmentId: sha256(buf), name, bytes: buf.length, _buf: buf }
}

function makeImageRef(name, bytes = PNG_1X1, width = 100, height = 100) {
  return { attachmentId: sha256(bytes), name, bytes: bytes.length, width, height, mediaType: 'image/png' }
}

function makeAttachmentsService(filesMap, { imageCalls = [], fileCalls = [], strictTarget = true, corruptIds = new Set(), missingIds = new Set() } = {}) {
  return {
    async readImageRequest(ref, target) {
      imageCalls.push({ ref, target })
      if (strictTarget) {
        for (const k of ['width', 'height', 'maxImageBytes', 'imageTargetBytes']) {
          if (!Number.isSafeInteger(target?.[k]) || target[k] <= 0) {
            throw Object.assign(new Error(`Image request ${k} must be a positive integer.`), { code: 'INVALID_ATTACHMENT_REF' })
          }
        }
        if (target.imageTargetBytes > target.maxImageBytes) {
          throw Object.assign(new Error('imageTargetBytes > maxImageBytes'), { code: 'INVALID_ATTACHMENT_REF' })
        }
      }
      const data = filesMap.get(ref.attachmentId) ?? PNG_1X1
      return { mediaType: ref.mediaType || 'image/png', data, width: target.width, height: target.height, bytes: data.length }
    },
    async *readFileStream(ref) {
      fileCalls.push(ref)
      if (missingIds.has(ref.attachmentId)) {
        throw Object.assign(new Error('File attachment object is missing.'), { code: 'ATTACHMENT_NOT_FOUND' })
      }
      const buf = filesMap.get(ref.attachmentId)
      if (!buf) {
        throw Object.assign(new Error('File attachment object is missing.'), { code: 'ATTACHMENT_NOT_FOUND' })
      }
      const half = Math.max(1, Math.floor(buf.length / 2))
      yield buf.subarray(0, half)
      if (buf.length > half) yield buf.subarray(half)
      if (corruptIds.has(ref.attachmentId)) {
        throw Object.assign(new Error('Stored file attachment failed integrity verification.'), { code: 'ATTACHMENT_CORRUPT' })
      }
    },
  }
}

export async function runNativeMultimodalRebaselineTests({
  check = (label, cond, detail = '') => {
    if (!cond) throw new Error(`FAIL ${label}${detail ? ` — ${detail}` : ''}`)
    console.log(`PASS ${label}${detail ? ` — ${detail}` : ''}`)
  },
} = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'ag-084-mm-rb-'))
  try {
    // ── A1: [u1 failed, u2 new] trims u1 (text/images/files/orphan tool) and persists full history for next incremental turn ──
    {
      const stateFile = path.join(temp, 'a1.json')
      const logs = []
      const toolEvents = []
      const transports = []
      const filesMap = new Map()
      const file1 = makeFileRef('old.txt', 'old-secret-file')
      const file2 = makeFileRef('new.md', '# new spec')
      const img1 = makeImageRef('old.png', Buffer.concat([PNG_1X1, Buffer.from('1')]))
      const img2 = makeImageRef('new.png', Buffer.concat([PNG_1X1, Buffer.from('2')]))
      filesMap.set(file1.attachmentId, file1._buf)
      filesMap.set(file2.attachmentId, file2._buf)
      filesMap.set(img1.attachmentId, img1._buf ?? PNG_1X1)
      filesMap.set(img2.attachmentId, img2._buf ?? PNG_1X1)

      let call = 0
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: stateFile,
        logger: { warn: (m) => logs.push(String(m)), info: () => {}, debug: () => {} },
        onToolEvents: (ev) => toolEvents.push(ev),
        resolveAttachments: () => makeAttachmentsService(filesMap),
        transport: () => {
          call += 1
          const t = new ScriptTransport({ failPrompt: call === 1, sessionIdPrefix: `a1-s${call}` })
          transports.push(t)
          return t
        },
      })

      const u1 = userMsg('u1', [
        { type: 'text', text: 'first-prompt-MUST-NOT-RESEND' },
        { type: 'image', attachment: img1 },
        { type: 'file', attachment: { attachmentId: file1.attachmentId, name: file1.name, bytes: file1.bytes } },
      ])
      const u2 = userMsg('u2', [
        { type: 'text', text: 'second-prompt-NEW' },
        { type: 'image', attachment: img2 },
        { type: 'file', attachment: { attachmentId: file2.attachmentId, name: file2.name, bytes: file2.bytes } },
      ])

      await collect(adapter, req([u1]))
      const afterFail = JSON.parse(readFileSync(stateFile, 'utf8')).sessions['dsh-mm-1']
      check('A1 turn1 leaves acceptance_unknown with semantic hashes', afterFail.inFlight?.status === 'acceptance_unknown' && Boolean(afterFail.inFlight.messageHash) && Boolean(afterFail.inFlight.lastUserHash))

      // Turn 2 sends [u1_failed, u2_new]
      const res2 = await collect(adapter, req([u1, u2]))
      const p2 = transports[1].requests.filter((r) => r.method === 'session/prompt')
      const prompt2Text = p2[0]?.params?.prompt?.[0]?.text ?? ''
      const prompt2Res = p2[0]?.params?.prompt?.filter((b) => b.type === 'resource') ?? []
      const prompt2Img = p2[0]?.params?.prompt?.filter((b) => b.type === 'image') ?? []
      const afterT2 = JSON.parse(readFileSync(stateFile, 'utf8')).sessions['dsh-mm-1']
      check(
        'A1 [u1_failed,u2_new] opens new session, trims old u1 text/image/file, keeps full history baseline',
        res2.at(-1)?.reason?.kind === 'stop' &&
          transports[0].closed === true &&
          transports.length === 2 &&
          afterT2.acpSessionId === 'a1-s2-1' &&
          afterT2.acpSessionId !== afterFail.acpSessionId &&
          p2.length === 1 &&
          !prompt2Text.includes('first-prompt-MUST-NOT-RESEND') &&
          prompt2Text.includes('second-prompt-NEW') &&
          prompt2Img.length === 1 &&
          prompt2Res.length === 1 &&
          prompt2Res[0].resource.text === '# new spec' &&
          afterT2.inFlight === null &&
          afterT2.history.length === 2 &&
          afterT2.history[0].id === 'u1' &&
          afterT2.history[1].id === 'u2',
        JSON.stringify({ prompt2Text, imgCount: prompt2Img.length, resCount: prompt2Res.length, historyLen: afterT2.history?.length }),
      )

      // A3: observability across ledger / diagnostics / nativeActivity / onToolEvents / logger
      const diags = adapter.getDiagnostics('dsh-mm-1')
      const act = adapter.getNativeActivity('dsh-mm-1')
      check(
        'A3 rebaseline reason & count recorded in ledger, diagnostics, activity, onToolEvents, logger',
        afterT2.consecutiveRebaselines === 1 &&
          afterT2.rebaselineCount === 1 &&
          afterT2.lastRebaseline?.reason === ERROR_CODES.ACCEPTANCE_UNKNOWN &&
          afterT2.rebaselineHistory?.length === 1 &&
          afterT2.rebaselineHistory[0].newAcpSessionId === 'a1-s2-1' &&
          diags.some((d) => d.reason === ERROR_CODES.ACCEPTANCE_UNKNOWN && d.consecutiveRebaselines === 1 && d.rebaselineCount === 1) &&
          act.rebaselines.some((d) => d.reason === ERROR_CODES.ACCEPTANCE_UNKNOWN && d.oldAcpSessionId === 'a1-s1-1' && d.newAcpSessionId === 'a1-s2-1') &&
          toolEvents.some((ev) => ev.diagnostics?.rebaseline?.reason === ERROR_CODES.ACCEPTANCE_UNKNOWN && ev.diagnostics?.rebaseline?.rebaselineCount === 1) &&
          logs.some((line) => line.includes('native-rebaseline') && line.includes(ERROR_CODES.ACCEPTANCE_UNKNOWN) && line.includes('consecutive=1/3')),
      )

      // A8: next incremental turn does NOT rebaseline again, resets consecutiveRebaselines to 0, keeps rebaselineCount=1
      await collect(adapter, req([u1, u2, assistantMsg('a2', 'ok'), userMsg('u3', 'follow-up')]))
      const afterT3 = JSON.parse(readFileSync(stateFile, 'utf8')).sessions['dsh-mm-1']
      check(
        'A8 normal incremental turn resets consecutiveRebaselines=0, keeps rebaselineCount=1 and same ACP session',
        transports.length === 2 &&
          afterT3.acpSessionId === 'a1-s2-1' &&
          afterT3.consecutiveRebaselines === 0 &&
          afterT3.rebaselineCount === 1 &&
          afterT3.rebaselineHistory?.length === 1,
        JSON.stringify({ transports: transports.length, cons: afterT3.consecutiveRebaselines, total: afterT3.rebaselineCount }),
      )
      adapter.dispose()
    }

    // ── A2 + A6: Same prompt rejected (exact, new id, repeated append, runtime-only, system/tool change); semantic diffs allowed ──
    {
      const stateFile = path.join(temp, 'a2.json')
      const transports = []
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: stateFile,
        transport: () => { const t = new ScriptTransport({ failPrompt: transports.length === 0 }); transports.push(t); return t },
      })
      await collect(adapter, req([userMsg('u1', 'same-prompt'), userMsg('rc1', 'time=1', { source: { kind: 'runtime-context' } })]))
      const sessionNewsBefore = transports.reduce((s, t) => s + t.requests.filter((r) => r.method === 'session/new').length, 0)
      const promptsBefore = transports.reduce((s, t) => s + t.requests.filter((r) => r.method === 'session/prompt').length, 0)

      // 2a exact replay
      await assert.rejects(() => collect(adapter, req([userMsg('u1', 'same-prompt')])), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })
      // 2b new id same text
      await assert.rejects(() => collect(adapter, req([userMsg('u2', 'same-prompt')])), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })
      // 2c repeated append
      await assert.rejects(() => collect(adapter, req([userMsg('u1', 'same-prompt'), userMsg('u2', 'same-prompt')])), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })
      // 2d runtime-context changed, body same
      await assert.rejects(() => collect(adapter, req([userMsg('u1', 'same-prompt'), userMsg('rc2', 'time=2', { source: { kind: 'runtime-context' } })])), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })
      // 2e runtime-context only after u1
      await assert.rejects(() => collect(adapter, req([userMsg('u1', 'same-prompt'), userMsg('rc1', 'time=1', { source: { kind: 'runtime-context' } }), userMsg('rc2', 'time=2', { source: { kind: 'runtime-context' } })])), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })
      // 2f system prompt changed with same user text MUST NOT unlock inFlight
      await assert.rejects(() => collect(adapter, req([userMsg('u1', 'same-prompt')], { system: 'changed-system' })), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })
      // 2g tool declarations changed with same user text MUST NOT unlock inFlight
      await assert.rejects(() => collect(adapter, req([userMsg('u1', 'same-prompt')], { tools: [{ name: 'read' }] })), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })

      const sessionNewsAfter = transports.reduce((s, t) => s + t.requests.filter((r) => r.method === 'session/new').length, 0)
      const promptsAfter = transports.reduce((s, t) => s + t.requests.filter((r) => r.method === 'session/prompt').length, 0)
      check(
        'A2 same-prompt variants (exact/new-id/append/runtime-ctx/system/tools) all rejected with zero new session & zero prompt',
        sessionNewsAfter === sessionNewsBefore && promptsAfter === promptsBefore && transports.length === 1,
        `new=${sessionNewsAfter}/${sessionNewsBefore} prompts=${promptsAfter}/${promptsBefore}`,
      )

      // A6: fixed trailing runtime-context ID with changed body MUST NOT falsely reject!
      await collect(adapter, req([userMsg('u1', 'new-body-despite-same-rc-id'), userMsg('rc1', 'time=1', { source: { kind: 'runtime-context' } })]))
      check('A6 fixed trailing runtime-context ID with changed body is allowed to rebaseline', transports.length === 2)
      adapter.dispose()
    }

    // ── A6b: same text + same name + same dims different image; same text + same name + same bytes different file ──
    {
      const stateFile = path.join(temp, 'a6b.json')
      const filesMap = new Map()
      const imgBytesA = Buffer.concat([PNG_1X1, Buffer.from('AAAA')])
      const imgBytesB = Buffer.concat([PNG_1X1, Buffer.from('BBBB')])
      const imgA = makeImageRef('shot.png', imgBytesA, 100, 100)
      const imgB = makeImageRef('shot.png', imgBytesB, 100, 100)
      const fileA = makeFileRef('note.txt', '11111111')
      const fileB = makeFileRef('note.txt', '22222222')
      filesMap.set(imgA.attachmentId, imgBytesA)
      filesMap.set(imgB.attachmentId, imgBytesB)
      filesMap.set(fileA.attachmentId, fileA._buf)
      filesMap.set(fileB.attachmentId, fileB._buf)

      const transports = []
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: stateFile,
        resolveAttachments: () => makeAttachmentsService(filesMap),
        transport: () => { const t = new ScriptTransport({ failPrompt: transports.length === 0 }); transports.push(t); return t },
      })
      await collect(adapter, req([userMsg('u1', [{ type: 'text', text: 'check' }, { type: 'image', attachment: imgA }])]))
      await collect(adapter, req([userMsg('u2', [{ type: 'text', text: 'check' }, { type: 'image', attachment: imgB }])]))
      check('A6b same text + same name/dims different image triggers rebaseline', transports.length === 2)

      // Now test file with same name & same length
      const stateFile2 = path.join(temp, 'a6c.json')
      const transports2 = []
      const adapter2 = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: stateFile2,
        resolveAttachments: () => makeAttachmentsService(filesMap),
        transport: () => { const t = new ScriptTransport({ failPrompt: transports2.length === 0 }); transports2.push(t); return t },
      })
      await collect(adapter2, req([userMsg('u1', [{ type: 'text', text: 'check' }, { type: 'file', attachment: { attachmentId: fileA.attachmentId, name: fileA.name, bytes: fileA.bytes } }])]))
      await collect(adapter2, req([userMsg('u2', [{ type: 'text', text: 'check' }, { type: 'file', attachment: { attachmentId: fileB.attachmentId, name: fileB.name, bytes: fileB.bytes } }])]))
      check('A6c same text + same name/bytes different file triggers rebaseline', transports2.length === 2)
      adapter.dispose()
      adapter2.dispose()
    }

    // ── A4: MAX_CONSECUTIVE_REBASELINES=3 enforced (persisted BEFORE session/prompt) ──
    {
      const stateFile = path.join(temp, 'a4.json')
      let count = 0
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: stateFile,
        transport: () => { count += 1; return new ScriptTransport({ failPrompt: true, sessionIdPrefix: `a4-${count}` }) },
      })
      await collect(adapter, req([userMsg('u0', 'p0')]))
      for (let i = 1; i <= MAX_CONSECUTIVE_REBASELINES; i += 1) {
        await collect(adapter, req([userMsg(`u${i}`, `p${i}`)]))
        const disk = JSON.parse(readFileSync(stateFile, 'utf8')).sessions['dsh-mm-1']
        assert.equal(disk.consecutiveRebaselines, i)
        assert.equal(disk.rebaselineCount, i)
      }
      await assert.rejects(() => collect(adapter, req([userMsg('u4', 'p4')])), { code: ERROR_CODES.REBASELINE_LIMIT_EXCEEDED })
      check('A4 MAX_CONSECUTIVE_REBASELINES=3 enforced before session/prompt', count === 4)
      adapter.dispose()
    }

    // ── A5 + A7 + A9: Tool-reply hard reject, workspace mismatch first, legacy 0.8.3 ledger, tombstone after session/new & restart ──
    {
      const stateFile = path.join(temp, 'a5.json')
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        acpToolBridge: true,
        nativeStateFile: stateFile,
        transport: () => new ScriptTransport({ failPrompt: true }),
      })
      await collect(adapter, req([userMsg('u1', 'go')]))
      // Workspace mismatch first
      adapter.config.resolveWorkspace = () => path.resolve(temp, '..')
      await assert.rejects(() => collect(adapter, req([userMsg('u2', 'new-msg')])), { code: 'AGY_ACP_WORKSPACE_MISMATCH' })
      adapter.config.resolveWorkspace = undefined
      check('A7 workspace mismatch checked before acceptance_unknown rebaseline', true)
      adapter.dispose()

      // Tool reply turn with inFlight hard-rejected
      const stateFileTool = path.join(temp, 'a5tool.json')
      writeFileSync(stateFileTool, JSON.stringify({
        version: 1,
        sessions: {
          'dsh-mm-1': {
            acpSessionId: 'old-1',
            cwd: temp,
            model: 'neon',
            history: [{ role: 'user', id: 'u1', hash: 'h1' }],
            inFlight: {
              turnKey: 'tk1',
              messageHash: createHash('sha256').update('m1').digest('hex'),
              lastUserHash: createHash('sha256').update('l1').digest('hex'),
              user: { role: 'user', id: 'u1', hash: 'h1' },
              committedUserIds: ['u0'],
              status: 'acceptance_unknown',
            },
          },
        },
      }), 'utf8')
      let spawned = 0
      const adapterTool = new AgyAcpAdapter({
        cwd: temp,
        acpToolBridge: true,
        nativeStateFile: stateFileTool,
        transport: () => { spawned += 1; return new ScriptTransport() },
      })
      await assert.rejects(
        () => collect(adapterTool, req([
          userMsg('u1', 'go'),
          assistantMsg('a1', 'calling'),
          { role: 'tool', id: 't1', toolCallId: 'c1', toolName: 'claim_task', content: [{ type: 'text', text: 'claimed' }] },
        ])),
        { code: ERROR_CODES.ACCEPTANCE_UNKNOWN },
      )
      await assert.rejects(() => collect(adapterTool, req([userMsg('u0', 'replayed-committed')])), { code: ERROR_CODES.HISTORY_REPLAYED })
      check('A5 tool-reply rejected and A10 committed userId replay rejected with zero transports', spawned === 0)
      adapterTool.dispose()

      // Legacy 0.8.3 ledger compatibility (only inFlight.user.hash)
      const legacyFile = path.join(temp, 'a7-legacy.json')
      const sameHash = createHash('sha256').update('legacy-same').digest('hex')
      writeFileSync(legacyFile, JSON.stringify({
        version: 1,
        sessions: {
          'dsh-mm-1': {
            acpSessionId: 'old-legacy',
            cwd: temp,
            model: 'neon',
            inFlight: { turnKey: 'tk-leg', user: { role: 'user', id: 'u1', hash: sameHash }, status: 'acceptance_unknown' },
          },
        },
      }), 'utf8')
      let legacyTransports = 0
      const legacyAdapter = new AgyAcpAdapter({ cwd: temp, nativeStateFile: legacyFile, transport: () => { legacyTransports += 1; return new ScriptTransport() } })
      await assert.rejects(() => collect(legacyAdapter, req([userMsg('u1', 'legacy-same')])), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })
      assert.equal(legacyTransports, 0)
      await collect(legacyAdapter, req([userMsg('u2', 'legacy-new')]))
      check('A7 legacy 0.8.3 inFlight: same hash rejected, different hash rebaselined', legacyTransports === 1)
      legacyAdapter.dispose()

      // Legacy ledger with missing hash -> conservatively rejected
      const legacyNoHashFile = path.join(temp, 'a7-nohash.json')
      writeFileSync(legacyNoHashFile, JSON.stringify({
        version: 1,
        sessions: {
          'dsh-mm-1': {
            acpSessionId: 'old-nohash',
            cwd: temp,
            model: 'neon',
            inFlight: { turnKey: 'tk-nh', user: { role: 'user', id: 'u1' }, status: 'acceptance_unknown' },
          },
        },
      }), 'utf8')
      const legacyNoHash = new AgyAcpAdapter({ cwd: temp, nativeStateFile: legacyNoHashFile, transport: () => new ScriptTransport() })
      await assert.rejects(() => collect(legacyNoHash, req([userMsg('u2', 'anything')])), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })
      check('A7 legacy ledger missing hash conservatively rejected', true)
      legacyNoHash.dispose()

      // A9: session/new failure leaves tombstone that STILL blocks old prompt after restart and does NOT double-count
      const tombFile = path.join(temp, 'a9-tomb.json')
      let step = 0
      const a9First = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: tombFile,
        transport: () => {
          step += 1
          if (step === 1) return new ScriptTransport({ failPrompt: true, sessionIdPrefix: 't9-1' })
          return new ScriptTransport({ failSessionNew: true, sessionIdPrefix: 't9-2' })
        },
      })
      await collect(a9First, req([userMsg('u1', 'origin-msg')]))
      await assert.rejects(() => collect(a9First, req([userMsg('u1', 'origin-msg'), userMsg('u2', 'new-msg')])), { code: ERROR_CODES.SESSION_FAILED })
      a9First.dispose()

      // Restart adapter from disk
      const a9Second = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: tombFile,
        transport: () => new ScriptTransport({ sessionIdPrefix: 't9-3' }),
      })
      await assert.rejects(() => collect(a9Second, req([userMsg('u1', 'origin-msg')])), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })
      await collect(a9Second, req([userMsg('u1', 'origin-msg'), userMsg('u2', 'new-msg')]))
      const t9Disk = JSON.parse(readFileSync(tombFile, 'utf8')).sessions['dsh-mm-1']
      check(
        'A9 tombstone after session/new failure + restart blocks old prompt and does not double-count',
        t9Disk.consecutiveRebaselines === 1 && t9Disk.rebaselineCount === 1 && t9Disk.rebaselineHistory?.length === 1 && t9Disk.rebaselineHistory[0].newAcpSessionId === 't9-3-1',
        JSON.stringify({ cons: t9Disk.consecutiveRebaselines, total: t9Disk.rebaselineCount, hist: t9Disk.rebaselineHistory }),
      )
      a9Second.dispose()

      // A9b: pending saveNativeState failure after inFlight->tombstone reverts to tombstone (not deleted!)
      const pendingFailFile = path.join(temp, 'a9b-pending.json')
      let pfStep = 0
      const a9b = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: pendingFailFile,
        transport: () => { pfStep += 1; return new ScriptTransport({ failPrompt: pfStep === 1 }) },
      })
      await collect(a9b, req([userMsg('u1', 'pf-origin')]))
      const realSave = a9b.saveNativeState.bind(a9b)
      let saves = 0
      a9b.saveNativeState = () => {
        saves += 1
        if (saves === 2) throw Object.assign(new Error('disk full'), { code: 'AGY_ACP_STATE_WRITE_FAILED' })
        return realSave()
      }
      await assert.rejects(() => collect(a9b, req([userMsg('u2', 'pf-new')])), { code: 'AGY_ACP_STATE_WRITE_FAILED' })
      // Old prompt MUST still be blocked (tombstone retained)
      await assert.rejects(() => collect(a9b, req([userMsg('u1', 'pf-origin')])), { code: ERROR_CODES.ACCEPTANCE_UNKNOWN })
      check('A9b pending save failure retains tombstone and blocks old prompt', a9b.nativeSessions['dsh-mm-1']?.rebaseline === true)
      a9b.dispose()
    }

    // ── M1: Direct FileBlock UTF-8 text/markdown -> ACP resource block (pure file turn) ──
    {
      const filesMap = new Map()
      const spec = makeFileRef('spec.md', '# 设计稿\n\n你好世界')
      filesMap.set(spec.attachmentId, spec._buf)
      const transport = new ScriptTransport()
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        resolveAttachments: () => makeAttachmentsService(filesMap),
        transport: () => transport,
      })
      await collect(adapter, req([userMsg('u1', [{ type: 'file', attachment: { attachmentId: spec.attachmentId, name: spec.name, bytes: spec.bytes } }])]))
      const prompt = transport.requests.find((r) => r.method === 'session/prompt').params.prompt
      const res = prompt.find((b) => b.type === 'resource')
      check(
        'M1 direct FileBlock emits ACP resource block with dsh-attachment:/// URI and exact UTF-8 text',
        Boolean(res) &&
          res.resource.uri.startsWith('dsh-attachment:///sha256%3A') &&
          res.resource.uri.endsWith('/spec.md') &&
          res.resource.mimeType === 'text/markdown' &&
          res.resource.text === '# 设计稿\n\n你好世界' &&
          prompt[0].text.includes('（用户发送了文件）') === false && // placeholder text in blockText is [文件：...]
          prompt[0].text.includes('[文件：spec.md'),
        JSON.stringify(res),
      )
      adapter.dispose()
    }

    // ── M2: REAL extractSessionFilesFromSession path (DSH 0.4 deriveMessages() projection) ──
    {
      const filesMap = new Map()
      const doc = makeFileRef('guide.md', 'REAL-DERIVE-CONTENT')
      filesMap.set(doc.attachmentId, doc._buf)
      const handleText1 = makeHandleText(doc, 'C:\\host-a\\guide.md')
      const handleText2 = makeHandleText(doc, 'D:\\host-b\\guide.md')

      // Dynamic host paths MUST NOT change semantic hash!
      const p1 = planRequest(req([userMsg('u1', [{ type: 'text', text: handleText1 }])]))
      const p2 = planRequest(req([userMsg('u1', [{ type: 'text', text: handleText2 }])]))
      const fp1 = computePromptMessageFingerprint(p1.trailingUserEntries)
      const fp2 = computePromptMessageFingerprint(p2.trailingUserEntries)
      check('M2 dynamic fileHandleText paths excluded from canonical semantic hash', fp1.messageHash === fp2.messageHash && fp1.lastUserHash === fp2.lastUserHash)

      let sessionDerived = [
        userMsg('u1', [
          { type: 'text', text: 'please read' },
          { type: 'file', attachment: { attachmentId: doc.attachmentId, name: doc.name, bytes: doc.bytes } },
        ]),
      ]
      const sessionEvents = [
        { type: 'user/message', data: sessionDerived[0] },
      ]
      const fakeSession = {
        deriveMessages: () => sessionDerived,
        snapshotEvents: () => sessionEvents,
      }
      const transport = new ScriptTransport()
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        resolveAttachments: () => makeAttachmentsService(filesMap),
        resolveSessionFiles: (sid, ids, hints) => extractSessionFilesFromSession(fakeSession, ids, hints),
        transport: () => transport,
      })

      const projectedU1 = userMsg('u1', [{ type: 'text', text: 'please read' }, { type: 'text', text: handleText1 }])
      await collect(adapter, req([projectedU1]))
      const pTurn1 = transport.requests.filter((r) => r.method === 'session/prompt')[0].params.prompt
      check('M2 real extractSessionFilesFromSession resolves deriveMessages() file block into resource block', pTurn1.some((b) => b.type === 'resource' && b.resource.text === 'REAL-DERIVE-CONTENT'))

      // Turn 2: historical file MUST NOT be resent
      await collect(adapter, req([projectedU1, assistantMsg('a1', 'ok'), userMsg('u2', 'next question')]))
      const pTurn2 = transport.requests.filter((r) => r.method === 'session/prompt')[1].params.prompt
      check('M2 historical file is NOT resent on next turn', !pTurn2.some((b) => b.type === 'resource'))

      // Projection removed file from deriveMessages() while snapshotEvents() still has it -> MUST NOT resurrect!
      const doc2 = makeFileRef('removed.md', 'SHOULD-NOT-RESURRECT')
      filesMap.set(doc2.attachmentId, doc2._buf)
      const projectedU3 = userMsg('u3', [{ type: 'text', text: makeHandleText(doc2) }])
      sessionDerived = [...sessionDerived, assistantMsg('a1', 'ok'), userMsg('u2', 'next question'), assistantMsg('a2', 'ok'), userMsg('u3', [{ type: 'text', text: '[removed]' }])]
      sessionEvents.push({ type: 'user/message', data: userMsg('u3', [{ type: 'file', attachment: { attachmentId: doc2.attachmentId, name: doc2.name, bytes: doc2.bytes } }]) })
      await assert.rejects(
        () => collect(adapter, req([projectedU1, assistantMsg('a1', 'ok'), userMsg('u2', 'next question'), assistantMsg('a2', 'ok'), projectedU3])),
        { code: ERROR_CODES.FILE_FAILED },
      )
      check('M2 removed file in deriveMessages() is NOT resurrected from snapshotEvents()', transport.requests.filter((r) => r.method === 'session/prompt').length === 2)

      // Throwing deriveMessages() MUST NOT be swallowed to []
      fakeSession.deriveMessages = () => { throw new Error('session db unreadable') }
      await assert.rejects(
        () => collect(adapter, req([projectedU1, assistantMsg('a1', 'ok'), userMsg('u2', 'next question'), assistantMsg('a2', 'ok'), projectedU3])),
        { code: ERROR_CODES.FILE_FAILED },
      )
      check('M2 throwing deriveMessages() fails closed with AGY_ACP_FILE_FAILED', true)
      adapter.dispose()
    }

    // ── M3: embeddedContext=false fails closed EVEN IF stale catalog says true; zero reads, zero inFlight pollution ──
    {
      const stateFile = path.join(temp, 'm3.json')
      const logs = []
      const fileCalls = []
      const filesMap = new Map()
      const ref = makeFileRef('a.txt', 'secret')
      filesMap.set(ref.attachmentId, ref._buf)
      const transport = new ScriptTransport({ promptCapabilities: { image: true, embeddedContext: false } })
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: stateFile,
        logger: { warn: (m) => logs.push(String(m)) },
        resolveAttachments: () => makeAttachmentsService(filesMap, { fileCalls }),
        transport: () => transport,
      })
      // Inject stale catalog claiming embeddedContext=true
      adapter.catalog = { promptCapabilities: { image: true, embeddedContext: true } }
      await assert.rejects(
        () => collect(adapter, req([userMsg('u1', [{ type: 'file', attachment: { attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes } }])])),
        { code: ERROR_CODES.UNSUPPORTED_CONTENT },
      )
      check(
        'M3 live embeddedContext=false overrides stale catalog, zero prompt, zero read, no inFlight pollution',
        fileCalls.length === 0 &&
          transport.requests.filter((r) => r.method === 'session/prompt').length === 0 &&
          !adapter.nativeSessions['dsh-mm-1']?.inFlight &&
          logs.some((l) => l.includes('embedded_context_capability_missing')),
      )
      adapter.dispose()
    }

    // ── M4: Missing attachments service / readFileStream corrupt at EOF -> fail closed, no inFlight pollution ──
    {
      const ref = makeFileRef('a.txt', 'hello world')
      const filesMap = new Map([[ref.attachmentId, ref._buf]])
      const adapterNoSvc = new AgyAcpAdapter({
        cwd: temp,
        resolveAttachments: () => null,
        transport: () => new ScriptTransport(),
      })
      await assert.rejects(
        () => collect(adapterNoSvc, req([userMsg('u1', [{ type: 'file', attachment: { attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes } }])])),
        { code: ERROR_CODES.FILE_UNAVAILABLE },
      )
      adapterNoSvc.dispose()

      const t = new ScriptTransport()
      const adapterCorrupt = new AgyAcpAdapter({
        cwd: temp,
        resolveAttachments: () => makeAttachmentsService(filesMap, { corruptIds: new Set([ref.attachmentId]) }),
        transport: () => t,
      })
      await assert.rejects(
        () => collect(adapterCorrupt, req([userMsg('u1', [{ type: 'file', attachment: { attachmentId: ref.attachmentId, name: ref.name, bytes: ref.bytes } }])])),
        { code: ERROR_CODES.FILE_FAILED },
      )
      check(
        'M4 missing service -> FILE_UNAVAILABLE; EOF corrupt -> FILE_FAILED; zero prompt & no inFlight',
        t.requests.filter((r) => r.method === 'session/prompt').length === 0 && !adapterCorrupt.nativeSessions['dsh-mm-1']?.inFlight,
      )
      adapterCorrupt.dispose()
    }

    // ── M5: Binary signatures (PDF without NUL, ZIP/DOCX), NUL bytes, invalid UTF-8 -> fail-closed ──
    {
      const samples = [
        makeFileRef('fake.txt', Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n')),
        makeFileRef('doc.docx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00])),
        makeFileRef('nul.txt', Buffer.from('abc\x00def')),
        makeFileRef('bad.txt', Buffer.from([0xff, 0xfe, 0xfa])),
      ]
      const filesMap = new Map(samples.map((s) => [s.attachmentId, s._buf]))
      const logs = []
      const t = new ScriptTransport()
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        logger: { warn: (m) => logs.push(String(m)) },
        resolveAttachments: () => makeAttachmentsService(filesMap),
        transport: () => t,
      })
      for (const s of samples) {
        await assert.rejects(
          () => collect(adapter, req([userMsg('u1', [{ type: 'file', attachment: { attachmentId: s.attachmentId, name: s.name, bytes: s.bytes } }])])),
          { code: ERROR_CODES.UNSUPPORTED_CONTENT },
        )
      }
      check('M5 PDF/ZIP/NUL/invalid-UTF8 rejected with UNSUPPORTED_CONTENT & zero prompt', t.requests.filter((r) => r.method === 'session/prompt').length === 0 && logs.length === samples.length)
      adapter.dispose()
    }

    // ── M6: ImageRequestTarget 4-field DSH 0.4 contract + mixed trailing user messages (image + file) ──
    {
      const imgRef = makeImageRef('pic.png', PNG_1X1, 3000, 1200)
      const target = buildImageRequestTarget(imgRef)
      const filesMap = new Map([[imgRef.attachmentId, PNG_1X1]])
      const note = makeFileRef('note.txt', 'hello')
      filesMap.set(note.attachmentId, note._buf)
      const imageCalls = []
      const t = new ScriptTransport()
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        resolveAttachments: () => makeAttachmentsService(filesMap, { imageCalls, strictTarget: true }),
        transport: () => t,
      })
      const apiTarget = adapter.imageRequestTarget(PROVIDER_ID, 'neon', imgRef)
      assert.deepEqual(apiTarget, target)
      assert.equal(apiTarget.width, 2048)
      assert.equal(apiTarget.height, 1200)
      assert.ok(apiTarget.maxImageBytes > 0 && apiTarget.imageTargetBytes > 0 && apiTarget.imageTargetBytes <= apiTarget.maxImageBytes)

      await collect(adapter, req([
        userMsg('u1', [{ type: 'image', attachment: imgRef }]),
        userMsg('u2', [{ type: 'file', attachment: { attachmentId: note.attachmentId, name: note.name, bytes: note.bytes } }]),
      ]))
      const prompt = t.requests.find((r) => r.method === 'session/prompt').params.prompt
      check(
        'M6 imageRequestTarget satisfies DSH 0.4 4-field check & mixed consecutive user image+file both sent',
        imageCalls.length === 1 && prompt.some((b) => b.type === 'image' && b.mimeType === 'image/png') && prompt.some((b) => b.type === 'resource' && b.resource.text === 'hello'),
      )
      adapter.dispose()
    }

    // ── M7: File count (>8) & byte limits (>2 MiB single / >4 MiB total, including streaming abort) ──
    {
      const big = Buffer.alloc(MAX_PROMPT_FILE_BYTES + 1, 0x61)
      const bigRef = { attachmentId: sha256(big), name: 'big.txt', bytes: big.length }
      // Even when declared bytes lies as 10 bytes, streaming enforcement MUST stop mid-stream
      const liedRef = { attachmentId: sha256(big), name: 'lied.txt', bytes: 10 }
      const filesMap = new Map([[bigRef.attachmentId, big]])
      const t = new ScriptTransport()
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        resolveAttachments: () => makeAttachmentsService(filesMap),
        transport: () => t,
      })
      const manyFiles = Array.from({ length: MAX_PROMPT_FILES + 1 }, (_, i) => ({ attachmentId: `sha256:${String(i).padStart(64, '0')}`, name: `f${i}.txt`, bytes: 1 }))
      await assert.rejects(() => collect(adapter, req([userMsg('u1', manyFiles.map((attachment) => ({ type: 'file', attachment })))])), { code: ERROR_CODES.PROMPT_TOO_LARGE })
      await assert.rejects(() => collect(adapter, req([userMsg('u1', [{ type: 'file', attachment: bigRef }])])), { code: ERROR_CODES.PROMPT_TOO_LARGE })
      await assert.rejects(() => collect(adapter, req([userMsg('u1', [{ type: 'file', attachment: liedRef }])])), { code: ERROR_CODES.PROMPT_TOO_LARGE })
      check('M7 file count/single/stream byte limits throw PROMPT_TOO_LARGE with zero prompt', t.requests.filter((r) => r.method === 'session/prompt').length === 0)
      adapter.dispose()
    }

    // ── M8: Catalog inputModalities never contains 'file', 4-state descriptions ──
    {
      const entries = [{ id: 'neon', name: 'Neon', efforts: [] }]
      const c1 = modelInfo(PROVIDER_ID, 'neon', entries, { image: true, embeddedContext: true })
      const c2 = modelInfo(PROVIDER_ID, 'neon', entries, { image: true, embeddedContext: false })
      const c3 = modelInfo(PROVIDER_ID, 'neon', entries, { image: false, embeddedContext: true })
      const c4 = modelInfo(PROVIDER_ID, 'neon', entries, { image: false, embeddedContext: false })
      check(
        'M8 modelInfo inputModalities strictly text/image (no file) & 4-state descriptions accurate',
        JSON.stringify(c1.inputModalities) === '["text","image"]' && c1.description === MODEL_DESCRIPTION_MULTIMODAL && !c1.description.includes('不支持文件') &&
          JSON.stringify(c2.inputModalities) === '["text","image"]' && c2.description === MODEL_DESCRIPTION_VISION &&
          JSON.stringify(c3.inputModalities) === '["text"]' && c3.description === MODEL_DESCRIPTION_FILES && !c3.description.includes('不支持文件') &&
          JSON.stringify(c4.inputModalities) === '["text"]' && c4.description === MODEL_DESCRIPTION,
      )
    }

    // ── R1 (t5): DSH 0.4 projected file-handle boundaryEntries stores hash+rawHash and trims [u1_projected, u2_new] ──
    {
      const stateFile = path.join(temp, 'r1-projected-trim.json')
      const doc = makeFileRef('old-proj.md', 'OLD-PROJ-SECRET')
      const doc2 = makeFileRef('new-proj.md', 'NEW-PROJ-CONTENT')
      const filesMap = new Map([
        [doc.attachmentId, doc._buf],
        [doc2.attachmentId, doc2._buf],
      ])
      const fileCalls = []
      const projectedU1 = userMsg('u1', [
        { type: 'text', text: 'old-proj-body-MUST-NOT-RESEND' },
        { type: 'text', text: makeHandleText(doc, 'C:\\host-a\\old-proj.md') },
      ])
      const rawU1 = userMsg('u1', [
        { type: 'text', text: 'old-proj-body-MUST-NOT-RESEND' },
        { type: 'file', attachment: { attachmentId: doc.attachmentId, name: doc.name, bytes: doc.bytes } },
      ])
      const projectedU2 = userMsg('u2', [
        { type: 'text', text: 'new-proj-body-SEND' },
        { type: 'text', text: makeHandleText(doc2, 'C:\\host-a\\new-proj.md') },
      ])
      const rawU2 = userMsg('u2', [
        { type: 'text', text: 'new-proj-body-SEND' },
        { type: 'file', attachment: { attachmentId: doc2.attachmentId, name: doc2.name, bytes: doc2.bytes } },
      ])
      const fakeSession = {
        deriveMessages: () => [rawU1, rawU2],
        snapshotEvents: () => [
          { type: 'user/message', data: rawU1 },
          { type: 'user/message', data: rawU2 },
        ],
      }
      const transports = []
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: stateFile,
        resolveAttachments: () => makeAttachmentsService(filesMap, { fileCalls }),
        resolveSessionFiles: (sid, ids, hints) => extractSessionFilesFromSession(fakeSession, ids, hints),
        transport: () => {
          const t = new ScriptTransport({ failPrompt: transports.length === 0, sessionIdPrefix: `r1-${transports.length + 1}` })
          transports.push(t)
          return t
        },
      })
      await collect(adapter, req([projectedU1]))
      const afterFail = JSON.parse(readFileSync(stateFile, 'utf8')).sessions['dsh-mm-1']
      const b0 = afterFail.inFlight?.boundaryEntries?.[0]
      check(
        'R1 projected file boundaryEntry stores both hash and rawHash (different semantic domains)',
        afterFail.inFlight?.boundaryEntries?.length === 1 &&
          b0?.id === 'u1' &&
          typeof b0?.hash === 'string' && b0.hash !== '' &&
          typeof b0?.rawHash === 'string' && b0.rawHash !== '' &&
          b0.hash !== b0.rawHash,
        JSON.stringify(b0),
      )

      const callsBeforeT2 = fileCalls.length
      await collect(adapter, req([projectedU1, projectedU2]))
      const p2 = transports[1].requests.filter((r) => r.method === 'session/prompt')
      const p2Text = p2[0]?.params?.prompt?.[0]?.text ?? ''
      const p2Res = p2[0]?.params?.prompt?.filter((b) => b.type === 'resource') ?? []
      const t2Calls = fileCalls.slice(callsBeforeT2)
      check(
        'R1 [u1_projected_file_failed, u2_new] trims u1 body and file handle completely',
        transports.length === 2 &&
          p2.length === 1 &&
          !p2Text.includes('old-proj-body-MUST-NOT-RESEND') &&
          p2Text.includes('new-proj-body-SEND') &&
          p2Res.length === 1 &&
          p2Res[0].resource.text === 'NEW-PROJ-CONTENT' &&
          t2Calls.length === 1 &&
          t2Calls[0].attachmentId === doc2.attachmentId,
        JSON.stringify({ p2Text, resCount: p2Res.length, t2Calls: t2Calls.map((c) => c.name) }),
      )
      adapter.dispose()
    }

    // ── R2 (t5): boundaryEntries stores only primary messages; Turn1 [u1, rc1] -> Turn2 [u1, u2, rc2] & [u1, u2] ──
    {
      for (const variant of ['with-rc2', 'without-rc2']) {
        const stateFile = path.join(temp, `r2-${variant}.json`)
        const transports = []
        const adapter = new AgyAcpAdapter({
          cwd: temp,
          nativeStateFile: stateFile,
          transport: () => {
            const t = new ScriptTransport({ failPrompt: transports.length === 0, sessionIdPrefix: `r2-${variant}-${transports.length + 1}` })
            transports.push(t)
            return t
          },
        })
        const u1 = userMsg('u1', 'turn1-MUST-NOT-RESEND')
        const rc1 = userMsg('rc1', 'runtime=1', { source: { kind: 'runtime-context' } })
        const u2 = userMsg('u2', 'turn2-ONLY-SEND')
        const rc2 = userMsg('rc2', 'runtime=2', { source: { kind: 'runtime-context' } })
        await collect(adapter, req([u1, rc1]))
        const afterFail = JSON.parse(readFileSync(stateFile, 'utf8')).sessions['dsh-mm-1']
        const storedBoundary = afterFail.inFlight?.boundaryEntries ?? []
        const turn2Msgs = variant === 'with-rc2' ? [u1, u2, rc2] : [u1, u2]
        await collect(adapter, req(turn2Msgs))
        const p2Text = transports[1].requests.filter((r) => r.method === 'session/prompt')[0]?.params?.prompt?.[0]?.text ?? ''
        check(
          `R2 boundaryEntries omits runtime-context and trims u1 for ${variant}`,
          storedBoundary.length === 1 &&
            storedBoundary[0].id === 'u1' &&
            storedBoundary[0].isRuntimeContext === undefined &&
            transports.length === 2 &&
            !p2Text.includes('turn1-MUST-NOT-RESEND') &&
            p2Text.includes('turn2-ONLY-SEND'),
          JSON.stringify({ storedBoundary, p2Text }),
        )
        adapter.dispose()
      }
    }

    // ── R3 (t5): committedIds checked on non-runtime-context primary entry in both inFlight and tombstone ──
    {
      const rc1 = userMsg('rc1', 'time=999', { source: { kind: 'runtime-context' } })
      const u0 = userMsg('u0', 'already-committed-input')

      const inFlightFile = path.join(temp, 'r3-inflight.json')
      writeFileSync(inFlightFile, JSON.stringify({
        version: 1,
        sessions: {
          'dsh-mm-1': {
            acpSessionId: 'r3-old-1',
            cwd: temp,
            model: 'neon',
            history: [{ role: 'user', id: 'u0', hash: sha256('already-committed-input') }],
            inFlight: {
              turnKey: 'r3-tk',
              messageHash: sha256('u1-failed'),
              lastUserHash: sha256('u1-failed-last'),
              boundaryEntries: [{ id: 'u1', hash: sha256('u1-entry') }],
              committedUserIds: ['u0'],
              status: 'acceptance_unknown',
            },
          },
        },
      }), 'utf8')
      let r3InFlightTransports = 0
      const r3InFlightAdapter = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: inFlightFile,
        transport: () => { r3InFlightTransports += 1; return new ScriptTransport() },
      })
      await assert.rejects(() => collect(r3InFlightAdapter, req([u0, rc1])), { code: ERROR_CODES.HISTORY_REPLAYED })
      r3InFlightAdapter.dispose()

      const tombFile = path.join(temp, 'r3-tombstone.json')
      writeFileSync(tombFile, JSON.stringify({
        version: 1,
        sessions: {
          'dsh-mm-1': {
            rebaseline: true,
            resetAt: Date.now(),
            reasonCode: ERROR_CODES.ACCEPTANCE_UNKNOWN,
            previousAcpSessionId: 'r3-old-2',
            cwd: temp,
            lastCommittedUserId: 'u0',
            committedUserIds: ['u0'],
            consecutiveRebaselines: 1,
            rebaselineCount: 1,
            blockedInFlight: {
              messageHash: sha256('u1-failed'),
              lastUserHash: sha256('u1-failed-last'),
              boundaryEntries: [{ id: 'u1', hash: sha256('u1-entry') }],
              committedUserIds: ['u0'],
            },
          },
        },
      }), 'utf8')
      let r3TombTransports = 0
      const r3TombAdapter = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: tombFile,
        transport: () => { r3TombTransports += 1; return new ScriptTransport() },
      })
      await assert.rejects(() => collect(r3TombAdapter, req([u0, rc1])), { code: ERROR_CODES.HISTORY_REPLAYED })
      r3TombAdapter.dispose()

      check(
        'R3 [u0_committed, rc1] rejected with AGY_ACP_HISTORY_REPLAYED in both inFlight and tombstone (zero transports)',
        r3InFlightTransports === 0 && r3TombTransports === 0,
        `inFlight=${r3InFlightTransports} tombstone=${r3TombTransports}`,
      )
    }

    // ── R4 (t5): hints.length > 0 with missing sessionId fails closed with FILE_UNAVAILABLE and logger.warn ──
    {
      const doc = makeFileRef('no-sid.md', 'SHOULD-NOT-SEND')
      const filesMap = new Map([[doc.attachmentId, doc._buf]])
      const logs = []
      const t = new ScriptTransport()
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        logger: { warn: (m) => logs.push(String(m)) },
        resolveAttachments: () => makeAttachmentsService(filesMap),
        resolveSessionFiles: () => [{ messageId: 'u1', blockIndex: 0, attachment: { attachmentId: doc.attachmentId, name: doc.name, bytes: doc.bytes } }],
        transport: () => t,
      })
      await assert.rejects(
        () => collect(adapter, req([userMsg('u1', [{ type: 'text', text: makeHandleText(doc) }])], { sessionId: '' })),
        { code: ERROR_CODES.FILE_UNAVAILABLE },
      )
      check(
        'R4 projected file handle without sessionId logs warn and throws FILE_UNAVAILABLE with zero prompt',
        t.requests.filter((r) => r.method === 'session/prompt').length === 0 &&
          logs.some((l) => l.includes('session_id_missing') && l.includes(ERROR_CODES.FILE_UNAVAILABLE)),
        JSON.stringify(logs),
      )
      adapter.dispose()
    }

    // ── R5 (t5): Legacy 0.8.3 ledger + [u2_same, rc1] rejected by ACCEPTANCE_UNKNOWN (uses last primary text sha256) ──
    {
      const legacyFile = path.join(temp, 'r5-legacy-rc.json')
      const sameTextHash = createHash('sha256').update('legacy-same').digest('hex')
      writeFileSync(legacyFile, JSON.stringify({
        version: 1,
        sessions: {
          'dsh-mm-1': {
            acpSessionId: 'old-legacy-rc',
            cwd: temp,
            model: 'neon',
            inFlight: { turnKey: 'tk-leg-rc', user: { role: 'user', id: 'u1', hash: sameTextHash }, status: 'acceptance_unknown' },
          },
        },
      }), 'utf8')
      let legacyRcTransports = 0
      const adapter = new AgyAcpAdapter({
        cwd: temp,
        nativeStateFile: legacyFile,
        transport: () => { legacyRcTransports += 1; return new ScriptTransport() },
      })
      const rc1 = userMsg('rc1', 'time=123', { source: { kind: 'runtime-context' } })
      await assert.rejects(
        () => collect(adapter, req([userMsg('u2', 'legacy-same'), rc1])),
        { code: ERROR_CODES.ACCEPTANCE_UNKNOWN },
      )
      const transportsAfterReject = legacyRcTransports
      await collect(adapter, req([userMsg('u2', 'legacy-new'), rc1]))
      check(
        'R5 legacy 0.8.3 ledger rejects [u2_same, rc1] with ACCEPTANCE_UNKNOWN and allows [u2_new, rc1]',
        transportsAfterReject === 0 && legacyRcTransports === 1,
        `afterReject=${transportsAfterReject} afterNew=${legacyRcTransports}`,
      )
      adapter.dispose()
    }
  } finally {
    try { rmSync(temp, { recursive: true, force: true }) } catch {}
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runNativeMultimodalRebaselineTests()
}
