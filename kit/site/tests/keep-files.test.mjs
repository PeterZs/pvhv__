import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { root } from '../vendor.mjs'

const out = 'docs'
const prefix = 'pvhv-keep-'
const area = 'kit/paper-kit/.astro'
const manifest = 'kit/VENDOR.json'
const long = 'x'.repeat(252) + '.js'
const old = join(out, '_astro/old.js')
const theme = 'dist/theme.css'
const added = 'paper-kit/src/lib/added.ts'
const shared = 'paper-kit/astro.shared.mjs'
const removed = 'paper-kit/src/components/Button.astro'
const build = ['kit/site/build.mjs']
const check = ['kit/site/vendor.mjs', 'check']
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const read = path => readFileSync(path, 'utf8')
const write = (path, bytes) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
}

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    env: clean, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  })
}

function commit(dir) {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'fixture')
  return git(dir, 'rev-parse', 'HEAD').toString().trim()
}

function site(t, same = false) {
  const dir = temporary(t)
  git(dir, 'init', '-q')
  cpSync(join(root, '.gitignore'), join(dir, '.gitignore'))
  cpSync(join(root, 'kit'), join(dir, 'kit'), {
    recursive: true, filter: path => !['node_modules', '.astro', '.generated', 'public'].includes(basename(path)),
  })
  const script = 'paper-kit/scripts/build.mjs'
  const stub = `
    import './stage-fonts.mjs'
    import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
    if (process.env.FAIL_BUILD) {
      mkdirSync('kit/.astro/.prerender/chunks', { recursive: true })
      writeFileSync('kit/.astro/.prerender/chunks/x.mjs', 'partial')
      if (process.env.FAIL_BUILD === 'exit') process.exit(1)
      process.kill(process.ppid, process.env.FAIL_BUILD)
      process.exit(0)
    }
    const out = process.env.PAPER_KIT_OUT + '/'
    mkdirSync(out, { recursive: true })
    for (const name of ['ko', '_astro']) mkdirSync(out + name)
    writeFileSync(out + '.paper-kit-output', '')
    for (const page of ['index.html', 'ko/index.html']) writeFileSync(out + page, '${same ? 'old' : 'new'}')
    writeFileSync(out + '_astro/shared.css', 'shared')
    if (!${same}) writeFileSync(out + '_astro/new.js', 'new')
    cpSync('kit/paper-kit/public/fonts', out + 'fonts', { recursive: true })
  `
  write(join(dir, 'kit', script), stub)
  const record = JSON.parse(read(join(dir, manifest)))
  record.files[script] = hash(stub)
  write(join(dir, manifest), JSON.stringify(record))
  for (const path of ['index.html', 'ko/index.html', '_astro/old.js']) write(join(dir, out, path), 'old')
  write(join(dir, out, '_astro/shared.css'), 'shared')
  cpSync(join(dir, 'kit/assets/fonts'), join(dir, out, 'fonts'), { recursive: true })
  commit(dir)
  return dir
}

function run(dir, args, preload = '', env = {}) {
  const file = join(dir, '.git', 'capture')
  const fd = openSync(file, 'w')
  try {
    const hook = `
      import fs from 'node:fs/promises'
      import { syncBuiltinESMExports } from 'node:module'
      import { resolve } from 'node:path'
      const { rename, link, readFile, rm, copyFile } = fs
      ${preload}
      syncBuiltinESMExports()
    `
    const options = preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(hook)] : []
    const child = spawnSync(process.execPath, [...options, ...args], {
      cwd: dir, stdio: ['ignore', fd, fd],
      // npm would otherwise put its compile cache in TMPDIR, which test 10 compares.
      env: { ...clean, NODE_DISABLE_COMPILE_CACHE: '1', ...env },
    })
    if (child.error) throw child.error
    return { status: child.status, signal: child.signal, output: read(file) }
  } finally {
    closeSync(fd)
    rmSync(file)
  }
}

function expect(result, status, ...messages) {
  assert.equal(result.status, status, result.output)
  for (const message of messages) assert.ok(result.output.includes(message), result.output)
  return result.output
}

function studio(t, extra) {
  const dir = site(t), source = temporary(t)
  git(source, 'init', '-q')
  for (const name of Object.keys(JSON.parse(read(join(dir, manifest))).files)) {
    write(join(source, name), readFileSync(join(dir, 'kit', name)))
  }
  if (extra) write(join(source, extra), 'old')
  const a = commit(source)
  if (extra) write(join(source, extra), 'new')
  write(join(source, theme), 'new theme')
  write(join(source, added), 'added')
  if (!existsSync(join(source, shared))) write(join(source, shared), 'export {}')
  rmSync(join(source, removed))
  const b = commit(source)
  const update = ref => ['kit/site/vendor.mjs', 'update', '--studio', source, '--commit', ref]
  expect(run(dir, update(a)), 0)
  return { dir, source, a: update(a), b: update(b), verify: [...check, '--studio', source] }
}

function snapshot(dir) {
  const files = new Map()
  function visit(path) {
    const info = lstatSync(path)
    const value = info.isFile() ? hash(readFileSync(path)) : info.isSymbolicLink() ? readlinkSync(path, 'buffer') : null
    files.set(path.toString('hex'), [info.mode, value])
    if (info.isDirectory()) {
      for (const name of readdirSync(path, { encoding: 'buffer' })) visit(Buffer.concat([path, Buffer.from('/'), name]))
    }
  }
  visit(Buffer.from(dir))
  return files
}

function edit(path, after = '') {
  return `
    const live = resolve(${JSON.stringify(path)})
    fs.rename = async (from, to) => {
      if (from !== live) return rename(from, to)
      await fs.writeFile(from, 'edited')
      await rename(from, to)
      ${after}
    }
  `
}

function keptFile(dir, output, path) {
  const folder = output.match(/Kept the replaced and removed files in (kit\/paper-kit\/\.astro\/replaced-\w+)/)?.[1]
  assert.ok(folder, output)
  const kept = join(dir, folder, path)
  assert.ok(output.includes(kept), output)
  assert.deepEqual(readdirSync(join(dir, area), { recursive: true }).filter(file => /\.(copy|original)$/.test(file)), [])
  return kept
}

function independent(live, kept) {
  assert.equal(read(live), 'edited')
  assert.equal(read(kept), 'edited')
  assert.notEqual(lstatSync(live).ino, lstatSync(kept).ino)
  writeFileSync(live, 'later')
  assert.equal(read(kept), 'edited')
}

test('a file that changes during publish returns as a file separate from its kept copy', async t => {
  for (const mode of ['normal', 'removal only', 'long name']) await t.test(mode, t => {
    const dir = site(t, mode === 'removal only')
    const path = mode === 'long name' ? join(out, '_astro', long) : old
    const live = join(dir, path)
    if (path !== old) {
      renameSync(join(dir, old), live)
      commit(dir)
    }
    chmodSync(live, 0o640)
    const before = lstatSync(live)
    const output = expect(run(dir, build, edit(path)), 1, 'changed during publish')
    const kept = keptFile(dir, output, path)
    assert.equal(lstatSync(live).ino, before.ino)
    assert.equal(lstatSync(live).mode, before.mode)
    independent(live, kept)
  })
})

const denied = `
  fs.link = (from, to) => {
    if (to === live) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    return link(from, to)
  }
`

test('the build says when it cannot put a file back', async t => {
  for (const [name, after, hook = ''] of [
    ['another file', "await fs.writeFile(from, 'newer')"],
    ['EACCES', 'await fs.chmod(to, 0)'],
    ['ENOSPC', '', `fs.copyFile = (from, to, flags) => {
      if (from.endsWith('/${old}')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      return copyFile(from, to, flags)
    }`],
    ['EPERM', '', denied],
    ['cleanup failed', '', denied + `fs.rm = async (path, options) => {
      if (options?.recursive && path.startsWith(process.env.TMPDIR + '/') && !path.startsWith(resolve('kit') + '/')) throw new Error('cleanup failed')
      return rm(path, options)
    }`],
  ]) await t.test(name, t => {
    if (name === 'EACCES' && !process.getuid()) return t.skip('root can read mode 000 files')
    const dir = site(t)
    const output = expect(run(dir, build, edit(old, after) + hook, { TMPDIR: dir }), 1, old, 'it could not be put back', name)
    const kept = keptFile(dir, output, old)
    chmodSync(kept, 0o600)
    assert.equal(read(kept), 'edited')
    if (name === 'another file') assert.equal(read(join(dir, old)), 'newer')
    else assert.ok(!existsSync(join(dir, old)))
  })
})

test('a vendor update stops before it writes when it meets a file it did not write', async t => {
  await t.test('VENDOR.json with conflict markers', t => {
    const { dir, b } = studio(t)
    write(join(dir, manifest), '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> branch\n')
    const before = snapshot(dir)
    for (const args of [b, check]) {
      expect(run(dir, args), 1, 'Invalid kit/VENDOR.json')
      assert.deepEqual(snapshot(dir), before)
    }
  })
  for (const path of ['paper-kit/src/lib/mine.ts', added, 'notes.txt', theme, removed]) await t.test(path, t => {
    const { dir, b } = studio(t)
    rmSync(join(dir, area), { recursive: true })
    write(join(dir, 'kit', path), 'edited')
    const before = snapshot(dir)
    expect(run(dir, b), 1, 'kit/' + path, 'The update changed nothing.')
    assert.deepEqual(snapshot(dir), before)
  })
})

test('an interrupted vendor update can be repeated', async t => {
  const { dir: initial, source, a, b, verify } = studio(t)
  // Exclude the completed update to A from the interrupted run's recovery folders.
  rmSync(join(initial, area), { recursive: true, force: true })
  function repeat(dir) {
    const folders = readdirSync(join(dir, area)).filter(name => {
      const kit = join(dir, area, name, 'kit')
      return name.startsWith('replaced-') && existsSync(kit) &&
        readdirSync(kit, { recursive: true, withFileTypes: true }).some(entry => entry.isFile())
    })
    const output = expect(run(dir, b), 0)
    for (const folder of folders) {
      assert.ok(output.includes(`An earlier update kept the files that it moved in ${area}/${folder}`), output)
    }
    expect(run(dir, verify), 0)
    const record = JSON.parse(read(join(dir, manifest)))
    assert.equal(record.commit, b.at(-1))
    for (const name of Object.keys(record.files)) {
      assert.deepEqual(readFileSync(join(dir, 'kit', name)), git(source, 'show', record.commit + ':' + name))
    }
  }
  let finished = false, reversed = false
  for (let n = 1; !finished; n++) {
    await t.test('stop before operation ' + n, t => {
      const dir = join(temporary(t), 'site')
      cpSync(initial, dir, { recursive: true })
      const result = run(dir, b, `
        let remaining = ${n}
        for (const op of ['rename', 'link', 'rm']) {
          const original = fs[op]
          fs[op] = (...args) => {
            if (!--remaining) process.kill(process.pid, 'SIGKILL')
            return original(...args)
          }
        }
      `)
      finished = result.signal !== 'SIGKILL'
      if (finished) return expect(result, 0)
      if (!reversed && existsSync(join(dir, 'kit', theme)) && read(join(dir, 'kit', theme)) === 'new theme') {
        reversed = true
        const before = snapshot(dir)
        expect(run(dir, a), 1, theme)
        assert.deepEqual(snapshot(dir), before)
      }
      repeat(dir)
    })
  }
  assert.ok(reversed)
  await t.test('an update that moves nothing cleans up on failure and retry', t => {
    const dir = join(temporary(t), 'site')
    cpSync(initial, dir, { recursive: true })
    renameSync(join(dir, manifest), join(dir, 'previous'))
    expect(run(dir, a, `
      fs.link = async (from, to) => {
        if (to === resolve('${manifest}')) throw new Error('install failed')
        return link(from, to)
      }
    `), 1, 'install failed')
    assert.deepEqual(readdirSync(join(dir, area)), [])
    expect(run(dir, a), 0)
    assert.deepEqual(readdirSync(join(dir, area)), [])
  })
  await t.test('killed during the final manifest check', t => {
    const dir = join(temporary(t), 'site')
    cpSync(initial, dir, { recursive: true })
    const result = run(dir, b, `
      const target = resolve('${manifest}')
      let installed = false
      fs.link = async (from, to) => {
        await link(from, to)
        if (to === target) installed = true
      }
      fs.readFile = (path, ...args) => {
        if (installed && path === target) process.kill(process.pid, 'SIGKILL')
        return readFile(path, ...args)
      }
    `)
    assert.equal(result.signal, 'SIGKILL')
    repeat(dir)
  })
  await t.test('a failed incoming cleanup reports the error without failing the update', t => {
    const dir = join(temporary(t), 'site')
    cpSync(initial, dir, { recursive: true })
    const result = run(dir, b, `
      fs.rm = async (path, options) => {
        if (path.startsWith(resolve('${area}/replaced-')) && path.endsWith('/incoming')) throw new Error('incoming cleanup failed')
        return rm(path, options)
      }
    `)
    expect(result, 0, 'incoming cleanup failed', 'VENDOR: PASS')
    repeat(dir)
  })
  for (const kill of [true, false]) {
    await t.test(kill ? 'killed after incoming cleanup' : 'completed update', t => {
      const dir = join(temporary(t), 'site')
      cpSync(initial, dir, { recursive: true })
      const result = run(dir, b, kill ? `
        fs.rm = async (path, options) => {
          await rm(path, options)
          if (path.startsWith(resolve('${area}/replaced-')) && path.endsWith('/incoming')) process.kill(process.pid, 'SIGKILL')
        }
      ` : '')
      if (kill) assert.equal(result.signal, 'SIGKILL')
      else expect(result, 0, 'VENDOR: PASS')
      const folders = readdirSync(join(dir, area))
      assert.equal(folders.length, 1)
      const folder = join(dir, area, folders[0])
      assert.ok(existsSync(join(folder, 'kit', theme)))
      assert.ok(!existsSync(join(folder, 'incoming')))
      const before = snapshot(dir)
      repeat(dir)
      assert.deepEqual(snapshot(dir), before)
      rmSync(folder, { recursive: true })
      assert.doesNotMatch(expect(run(dir, b), 0), /An earlier update|replaced-/)
    })
  }
  for (const kill of [true, false]) for (const newer of [false, true]) {
    const name = kill ? 'killed after move' : 'put-back fails'
    await t.test(name + (newer ? ' with a later save' : ''), t => {
      const dir = join(temporary(t), 'site')
      cpSync(initial, dir, { recursive: true })
      const path = 'kit/' + theme
      const result = run(dir, b, kill ? edit(path, "process.kill(process.pid, 'SIGKILL')") : edit(path) + denied)
      if (kill) assert.equal(result.signal, 'SIGKILL')
      else expect(result, 1, 'it could not be put back')
      if (newer) write(join(dir, path), 'later')
      const output = expect(run(dir, b), newer ? 1 : 0, 'An earlier update')
      if (newer) {
        assert.ok(output.includes(path))
        assert.equal(read(join(dir, path)), 'later')
      }
      const folder = output.match(/kit\/paper-kit\/\.astro\/replaced-\w+/)[0]
      assert.equal(read(join(dir, folder, path)), 'edited')
      const incoming = join(dir, folder, 'incoming')
      if (kill) {
        assert.ok(readdirSync(incoming).every(name => /^[a-f0-9]{64}$/.test(name)))
        assert.equal(read(join(incoming, hash(theme))), 'new theme')
      } else assert.ok(!existsSync(incoming))
    })
  }
})

test('a file saved while the vendor update runs is put back', async t => {
  const extra = 'paper-kit/src/lib/' + long
  for (const path of ['kit/' + theme, manifest, 'kit/' + extra]) await t.test(path, t => {
    const { dir, b } = studio(t, path.endsWith(long) ? extra : undefined)
    const before = read(join(dir, manifest))
    const output = expect(run(dir, b, edit(path)), 1, path + ' changed during the update')
    if (path !== manifest) assert.equal(read(join(dir, manifest)), before)
    independent(join(dir, path), keptFile(dir, output, path))
  })
})

test('the tools stop at a Git path that is not valid UTF-8', async t => {
  const { dir: initial, b } = studio(t)
  await t.test('the build does not copy ignored tool files', t => {
    const dir = site(t)
    const folder = join(dir, 'kit/site/__pycache__')
    mkdirSync(folder, { recursive: true })
    const path = Buffer.concat([Buffer.from(folder + '/'), Buffer.from('a\xff.pyc', 'latin1')])
    writeFileSync(path, 'keep')
    expect(run(dir, build), 0)
    assert.equal(read(path), 'keep')
  })
  const ignored = 'kit/assets/__pycache__/a?.pyc'
  const names = ['kit/a?.txt', join(out, '_astro/a?.js'), ignored]
  if (out) names.push(join(out, 'assets/a?.webp'))
  for (const name of names) {
    for (const state of name === ignored ? ['last commit only'] : ['untracked', 'staged', 'committed', 'last commit only']) {
      const dir = join(temporary(t), 'site')
      cpSync(initial, dir, { recursive: true })
      const path = Buffer.concat([Buffer.from(dir + '/'), Buffer.from(name.replace('?', '\xff'), 'latin1')])
      mkdirSync(dirname(join(dir, name)), { recursive: true })
      writeFileSync(path, 'keep')
      if (name === ignored) git(dir, 'add', '-f', '--', name)
      if (state === 'staged') git(dir, 'add', '-A')
      if (state === 'committed' || state === 'last commit only') commit(dir)
      if (state === 'last commit only') {
        git(dir, 'rm', '--cached', '-q', '--', name)
        if (name !== ignored) renameSync(path, join(dir, 'away'))
      }
      const before = snapshot(dir)
      for (const args of state === 'last commit only' ? [build] : [check, b, build]) {
        await t.test([name, state, ...args.slice(0, 2)].join(' '), () => {
          const result = run(dir, args)
          assert.deepEqual(snapshot(dir), before)
          expect(result, 1, name.replace('?', '\\xff'))
          if (state === 'last commit only') assert.match(result.output, /refusing to publish: cannot read the last commit:/)
        })
      }
    }
  }
})

test('the tools use their own repository when Git variables point elsewhere', t => {
  const { dir, b, verify } = studio(t), other = temporary(t)
  git(other, 'init', '-q')
  write(join(other, 'kit/elsewhere'), 'keep')
  commit(other)
  const before = snapshot(other)
  const env = { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, '.git/index') }
  for (const args of [verify, b, check, build]) expect(run(dir, args, '', env), 0)
  write(join(dir, 'kit/notes.txt'), '')
  expect(run(dir, check, '', env), 1, 'kit/notes.txt')
  assert.deepEqual(snapshot(other), before)
})

test('a vendor update copies the Astro configuration it needs', t => {
  const { dir, b } = studio(t)
  expect(run(dir, b), 0)
  assert.equal(JSON.parse(read(join(dir, manifest))).files[shared], hash(readFileSync(join(dir, 'kit', shared))))
})

test('a signal before the final line never ends in success', async t => {
  for (const mode of ['checking files', 'last comparison', 'last install', 'no changes', '--check']) await t.test(mode, t => {
    const same = ['no changes', '--check'].includes(mode)
    const dir = site(t, same)
    if (same) {
      rmSync(join(dir, old))
      commit(dir)
    }
    const install = mode === 'last install'
    const page = install ? 'ko/index.html' : 'index.html'
    const hook = `
      const target = resolve('${mode === 'last comparison' ? old : join(out, page)}')
      fs.${install ? 'link' : 'readFile'} = async (...args) => {
        const value = await ${install ? 'link' : 'readFile'}(...args)
        if (args[${install ? 1 : 0}] === target) process.kill(process.pid, 'SIGTERM')
        return value
      }
    `
    const output = expect(run(dir, mode === '--check' ? [...build, mode] : build, hook), 1, 'Interrupted by SIGTERM')
    assert.doesNotMatch(output, /BUILD(-CHECK)?: PASS/)
    for (const name of ['index.html', 'ko/index.html']) assert.equal(read(join(dir, out, name)), install ? 'new' : 'old')
    assert.equal(existsSync(join(dir, old)), !install && !same)
    assert.equal(existsSync(join(dir, out, '_astro/new.js')), install)
  })
})

test('a failed or interrupted build leaves nothing in the checkout', async t => {
  for (const failure of ['exit', 'SIGTERM', 'SIGKILL']) await t.test(failure, t => {
    const dir = site(t), TMPDIR = temporary(t)
    write(join(TMPDIR, prefix.replace('keep-', 'site-other/keep.txt')), 'keep')
    write(join(dir, 'kit/node_modules/keep.txt'), 'keep')
    const before = snapshot(dir), other = snapshot(TMPDIR)
    const result = run(dir, build, '', { TMPDIR, FAIL_BUILD: failure })
    if (failure === 'SIGKILL') assert.equal(result.signal, failure)
    else expect(result, 1, failure === 'exit' ? 'build exited with 1' : 'Interrupted by SIGTERM')
    assert.deepEqual(snapshot(dir), before)
    expect(run(dir, check), 0)
    if (failure !== 'SIGKILL') assert.deepEqual(snapshot(TMPDIR), other)
    else {
      const leftover = snapshot(TMPDIR)
      for (const [path, value] of other) assert.deepEqual(leftover.get(path), value)
      expect(run(dir, build, '', { TMPDIR }), 0)
      assert.deepEqual(snapshot(TMPDIR), leftover)
    }
  })
})

test('the build leaves files in the generated folders of the kit alone', async t => {
  for (const links of [false, true]) await t.test(links ? 'links' : 'folders', t => {
    const dir = site(t), outside = temporary(t)
    const kit = join(dir, 'kit'), paper = join(kit, 'paper-kit')
    if (links) for (const name of ['public', '.generated']) {
      mkdirSync(join(outside, name))
      symlinkSync(join(outside, name), join(paper, name))
    }
    write(join(paper, 'public/fonts/mine.txt'), 'mine')
    write(join(paper, '.generated/fonts.css'), 'edited')
    write(join(kit, 'node_modules/keep.txt'), 'keep')
    mkdirSync(join(dir, area))
    if (links) {
      const before = snapshot(dir), external = snapshot(outside)
      for (const args of [check, build]) {
        expect(run(dir, args), 1, 'Unlisted kit file: kit/paper-kit/public', 'Unlisted kit file: kit/paper-kit/.generated')
        assert.deepEqual(snapshot(dir), before)
        assert.deepEqual(snapshot(outside), external)
      }
      return
    }
    const before = snapshot(kit)
    const output = expect(run(dir, build), 0)
    const folder = output.match(/kit\/paper-kit\/\.astro\/replaced-\w+/)[0]
    renameSync(join(dir, folder), join(dir, 'recovery'))
    assert.deepEqual(snapshot(kit), before)
    assert.deepEqual(readdirSync(join(dir, out, 'fonts')).sort(), readdirSync(join(kit, 'assets/fonts')).sort())
    assert.equal(read(join(dir, out, 'index.html')), 'new')
  })
})
