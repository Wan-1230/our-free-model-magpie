// Adapt the pinned upstream runtime to run as a guest inside the Magpie host.
//
// The upstream product is its own application: it embeds a Magpie engine
// (`createMagpieEngine`) and reads the channel bundle from its own tree. Inside
// this plugin the roles are reversed — Magpie is the host and this service is a
// child process — so two things must change:
//
//   1. the embedded engine must not be constructed at all. Constructing it is
//      harmless by itself, but it makes the service advertise a "model
//      workspace" page that would start a second, nested Magpie. The plugin does
//      not ship the 101 MB engine binary, so the page could never work anyway.
//   2. the channel bundle must be injectable, so `channelBusinessUrl` keeps
//      pointing the Worker at the verified download instead of the vendored copy.
//
// Both edits are line-ending agnostic and fail closed: if an anchor is missing
// the transformation throws rather than silently producing a half-adapted file.

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function insertBefore(source, anchorLines, insertLines, label) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const pattern = new RegExp(anchorLines.map(escapeRegExp).join('\\r?\\n'), 'g')
  const hits = [...source.matchAll(pattern)]
  if (hits.length !== 1) {
    throw new Error(`magpie host patch: ${label} anchor matched ${hits.length} time(s), expected exactly 1`)
  }
  return source.replace(pattern, [...insertLines, ...anchorLines].join(newline))
}

function replaceExactly(source, fromLines, toLines, label) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const pattern = new RegExp(fromLines.map(escapeRegExp).join('\\r?\\n'), 'g')
  const hits = [...source.matchAll(pattern)]
  if (hits.length !== 1) {
    throw new Error(`magpie host patch: ${label} anchor matched ${hits.length} time(s), expected exactly 1`)
  }
  return source.replace(pattern, () => toLines.join(newline))
}

/**
 * service.mjs: stop creating the embedded engine and accept a channel bundle.
 *
 * @param {string} source pristine `packages/standalone/service.mjs`
 * @returns {string} the adapted source
 */
export function patchServiceForMagpieHost(source) {
  if (source.includes('magpieEngine = null') && source.includes('magpieModels = null')
      && source.includes('channelBusiness,') && source.includes('credentialOf: eacCredential')) return source
  let out = source

  // 1. No embedded Magpie engine: the host already provides one.
  out = replaceExactly(out, [
    '    magpieEngine = createMagpieEngine({ dataDir, logger })',
  ], [
    '    // Magpie is the host here; a nested engine would be a second copy.',
    '    magpieEngine = null',
  ], 'embedded engine construction')

  // `createMagpieModels` reads `engine.status()` eagerly, so a null engine has
  // to pair with a null model runtime. `combineSubscriptionRuntimes` filters
  // falsy entries, and management answers "workspace unavailable" when the
  // engine is absent, which is the intended behaviour inside this host.
  out = replaceExactly(out, [
    '    magpieModels = createMagpieModels({',
    '      engine: magpieEngine, stats: stores.stats, logger,',
    '      onChanged: () => runtime?.syncAggregateCatalog?.(),',
    '      extensionRuntime: () => extensionHookRuntime,',
    '    })',
  ], [
    '    magpieModels = null',
  ], 'embedded model runtime construction')

  // The resume block dereferences the engine handle; there is none here.
  out = replaceExactly(out, [
    '    if (!optionalWorkbench && settings.get().magpieEnabled === true) {',
  ], [
    '    if (!optionalWorkbench && magpieEngine && settings.get().magpieEnabled === true) {',
  ], 'workspace resume guard')

  // 2. The Worker must load the verified channel bundle the plugin selected.
  // 3. The EAC lane keeps its credential hook: the plugin installs the original
  //    EAC source into a private cache, and 3.0.5 dropped the parameter that
  //    let the host hand it in. `setup` no longer exists upstream, so only the
  //    credential function is restored.
  out = replaceExactly(out, [
    'export async function startStandalone({',
    '  dataDir = resolveStandaloneDataDir(), host = \'127.0.0.1\', port,',
    '  logger = console, refresh = true, probe, lanEnabled, lanPort,',
  ], [
    'export async function startStandalone({',
    '  dataDir = resolveStandaloneDataDir(), host = \'127.0.0.1\', port,',
    '  logger = console, refresh = true, probe, lanEnabled, lanPort,',
    '  eacCredential, channelBusiness,',
  ], 'standalone signature')

  out = replaceExactly(out, [
    '    eac = createStandaloneEac({',
    '      dataDir,',
  ], [
    '    eac = createStandaloneEac({',
    '      dataDir, credentialOf: eacCredential,',
  ], 'eac construction')

  out = replaceExactly(out, [
    '    channels = await createChannelRuntime({',
    '      dataDir, logger, stats: stores.stats,',
  ], [
    '    channels = await createChannelRuntime({',
    '      dataDir, logger, stats: stores.stats, channelBusiness,',
  ], 'channel runtime call')

  // 4. Upstream 3.0.5 regressed the port-ratchet guard that 2.2.0 carried: it
  //    now writes the bound port unconditionally, so one transient bind race
  //    permanently replaces the user's configured port. Restore the guard.
  out = replaceExactly(out, [
    '    management.setPort(listener.port)',
    '    settings.update({ standalonePort: listener.port })',
    '    settings.flush()',
  ], [
    '    management.setPort(listener.port)',
    '    // Do not turn a transient bind race into a permanent port ratchet.',
    '    if (requestedPort === 0 || listener.port === requestedPort) {',
    '      settings.update({ standalonePort: listener.port })',
    '      settings.flush()',
    '    }',
  ], 'port ratchet guard')

  return out
}

/**
 * runtime.mjs: forward the channel bundle path into the Worker.
 *
 * @param {string} source pristine `packages/standalone/channels/runtime.mjs`
 * @returns {string} the adapted source
 */
export function patchChannelRuntimeForMagpieHost(source) {
  if (source.includes('businessPath')) return source
  let out = replaceExactly(source, [
    'export async function createChannelRuntime({ dataDir, logger = console, stats, onCatalogChanged = () => {} }) {',
  ], [
    'export async function createChannelRuntime({ dataDir, logger = console, stats, onCatalogChanged = () => {}, businessPath }) {',
  ], 'runtime signature')
  out = replaceExactly(out, [
    '    workerData: { dataDir },',
  ], [
    '    workerData: { dataDir, businessPath },',
  ], 'worker data')
  return out
}

/**
 * worker.mjs: import the channel bundle the host selected, not the vendored one.
 *
 * @param {string} source pristine `packages/standalone/channels/worker.mjs`
 * @returns {string} the adapted source
 */
export function patchChannelWorkerForMagpieHost(source) {
  if (source.includes('workerData.businessPath')) return source
  const lines = source.split(/\r?\n/)
  const closeIndex = lines.findIndex(line => /^\}\s*from\s*['"]\.\/business\.mjs['"];?$/.test(line))
  if (closeIndex < 0) throw new Error('magpie host patch: worker business import anchor changed')
  // Walk back to the `import {` that opens this specific statement.
  let openIndex = -1
  for (let i = closeIndex - 1; i >= 0; i -= 1) {
    if (/^import\s*\{/.test(lines[i])) { openIndex = i; break }
    if (/^(?:import|const|let|var|function|export)\b/.test(lines[i])) break
  }
  if (openIndex < 0) throw new Error('magpie host patch: worker business import opening brace not found')
  lines[openIndex] = lines[openIndex].replace(/^import\s*\{/, 'const {')
  lines[closeIndex] = "} = await import(workerData.businessPath ?? new URL('./business.mjs', import.meta.url).href)"
  return lines.join(source.includes('\r\n') ? '\r\n' : '\n')
}
