// Register dsh-anti-empty-error in a DSH profile: dependency + bundle + node_modules link.
// Equivalent to `dsh plugin --profile <name> add link:<this dir>`.
// Usage: node install-profile.cjs [profileDir]
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const profile = process.argv[2]
  || process.env.DSH_PROFILE_DIR
  || path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
const LEGACY = ['dsh-antidegen', 'anti-empty-error']
const NEW = 'dsh-anti-empty-error'
const source = path.resolve(__dirname).replace(/\\/g, '/')
const pkgPath = path.join(profile, 'package.json')

const raw = fs.readFileSync(pkgPath, 'utf8')
const manifest = JSON.parse(raw)

let changed = false
for (const OLD of LEGACY) {
  if (manifest.dependencies && OLD in manifest.dependencies) {
    delete manifest.dependencies[OLD]
    changed = true
    console.log('removed dependency', OLD)
  }
}
manifest.dependencies = manifest.dependencies || {}
if (manifest.dependencies[NEW] !== `link:${source}`) {
  manifest.dependencies[NEW] = `link:${source}`
  changed = true
  console.log('set dependency', NEW)
}

manifest.dsh = manifest.dsh || {}
manifest.dsh.profile = manifest.dsh.profile || {}
const bundles = (manifest.dsh.profile.bundles || []).filter((name) => !LEGACY.includes(name))
if (!bundles.includes(NEW)) {
  bundles.push(NEW)
  changed = true
  console.log('added bundle', NEW)
}
manifest.dsh.profile.bundles = bundles

if (changed) {
  const backup = pkgPath + '.bak-' + NEW
  try { fs.copyFileSync(pkgPath, backup); console.log('backup:', path.basename(backup)) } catch { /* first run: nothing to back up */ }
  fs.writeFileSync(pkgPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log('manifest written')
} else {
  console.log('manifest unchanged')
}

// Drop the old names entirely: dependency, bundle entry, and any leftover link.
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

for (const OLD of LEGACY) {
  const oldLink = path.join(profile, 'node_modules', OLD)
  if (removeLinkIfPresent(oldLink)) console.log('removed junction', OLD)
}
const newLink = path.join(profile, 'node_modules', NEW)
if (!fs.existsSync(newLink)) {
  removeLinkIfPresent(newLink)
  try {
    fs.symlinkSync(source, newLink, 'junction')
    console.log('created junction', NEW)
  } catch (error) {
    console.log('junction failed:', error.message)
  }
}

const { createRequire } = require('node:module')
const req = createRequire(path.join(profile, 'package.json'))
console.log('resolved:', req.resolve(NEW + '/package.json'))
const mod = req(NEW)
console.log('exports :', Object.keys(mod).join(', '))
console.log('bundles :', manifest.dsh.profile.bundles.join(', '))
