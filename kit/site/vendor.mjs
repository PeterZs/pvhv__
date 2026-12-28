import { isUtf8 } from 'node:buffer'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../../', import.meta.url))
const studioName = 'web-style-studio'
const manifestPath = 'kit/VENDOR.json'
const lockDir = 'kit/paper-kit/.astro'
const required = [
  'package.json', 'package-lock.json', 'dist/theme.css', 'dist/fonts.css',
  ...['Geist-Variable.woff2', 'GeistMono-Variable.woff2', 'SCDream4.otf', 'SCDream6.otf',
    'LICENSE-S-Core-Dream.txt', 'LICENSE-S-Core-Dream.png', 'OFL-Geist.txt', 'SHA256SUMS']
    .map(name => 'assets/fonts/' + name),
  'paper-kit/astro.config.mjs', 'paper-kit/tsconfig.json',
  'paper-kit/scripts/build.mjs', 'paper-kit/scripts/stage-fonts.mjs',
  'paper-kit/content/cv.en.json', 'paper-kit/content/cv.ko.json',
]
const prefixes = ['layouts', 'components', 'lib', 'styles', 'scripts']
  .map(name => 'paper-kit/src/' + name + '/')
const fullSha = /^[0-9a-f]{40}$/
const isVendored = path => path === 'paper-kit/astro.shared.mjs' || required.includes(path) || prefixes.some(prefix => path.startsWith(prefix))
const isOwned = path => path === manifestPath || path.startsWith('kit/site/') ||
  /^kit\/paper-kit\/(content\/(project|ui)\.(en|ko)\.json$|src\/(pages|site)\/)/.test(path)

const docs = 'docs'
const stdio = ['ignore', 'pipe', 'pipe']
let localNames
export function gitEnv() {
  localNames ??= execFileSync('git', ['rev-parse', '--local-env-vars'], { stdio, encoding: 'utf8' }).trim().split('\n')
    .concat('GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS')
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !localNames.includes(name)))
}

export const printable = raw => isUtf8(raw) ? raw.toString() : raw.toString('latin1')
  .replace(/[^ -~]|\\/g, c => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'))

export function gitPath(raw) {
  if (!isUtf8(raw)) throw new Error(`Git reports a path that is not valid UTF-8: ${printable(raw)}. Rename or remove it, then retry.`)
  return raw.toString()
}

function git(directory, args) {
  return execFileSync('git', ['-C', directory, ...args], {
    env: gitEnv(), maxBuffer: 16 * 1024 * 1024, stdio,
  })
}

const paths = (bytes, keep = () => true) => bytes.toString('latin1').split('\0').filter(Boolean)
  .map(name => Buffer.from(name, 'latin1')).filter(raw => keep(raw.toString())).map(gitPath)

// Give a moved file back to its path and leave a separate copy at its kept path, which holds the bytes at every step.
// Return text for the error: empty, or why the file is only at its kept path.
export async function putBack(kept, target) {
  const [copy, original] = ['.copy', '.original'].map(suffix => join(dirname(kept), randomUUID() + suffix))
  try {
    await copyFile(kept, copy, constants.COPYFILE_EXCL)
    await link(kept, original)
    await rename(copy, kept)
    await link(original, target)
    await unlink(original).catch(() => {})
    return ''
  } catch (error) {
    await rename(original, kept).catch(() => {})
    await rm(copy, { force: true }).catch(() => {})
    return '; it could not be put back: ' + (error.code === 'EEXIST' ? 'another file is at ' + target : error.message)
  }
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const safePath = path => path.split('/').every(part => part && !['.', '..', '.git'].includes(part))

export const ignoreMissing = error => { if (error.code !== 'ENOENT') throw error }

async function directory(repo, path, create = false) {
  let current = repo
  for (const part of path.split('/')) {
    current = join(current, part)
    if (create) await mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(current)).isDirectory()) throw new Error('Expected directory: ' + current)
  }
}

export async function withSiteLock(repo, operation) {
  const lock = await open(join(repo, 'kit'), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await new Promise((done, reject) => {
      const child = spawn('flock', ['--exclusive', '3'], {
        stdio: ['ignore', 'ignore', 'inherit', lock.fd],
      })
      child.once('error', reject)
      child.once('exit', (code, signal) => {
        if (code === 0) done()
        else reject(new Error('flock exited with ' + (signal ?? code)))
      })
    })
    await directory(repo, lockDir).catch(ignoreMissing)
    return await operation(lock.fd)
  } finally {
    await lock.close()
  }
}

function validatePaths(files) {
  const errors = []
  for (const path of files) {
    if (!safePath(path) || !isVendored(path)) errors.push('Unexpected vendored path: ' + path)
  }
  for (const path of required) {
    if (!files.includes(path)) errors.push('Missing from vendor set: ' + path)
  }
  for (const prefix of prefixes) {
    if (!files.some(path => path.startsWith(prefix))) errors.push('Missing vendor tree: ' + prefix)
  }
  return errors
}

function studioPaths(studio, commit) {
  return paths(git(studio, ['ls-tree', '-r', '--name-only', '-z', commit]), isVendored).sort()
}

async function readRegular(repo, path) {
  await directory(repo, dirname(path))
  const target = join(repo, path)
  if (!(await lstat(target)).isFile()) throw new Error('Expected regular file: ' + path)
  return readFile(target)
}

async function readManifest(repo) {
  const bytes = await readRegular(repo, manifestPath)
  let manifest
  try { manifest = JSON.parse(bytes) } catch { throw new Error('Invalid kit/VENDOR.json') }
  if (manifest?.studio !== studioName || typeof manifest.commit !== 'string' || !fullSha.test(manifest.commit) ||
      !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    throw new Error('Invalid kit/VENDOR.json')
  }
  return { bytes, manifest }
}

async function unlistedFiles(repo, listed) {
  const errors = []
  const siteFiles = new Set(paths(git(repo, ['ls-files', '-co', '--exclude-standard', '-z', '--', 'kit', docs])))
  for (const path of siteFiles) {
    if (path.startsWith('kit/') && !isOwned(path) && !listed.has(path.slice(4)) &&
        await lstat(join(repo, path)).catch(ignoreMissing)) errors.push('Unlisted kit file: ' + path)
  }
  return errors
}

// The caller holds the site lock.
export async function checkVendor(repo, studio) {
  const { manifest } = await readManifest(repo)
  const files = Object.keys(manifest.files)
  const errors = validatePaths(files)
  const listed = new Set(files)
  errors.push(...await unlistedFiles(repo, listed))
  let expected
  if (studio) {
    expected = new Set(studioPaths(studio, manifest.commit))
    for (const path of expected) {
      if (!listed.has(path)) errors.push('Missing studio path from manifest: ' + path)
    }
  }
  for (const path of files) {
    if (!safePath(path) || !isVendored(path)) continue
    const recorded = manifest.files[path]
    if (typeof recorded !== 'string' || !/^[0-9a-f]{64}$/.test(recorded)) {
      errors.push('Invalid vendor hash: ' + path)
      continue
    }
    try {
      const bytes = await readRegular(repo, 'kit/' + path)
      if (digest(bytes) !== recorded) errors.push('Hash mismatch: ' + path)
      if (expected && (!expected.has(path) || !bytes.equals(git(studio, ['show', manifest.commit + ':' + path])))) {
        errors.push('Studio mismatch: ' + path)
      }
    } catch (error) {
      errors.push('Cannot verify ' + path + ': ' + (error.code ?? error.message))
    }
  }
  if (errors.length) throw new Error(errors.join('\n'))
  return manifest
}

async function update(repo, studio, ref) {
  const area = join(repo, lockDir)
  for (const name of await readdir(area).catch(ignoreMissing) ?? []) {
    if (!name.startsWith('replaced-') || !['incoming', 'kit'].every(part => existsSync(join(area, name, part)))) continue
    console.log(`An update that did not finish kept the files that it moved in ${lockDir}/${name}`)
  }
  const commit = git(studio, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
    .toString('utf8').trim()
  if (!fullSha.test(commit)) throw new Error('Invalid studio commit: ' + commit)
  const files = studioPaths(studio, commit)
  const errors = validatePaths(files)
  if (errors.length) throw new Error(errors.join('\n'))

  const incoming = new Map(files.map(path => [path, git(studio, ['show', commit + ':' + path])]))
  const hashes = Object.fromEntries(files.map(path => [path, digest(incoming.get(path))]))
  incoming.set('VENDOR.json', Buffer.from(JSON.stringify({ studio: studioName, commit, files: hashes }, null, 2) + '\n'))
  const previous = await readManifest(repo).catch(ignoreMissing)
  const listed = previous?.manifest.files ?? {}
  const names = new Set([...Object.keys(listed).filter(path => path !== 'VENDOR.json'), ...incoming.keys()])
  if (previous) listed['VENDOR.json'] = digest(previous.bytes)
  errors.push(...await unlistedFiles(repo, names))
  const changes = new Map()
  for (const path of names) {
    if (!incoming.has(path) && (!safePath(path) || !isVendored(path))) throw new Error('Unexpected vendored path: ' + path)
    const bytes = await readRegular(repo, 'kit/' + path).catch(ignoreMissing)
    if (bytes ? incoming.get(path)?.equals(bytes) : !incoming.has(path)) continue
    if (bytes && digest(bytes) !== listed[path]) {
      errors.push(Object.hasOwn(listed, path) ? `Changed kit file: kit/${path} differs from kit/VENDOR.json` : 'Unlisted kit file: kit/' + path)
    } else changes.set(path, bytes && listed[path])
  }
  if (errors.length) throw new Error([...errors, 'The update changed nothing. Move or restore these files, then repeat it.'].join('\n'))

  if (!changes.size) return
  await directory(repo, lockDir, true)
  const recovery = await mkdtemp(join(area, 'replaced-'))
  const temporary = join(recovery, 'incoming')
  const notice = 'Kept the replaced and removed files in ' + relative(repo, recovery)
  let moved = false
  try {
    await mkdir(temporary)
    for (const [path, bytes] of incoming) {
      if (changes.has(path)) await writeFile(join(temporary, digest(path)), bytes)
    }
    for (const [path, expected] of changes) {
      const target = join(repo, 'kit', path)
      if (expected) {
        const kept = join(recovery, 'kit', path)
        await mkdir(dirname(kept), { recursive: true, mode: 0o700 })
        await rename(target, kept)
        moved = true
        if (await readRegular(recovery, 'kit/' + path).then(digest, () => null) !== expected) {
          throw new Error(`kit/${path} changed during the update; its bytes are at ${kept}` + await putBack(kept, target))
        }
      }
      if (incoming.has(path)) {
        await directory(repo, dirname('kit/' + path), true)
        await link(join(temporary, digest(path)), target)
      }
    }
    if (moved) console.log(notice)
  } catch (error) {
    if (moved) error.message += '\n' + notice
    throw error
  } finally {
    if (!moved) await rm(recovery, { recursive: true, force: true }).catch(error => console.error(error.message))
  }
  return moved && temporary
}

async function main([command, ...args]) {
  const options = new Map()
  for (let index = 0; index < args.length; index += 2) {
    const [key, value] = args.slice(index, index + 2)
    if (!['--studio', '--commit'].includes(key) || options.has(key) || !value || value.startsWith('--')) break
    options.set(key, value)
  }
  const studio = options.get('--studio')
  const commit = options.get('--commit')
  if (options.size * 2 !== args.length ||
      !(command === 'check' && !commit || command === 'update' && studio && commit)) {
    throw new Error('Usage: node kit/site/vendor.mjs check [--studio <path>] | update --studio <path> --commit <sha>')
  }
  await withSiteLock(root, async () => {
    const marker = command === 'update' && await update(root, studio, commit)
    const manifest = await checkVendor(root, studio)
    console.log(`VENDOR: PASS (${Object.keys(manifest.files).length} files, studio ${manifest.commit})`)
    // Remove the marker last so a retry after any interruption still names the folder.
    if (marker) await rm(marker, { recursive: true, force: true }).catch(error => console.error(error.message))
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    for (const problem of error.message.split('\n')) console.error('VENDOR: ' + problem)
    process.exitCode = 1
  })
}
