import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { checkVendor, gitEnv, gitPath, prerender, printable, putBack, root, withSiteLock } from './vendor.mjs'

const pages = ['index.html', 'ko/index.html']
const directories = ['_astro', 'ko', 'fonts']
const outputPaths = ['index.html', ...directories]
const outputRoot = 'docs'
// Paths from the repository root; Git, the tree walk and publish messages use these.
const publishedPaths = outputPaths.map(name => `${outputRoot}/${name}`)
const publishedPages = pages.map(path => `${outputRoot}/${path}`)
// Folders above the walked trees; they also hold hand-made files, so publish lists them only for .git.
const outputParents = [outputRoot]
const stagingArea = 'kit/paper-kit/.astro'
const marker = '.paper-kit-output'
export const base = '/pvhv'
const fontPaths = ['Geist-Variable.woff2', 'GeistMono-Variable.woff2', 'SCDream4.otf', 'SCDream6.otf',
  'LICENSE-S-Core-Dream.txt', 'LICENSE-S-Core-Dream.png', 'OFL-Geist.txt', 'SHA256SUMS']
  .map(name => 'fonts/' + name)

export async function inventory(directory, names = outputPaths, checkDirectory = () => {}) {
  const files = new Map()
  async function visit(path) {
    const target = join(directory, path)
    const info = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) return
    if (path.split('/').includes('.git')) throw new Error('Git metadata in output: ' + path)
    if (info.isDirectory()) {
      checkDirectory(path)
      for (const child of (await readdir(target)).sort()) await visit(path + '/' + child)
    } else if (info.isFile()) {
      files.set(path, await readFile(target))
    } else {
      throw new Error('Expected regular output file or directory: ' + path)
    }
  }
  for (const name of names) await visit(name)
  return files
}

export function differences(expected, actual) {
  const problems = []
  for (const [path, bytes] of expected) {
    if (!actual.has(path)) problems.push('Missing: ' + path)
    else if (!bytes.equals(actual.get(path))) problems.push('Changed: ' + path)
  }
  for (const path of actual.keys()) {
    if (!expected.has(path)) problems.push('Extra: ' + path)
  }
  return problems
}

export async function validateStaging(stage, assets) {
  const staged = await inventory(stage, (await readdir(stage)).sort(), path => {
    if (!directories.includes(path) && !path.startsWith('_astro/')) {
      throw new Error('Unexpected staged directory: ' + path)
    }
  })
  const problems = []
  if (staged.get(marker)?.length !== 0) problems.push('Missing or invalid staging marker: ' + marker)
  staged.delete(marker)
  for (const path of staged.keys()) {
    if (!pages.includes(path) && !fontPaths.includes(path) && !path.startsWith('_astro/')) {
      problems.push('Unexpected staged file: ' + path)
    }
  }
  for (const page of pages) {
    if (!staged.get(page)?.length) problems.push('Missing or empty staged page: ' + page)
  }
  if (![...staged.keys()].some(path => path.startsWith('_astro/'))) problems.push('Missing staged _astro files')
  for (const path of fontPaths) {
    const expected = await readFile(join(assets, path))
    if (!staged.has(path)) problems.push('Missing staged font: ' + path)
    else if (!expected.equals(staged.get(path))) problems.push('Changed staged font: ' + path)
  }
  if (problems.length) throw new Error(problems.join('\n'))
  return staged
}

function build(stage, lock) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, ['kit/paper-kit/scripts/build.mjs'], {
      cwd: root,
      env: { ...process.env, PAPER_KIT_BASE: base, PAPER_KIT_ASSET_DIR: join(root, 'docs'), PAPER_KIT_OUT: stage },
      stdio: ['inherit', 'inherit', 'inherit', lock],
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) done()
      else reject(new Error('Paper kit build exited with ' + (signal ?? code)))
    })
  })
}

async function statIfPresent(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function committedOutput(root) {
  const stdio = ['ignore', 'pipe', 'pipe']
  const git = args => execFileSync('git', ['-C', root, '--literal-pathspecs', ...args, '--', outputRoot], {
    env: gitEnv(), maxBuffer: 64 * 1024 * 1024, stdio,
  })

  function* records(bytes) {
    for (let start = 0; start < bytes.length;) {
      const end = bytes.indexOf(0, start)
      const tab = bytes.indexOf(9, start)
      if (end < 0 || tab < 0 || tab >= end) throw new Error('unexpected Git output')
      const path = gitPath(bytes.subarray(tab + 1, end))
      // Decode all of docs, but publish only the generated paths.
      if (publishedPaths.some(name => path === name || path.startsWith(name + '/'))) yield [path, bytes.toString('ascii', start, tab).split(' ')]
      start = end + 1
    }
  }

  try {
    const index = new Map()
    for (const [path, [mode, oid, stage]] of records(git(['ls-files', '-s', '-z']))) {
      index.set(path, !index.has(path) && stage === '0' ? { mode, oid } : null)
    }
    const tracked = new Set()
    const committed = new Map()
    for (const [path, [mode, type, oid]] of records(git(['ls-tree', '-r', '-z', 'HEAD']))) {
      tracked.add(path)
      const entry = index.get(path)
      if (type === 'blob' && (mode === '100644' || mode === '100755') &&
          entry?.mode === mode && entry.oid === oid) {
        committed.set(path, { mode, oid })
      }
    }
    return { tracked, indexed: new Set(index.keys()), committed }
  } catch (error) {
    const message = error.stderr?.toString().trim() || error.message
    throw new Error('refusing to publish: cannot read the last commit: ' + message.split('\n')[0], { cause: error })
  }
}

async function matchesCommit(file, entry) {
  if (!entry) return false
  const info = await statIfPresent(file)
  if (!info?.isFile() || Boolean(info.mode & 0o100) !== (entry.mode === '100755')) return false
  const bytes = await readFile(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!bytes) return false
  const hash = createHash(entry.oid.length === 40 ? 'sha1' : 'sha256')
  return hash.update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === entry.oid
}

// Refuse the same entries as inventory without reading bytes, so unreadable strays pass.
// Return the folders that could not be listed; publish refuses one that holds output.
// Folders above the walked trees are listed only for .git.
async function checkOutputTrees(root) {
  const prefix = Buffer.from(resolve(root) + '/')
  const separator = Buffer.from('/')
  const gitEntry = Buffer.from('.git')
  const unlisted = []
  const ignoreUnavailable = error => {
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error
  }
  async function visit(path, name) {
    const target = Buffer.concat([prefix, path])
    let info
    try {
      info = await lstat(target)
    } catch (error) {
      ignoreUnavailable(error)
      if (error.code === 'ENOENT') return
    }
    // A listed .git name is refused even when its folder cannot be entered.
    if (name.equals(gitEntry)) throw new Error('Git metadata in output: ' + printable(path))
    if (!info) return
    if (info.isDirectory()) {
      const children = await readdir(target, { encoding: 'buffer' }).catch(error => {
        ignoreUnavailable(error)
        if (error.code !== 'ENOENT') unlisted.push({ path, code: error.code })
      })
      for (const child of (children ?? []).sort(Buffer.compare)) {
        await visit(Buffer.concat([path, separator, child]), child)
      }
    } else if (!info.isFile()) {
      throw new Error('Expected regular output file or directory: ' + printable(path))
    }
  }
  for (const parent of outputParents) {
    const path = Buffer.from(parent)
    const children = await readdir(Buffer.concat([prefix, path]), { encoding: 'buffer' }).catch(error => {
      ignoreUnavailable(error)
      if (error.code !== 'ENOENT') unlisted.push({ path, code: error.code })
    })
    if (children?.some(child => child.equals(gitEntry))) {
      throw new Error('Git metadata in output: ' + Buffer.concat([path, separator, gitEntry]).toString())
    }
  }
  for (const name of publishedPaths) await visit(Buffer.from(name), Buffer.from(basename(name)))
  return unlisted
}

// Callers hold the site lock. Tests replace take and beforeFinalCheck to simulate a save.
// staged maps paths below docs/ to bytes, as validateStaging returns them; messages name paths from the repository root.
export async function publish(root, staged, { signal, take = rename, beforeFinalCheck = async () => {} } = {}) {
  await requireDirectory(join(root, outputRoot))
  for (const directory of directories) await requireDirectory(join(root, outputRoot, directory))
  const files = new Map([...staged].map(([path, bytes]) => [`${outputRoot}/${path}`, bytes]))
  const area = resolve(root, stagingArea)
  if (await statIfPresent(area)) {
    const leftover = (await readdir(area)).find(name => name.startsWith('publish-'))
    if (leftover) {
      const kept = `${stagingArea}/replaced-${leftover.slice('publish-'.length)}`
      const location = (await statIfPresent(join(root, kept)))?.isDirectory()
        ? `; the files it moved are in ${kept}` : ''
      throw new Error(`refusing to publish: an earlier publish left ${stagingArea}/${leftover}; restore or remove it by hand${location}`)
    }
  }
  const unlisted = await checkOutputTrees(root)
  const { tracked, indexed, committed } = committedOutput(root)
  // A folder that cannot be listed may hide a .git entry or a link beside a published or committed file.
  const outputNames = [...files.keys(), ...tracked].map(path => Buffer.from(path))
  for (const { path, code } of unlisted) {
    const folder = Buffer.concat([path, Buffer.from('/')])
    if (outputNames.some(name => name.subarray(0, folder.length).equals(folder))) {
      throw new Error(`refusing to publish: cannot list ${printable(path)} (${code}), which holds published or committed files`)
    }
  }
  const steps = []
  const refusals = []
  const checkedAncestors = new Map()
  const removals = [...tracked].filter(path => !files.has(path))

  async function checkAncestors(path) {
    let ancestor = ''
    for (const part of path.split('/').slice(0, -1)) {
      ancestor = join(ancestor, part)
      if (!checkedAncestors.has(ancestor)) {
        const info = await statIfPresent(join(root, ancestor))
        checkedAncestors.set(ancestor, info)
        if (info && !info.isDirectory()) refusals.push(`refusing to publish: ${ancestor} is not a directory`)
      }
      const info = checkedAncestors.get(ancestor)
      if (!info) break
      if (!info.isDirectory()) return false
    }
    return true
  }

  // Install the referenced assets before replacing either HTML entry point.
  const order = [...files.keys()].filter(path => !publishedPages.includes(path)).concat(publishedPages.filter(path => files.has(path)))
  for (const path of order) {
    if (!await checkAncestors(path)) continue
    const target = join(root, path)
    const info = await statIfPresent(target)
    if (info && !info.isFile()) {
      refusals.push(`refusing to replace ${path}: it is not a regular file`)
      continue
    }
    const bytes = info && await readFile(target).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!bytes) {
      if (tracked.has(path) || indexed.has(path)) refusals.push(`refusing to replace ${path}: it has uncommitted changes`)
      else steps.push({ action: 'create', path })
    } else if (bytes.equals(files.get(path))) continue
    else if (await matchesCommit(target, committed.get(path))) steps.push({ action: 'replace', path })
    else {
      const reason = tracked.has(path) ? 'it has uncommitted changes' : 'it is not committed'
      refusals.push(`refusing to replace ${path}: ${reason}`)
    }
  }
  for (const path of removals) {
    if (!await checkAncestors(path)) continue
    const target = join(root, path)
    const info = await statIfPresent(target)
    if (!info) continue
    if (!info.isFile()) refusals.push(`refusing to remove ${path}: it is not a regular file`)
    else if (await matchesCommit(target, committed.get(path))) steps.push({ action: 'remove', path })
    else refusals.push(`refusing to remove ${path}: it has uncommitted changes`)
  }
  if (refusals.length) throw new Error([...refusals, 'Commit or restore these files, then rebuild.'].join('\n'))

  async function check() {
    const problems = []
    for (const [path, expected] of files) {
      const bytes = await readFile(join(root, path)).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!bytes) problems.push('Missing: ' + path)
      else if (!bytes.equals(expected)) problems.push('Changed: ' + path)
    }
    for (const path of removals) {
      if (await statIfPresent(join(root, path))) problems.push('Extra: ' + path)
    }
    if (problems.length) {
      throw new Error(['the output changed during publish; rerun the build:', ...problems].join('\n'))
    }
  }

  if (!steps.length) {
    await beforeFinalCheck()
    await check()
    return null
  }

  signal?.throwIfAborted()
  await mkdir(area, { recursive: true })
  const pending = await mkdtemp(join(area, 'publish-'))
  const incoming = join(pending, 'new')
  const kept = `${stagingArea}/replaced-${basename(pending).slice('publish-'.length)}`
  const recovery = resolve(root, kept)
  const keptDirectories = new Set()
  let moved = 0
  try {
    for (const { action, path } of steps) {
      if (action === 'remove') continue
      const source = join(incoming, path)
      await mkdir(dirname(source), { recursive: true })
      await writeFile(source, files.get(path))
    }
    for (const { action, path } of steps) {
      const target = join(root, path)
      if (action !== 'remove') await mkdir(dirname(target), { recursive: true })
      let taken
      if (action !== 'create') {
        if (!keptDirectories.size) {
          await mkdir(recovery, { mode: 0o700 })
          keptDirectories.add(recovery)
        }
        let parent = recovery
        for (const part of path.split('/').slice(0, -1)) {
          parent = join(parent, part)
          keptDirectories.add(parent)
        }
        await mkdir(parent, { recursive: true })
        taken = join(recovery, path)
        try {
          // Keep every original so late writes through open descriptors survive.
          await take(target, taken)
          moved++
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          if (action === 'remove') continue
          throw new Error(`refusing to replace ${path}: it changed during publish`)
        }
        let detail = ''
        const unchanged = await matchesCommit(taken, committed.get(path)).catch(error => {
          detail = ` (${error.message})`
          return false
        })
        if (!unchanged) {
          throw new Error(`refusing to ${action} ${path}: it changed during publish${detail}; its bytes are at ${taken}` + await putBack(taken, target))
        }
      }
      if (action === 'remove') continue
      try {
        await link(join(incoming, path), target)
      } catch (error) {
        const reason = error.code === 'EEXIST' ? 'a file appeared there during publish' : error.message
        if (taken) throw new Error(`refusing to replace ${path}: ${reason}; the committed file is at ${taken}`)
        throw new Error(`refusing to install ${path}: ${reason}`)
      }
    }

    await beforeFinalCheck()
    await check()
  } catch (error) {
    if (moved) error.message += `\nKept the replaced and removed files in ${kept}`
    throw error
  } finally {
    await rm(incoming, { recursive: true, force: true }).catch(() => {})
    await rmdir(pending).catch(() => {})
    if (!moved) {
      for (const directory of [...keptDirectories].reverse()) await rmdir(directory).catch(() => {})
    }
  }
  return moved ? kept : null
}

async function entries(directory) {
  return readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
}

async function requireDirectory(path) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (info && !info.isDirectory()) throw new Error('Expected directory: ' + path)
}

export async function cleanStagedFonts(kit) {
  const publicPath = join(kit, 'public')
  const generated = join(kit, '.generated')
  await requireDirectory(publicPath)
  await requireDirectory(generated)
  const unexpected = (await entries(publicPath)).find(entry => entry.name !== 'fonts' || !entry.isDirectory())
  if (unexpected) throw new Error('unexpected file in kit/paper-kit/public: ' + unexpected.name)
  const unknownFont = (await entries(join(publicPath, 'fonts')))
    .find(entry => !entry.isFile() || !fontPaths.includes('fonts/' + entry.name))
  if (unknownFont) throw new Error('unexpected file in kit/paper-kit/public/fonts: ' + unknownFont.name)
  const area = join(kit, '.astro')
  await mkdir(area, { recursive: true })
  let kept
  for (const path of ['fonts.css', ...fontPaths]) {
    const css = path === 'fonts.css'
    const file = join(css ? generated : publicPath, path)
    if (!await statIfPresent(file)) continue
    kept ??= await mkdtemp(join(area, 'replaced-'))
    const taken = join(kept, basename(path))
    await rename(file, taken)
    const source = join(kit, '..', css ? 'dist' : 'assets', path)
    const bytes = await readFile(source).catch(error => { if (error.code !== 'ENOENT') throw error })
    const expected = css && bytes ? Buffer.from(bytes.toString().replaceAll('../assets/fonts/', '/fonts/')) : bytes
    if (expected && (await lstat(taken)).isFile() && (await readFile(taken)).equals(expected)) await rm(taken)
  }
  if (kept && (await readdir(kept)).length) console.log('Kept staged files with other contents in ' + relative(root, kept))
  else if (kept) await rmdir(kept)
}

async function main(args) {
  const check = args.length === 1 && args[0] === '--check'
  if (args.length && !check) throw new Error('Usage: node kit/site/build.mjs [--check]')
  console.log('node ' + process.version)
  const npm = spawnSync('npm', ['--version'], { stdio: 'inherit' })
  if (npm.error) throw npm.error
  if (npm.status !== 0) throw new Error('npm --version exited with ' + (npm.signal ?? npm.status))
  const [major, minor, patch] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && (minor < 23 || (minor === 23 && patch < 4)))) {
    throw new Error('Node 22.23.4 or newer is required')
  }
  const docs = join(root, outputRoot)
  const abort = new AbortController()
  const interrupt = signal => abort.abort(new Error('Interrupted by ' + signal))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    await withSiteLock(root, async lock => {
      abort.signal.throwIfAborted()
      await checkVendor(root)
      if (!check) committedOutput(root)
      if (await statIfPresent(join(root, prerender))) {
        await mkdir(join(root, stagingArea), { recursive: true })
        const kept = await mkdtemp(join(root, stagingArea, 'replaced-'))
        await rename(join(root, prerender), join(kept, 'prerender'))
        console.log('Kept the files of a failed build in ' + relative(root, kept))
      }
      await requireDirectory(docs)
      for (const directory of directories) await requireDirectory(join(docs, directory))
      // Publish reads Git and the live files itself; only --check compares against this snapshot.
      const current = check ? await inventory(docs, undefined, path => {
        if (pages.includes(path)) throw new Error('Expected regular output file: ' + path)
      }) : undefined
      await cleanStagedFonts(join(root, 'kit/paper-kit'))
      const stage = await mkdtemp(join(tmpdir(), 'pvhv-site-'))
      try {
        await build(stage, lock)
        abort.signal.throwIfAborted()
        const staged = await validateStaging(stage, join(root, 'kit/assets'))
        abort.signal.throwIfAborted()
        if (check) {
          const problems = differences(staged, current)
          if (problems.length) throw new Error(problems.join('\n'))
        } else {
          const kept = await publish(root, staged, { signal: abort.signal })
          if (kept) console.log(`Kept the replaced and removed files in ${kept}`)
        }
        // The first turn can start after the poll for signals, the second cannot.
        await setImmediate()
        await setImmediate()
        abort.signal.throwIfAborted()
        console.log(`BUILD${check ? '-CHECK' : ''}: PASS (${staged.size} files)`)
      } finally {
        await rm(stage, { recursive: true, force: true }).catch(error => console.error(error.message))
      }
    })
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error('BUILD: ' + error.message)
    process.exitCode = 1
  })
}
