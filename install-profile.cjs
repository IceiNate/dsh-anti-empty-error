// Register anti-empty-error in a DSH profile through the bundle mechanism
// (DSH 0.4.0-rc.1).
//
// Two manifest edits: a `link:` dependency and the ordered
// `dsh.profile.bundles` entry. The launcher then applies the package's own
// `dsh.bundle.patch` (cordis.patch.yml) automatically, so no explicit insert
// is written to the profile's cordis.patch.yml any more. The junction is kept
// as a fallback so Node can resolve the package from the profile directory
// even when pnpm has not linked it yet.
//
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

// A bundle is listed in the profile's ordered bundle selection; the package's
// own `dsh.bundle.patch` supplies the row that loads the plugin. Do not also
// insert it by hand in cordis.patch.yml — that would register it twice.
manifest.dsh = manifest.dsh || {}
manifest.dsh.profile = manifest.dsh.profile || {}
const sawBundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : []
const bundles = sawBundles.filter((name) => name !== NAME && !LEGACY.includes(name))
if (!bundles.includes(NAME)) bundles.push(NAME)
if (JSON.stringify(bundles) !== JSON.stringify(sawBundles)) {
  changed = true
  console.log('set bundle selection', NAME)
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
    fs.mkdirSync(path.dirname(link), { recursive: true })
    fs.symlinkSync(source, link, 'junction')
    console.log('created junction', NAME)
  } catch (error) {
    console.log('junction failed:', error.message)
    process.exitCode = 1
  }
}

// Older versions of this script appended an explicit `insert` entry. With a
// bundle registered it is redundant; leave the user's patch alone but say so.
if (fs.existsSync(patchPath)) {
  const patch = fs.readFileSync(patchPath, 'utf8')
  const legacyInsert = new RegExp(`^\\s*-\\s*id:\\s*['"]?${NAME}['"]?\\s*$`, 'm').test(patch)
    || new RegExp(`insert:[\\s\\S]{0,200}?id:\\s*['"]?${NAME}['"]?`, 'm').test(patch)
  if (legacyInsert) {
    console.log('WARNING: found an explicit insert entry for', NAME, 'in', path.basename(patchPath))
    console.log('         remove it so the plugin is not loaded twice; the bundle patch now inserts it.')
  } else {
    console.log('no explicit insert entry needed in', path.basename(patchPath))
  }
}

const { createRequire } = require('node:module')
const req = createRequire(pkgPath)
console.log('resolved:', req.resolve(NAME + '/package.json'))
const mod = req(NAME)
console.log('exports :', Object.keys(mod).join(', '))
console.log('bundles :', manifest.dsh.profile.bundles.join(', '))
