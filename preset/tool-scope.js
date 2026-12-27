/**
 * Remove every global tool from this preset's agent scope.
 *
 * The ACP text adapter rejects tool catalogs, so an empty preset `plugins: []`
 * is not enough: it would still inherit the root tool surface. In DSH 0.4.0 the
 * catalog is read through `tools.getAll()` (the old internal `tools.view()`
 * was removed) and `tools.restrict` remains the public scoped, reversible mask.
 */

export const name = 'antigravity-bridge-zero-tools'

export const inject = ['tools']

export function apply(ctx) {
  const tools = ctx.tools
  if (!tools || typeof tools.getAll !== 'function' || typeof tools.restrict !== 'function') return
  // DSH 0.4.0 refuses to let restrict() name the reserved PTC program entry.
  const names = tools
    .getAll()
    .map((tool) => tool?.name)
    .filter((name) => typeof name === 'string' && name !== '' && name !== 'run_code')
  if (names.length === 0) return
  ctx.effect(() => tools.restrict({ deny: [...new Set(names)] }))
}
