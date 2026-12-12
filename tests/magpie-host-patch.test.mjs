import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  patchServiceForMagpieHost,
  patchChannelRuntimeForMagpieHost,
  patchChannelWorkerForMagpieHost,
} from '../scripts/ofm-magpie-host-patch.mjs';

const snapshot = rel => fs.readFileSync(new URL(`../vendor/ofm/${rel}`, import.meta.url), 'utf8');

// Minimal stand-ins, using the exact upstream lines the patches target.
const SERVICE = `export async function startStandalone({
  dataDir = resolveStandaloneDataDir(), host = '127.0.0.1', port,
  logger = console, refresh = true, probe, lanEnabled, lanPort,
} = {}) {
  try {
    eac = createStandaloneEac({
      dataDir,
      onSaved: () => {},
    })
    magpieEngine = createMagpieEngine({ dataDir, logger })
    let extensionHookRuntime = null
    magpieModels = createMagpieModels({
      engine: magpieEngine, stats: stores.stats, logger,
      onChanged: () => runtime?.syncAggregateCatalog?.(),
      extensionRuntime: () => extensionHookRuntime,
    })
    management.setPort(listener.port)
    settings.update({ standalonePort: listener.port })
    settings.flush()
    if (!optionalWorkbench && settings.get().magpieEnabled === true) {
      void magpieEngine.start()
    }
    channels = await createChannelRuntime({
      dataDir, logger, stats: stores.stats,
      onCatalogChanged: () => runtime?.syncAggregateCatalog(),
    })
  } catch (error) { throw error }
}
`

const RUNTIME = `export async function createChannelRuntime({ dataDir, logger = console, stats, onCatalogChanged = () => {} }) {
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
    workerData: { dataDir },
  })
}
`

const WORKER = `import { parentPort, workerData } from 'node:worker_threads'
import {
  apply, toGenerateOptions,
  toOpenAiModels,
} from './business.mjs'
export const x = 1
`

test('service patch runs as a Magpie guest and keeps EAC plus the port guard', () => {
  const out = patchServiceForMagpieHost(SERVICE)
  assert.match(out, /magpieEngine = null/)
  assert.match(out, /magpieModels = null/)
  assert.doesNotMatch(out, /magpieEngine = createMagpieEngine/)
  assert.doesNotMatch(out, /magpieModels = createMagpieModels/)
  assert.match(out, /eacCredential, channelBusiness,/)
  assert.match(out, /dataDir, credentialOf: eacCredential,/)
  assert.match(out, /dataDir, logger, stats: stores\.stats, channelBusiness,/)
  assert.match(out, /listener\.port === requestedPort/)
  assert.match(out, /magpieEngine && settings\.get\(\)\.magpieEnabled/)
})

test('service patch is idempotent and refuses a moved anchor', () => {
  const once = patchServiceForMagpieHost(SERVICE)
  assert.equal(patchServiceForMagpieHost(once), once)
  assert.throws(() => patchServiceForMagpieHost(SERVICE.replace('magpieEngine = createMagpieEngine({ dataDir, logger })', '')), /anchor matched 0 time/)
})

test('channel runtime forwards the selected bundle into the Worker', () => {
  const out = patchChannelRuntimeForMagpieHost(RUNTIME)
  assert.match(out, /onCatalogChanged = \(\) => \{\}, businessPath \}/)
  assert.match(out, /workerData: \{ dataDir, businessPath \}/)
  assert.equal(patchChannelRuntimeForMagpieHost(out), out)
})

test('worker imports the bundle the host selected, keeping every binding', () => {
  const out = patchChannelWorkerForMagpieHost(WORKER)
  assert.match(out, /^const \{$/m)
  assert.match(out, /workerData\.businessPath \?\? new URL\('\.\/business\.mjs', import\.meta\.url\)\.href/)
  // Every original binding survives the rewrite.
  for (const name of ['apply', 'toGenerateOptions', 'toOpenAiModels']) assert.ok(out.includes(name), name)
  // The plain import of `node:worker_threads` is untouched.
  assert.match(out, /^import \{ parentPort, workerData \} from 'node:worker_threads'$/m)
  assert.equal(patchChannelWorkerForMagpieHost(out), out)
})

test('the shipped snapshot carries all three adaptations', () => {
  const service = snapshot('packages/standalone/service.mjs')
  assert.match(service, /magpieEngine = null/)
  assert.doesNotMatch(service, /magpieEngine = createMagpieEngine/)
  assert.match(service, /eacCredential, channelBusiness,/)
  assert.match(service, /listener\.port === requestedPort/)
  assert.match(snapshot('packages/standalone/channels/runtime.mjs'), /businessPath/)
  assert.match(snapshot('packages/standalone/channels/worker.mjs'), /workerData\.businessPath/)
})

test('the snapshot ships no engine binary and no sealed credential material', () => {
  const dir = new URL('../vendor/ofm/', import.meta.url);
  assert.equal(fs.existsSync(new URL('vendor/magpie/bin', dir)), false);
  assert.equal(fs.existsSync(new URL('src/engine-parts', dir)), false);
  assert.equal(fs.existsSync(new URL('src/vault-data.js', dir)), false);
  assert.equal(fs.existsSync(new URL('src/vault-anchor.js', dir)), false);
  const vault = snapshot('src/vault.js');
  assert.ok(!vault.includes('LANE_SEAL') && !vault.includes('crypto'));
})
