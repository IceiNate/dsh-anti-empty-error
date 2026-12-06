// Register anti-empty-error in a DSH profile.
// Three things: a `link:` dependency, a node_modules junction, and an explicit
// `insert` entry in the profile's cordis.patch.yml (no bundle discovery).
// Usage: node install-profile.cjs [profileDir]
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const profile = process.argv[2]
  || process.env.DSH_PROFILE_DIR
  || path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
const NAME = 'anti-empty-error'
const LEGACY = ['dsh-antidegen', 'dsh-anti-empty-error']
const source = path.resolve(__dirname).replace(/\\/g, '/')
const pkgPath = path.join(profile, 'package.json')
const patchPath = path.join(profile, 'cordis.patch.yml')

const manifest = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))

let changed = false
manifest.dependencies = manifest.dependencies || {}
for (const old of LEGACY) {
  if (old in manifest.dependencies) {
    delete manifest.dependencies[old]
    changed = true
    console.log('removed dependency', old)
  }
}
if (manifest.dependencies[NAME] !== `link:${source}`) {
  manifest.dependencies[NAME] = `link:${source}`
  changed = true
  console.log('set dependency', NAME)
}

// The plugin is inserted explicitly, so it must not also arrive as a bundle:
// two registrations would run the guard twice.
manifest.dsh = manifest.dsh || {}
manifest.dsh.profile = manifest.dsh.profile || {}
const sawBundles = manifest.dsh.profile.bundles || []
const bundles = sawBundles.filter((name) => name !== NAME && !LEGACY.includes(name))
if (bundles.length !== sawBundles.length) {
  changed = true
  console.log('removed bundle entry', NAME)
}
manifest.dsh.profile.bundles = bundles

if (changed) {
  const backup = pkgPath + '.bak-' + NAME
  try { fs.copyFileSync(pkgPath, backup); console.log('backup:', path.basename(backup)) } catch { /* nothing to back up */ }
  fs.writeFileSync(pkgPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log('manifest written')
} else {
  console.log('manifest unchanged')
}

// `existsSync` reports false for a dangling junction, so probe with lstat.
function removeLinkIfPresent(linkPath) {
  let entry
  try { entry = fs.lstatSync(linkPath) } catch { return false }
  if (!entry.isSymbolicLink() && !entry.isDirectory()) return false
  try {
    fs.unlinkSync(linkPath)
    return true
  } catch {
    try { fs.rmdirSync(linkPath); return true } catch { return false }
  }
}

for (const old of LEGACY) {
  const oldLink = path.join(profile, 'node_modules', old)
  if (removeLinkIfPresent(oldLink)) console.log('removed junction', old)
}
const link = path.join(profile, 'node_modules', NAME)
if (!fs.existsSync(link)) {
  removeLinkIfPresent(link)
  try {
    fs.symlinkSync(source, link, 'junction')
    console.log('created junction', NAME)
  } catch (error) {
    console.log('junction failed:', error.message)
  }
}

// The insert entry is what actually loads the plugin.
const block = [
  '- insert:',
  `    - id: ${NAME}`,
  `      name: ${NAME}`,
  '      config: {}',
  '',
].join('\n')
let patch = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : ''
const already = new RegExp(`^\\s*-\\s*id:\\s*['"]?${NAME}['"]?\\s*$`, 'm').test(patch)
  || new RegExp(`insert:[\\s\\S]{0,200}?id:\\s*['"]?${NAME}['"]?`, 'm').test(patch)
if (already) {
  console.log('insert entry already present')
} else {
  if (patch.length > 0 && !patch.endsWith('\n')) patch += '\n'
  fs.writeFileSync(patchPath, patch + block, 'utf8')
  console.log('appended insert entry to', path.basename(patchPath))
}

const { createRequire } = require('node:module')
const req = createRequire(pkgPath)
console.log('resolved:', req.resolve(NAME + '/package.json'))
const mod = req(NAME)
console.log('exports :', Object.keys(mod).join(', '))
console.log('bundles :', manifest.dsh.profile.bundles.join(', '))
