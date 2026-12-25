import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

test('P0-2 & P1-2: repository governance, standalone node_modules, clean lib/mempipe, and zero hardcoded paths/endpoints', () => {
  // 1. .gitignore & MIT LICENSE
  const gitignore = readFileSync(join(ROOT, '.gitignore'), 'utf8')
  for (const pat of ['node_modules', '*.tgz', 'lib/.bundle.cjs', '__pycache__/', 'src/server/mempipe/home*/', '*.sqlite', '.memory-key']) {
    assert.ok(gitignore.includes(pat), `.gitignore must ignore ${pat}`)
  }
  const license = readFileSync(join(ROOT, 'LICENSE'), 'utf8')
  assert.ok(license.includes('MIT License') && license.includes('Copyright (c) 2026 Cerberus0x'))

  // 2. package.json engines & files
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-immersive-companion')
  assert.equal(pkg.engines && pkg.engines.node, '>=22.18.0')
  for (const entry of [
    'lib/index.js',
    'lib/client.js',
    'lib/assets/**/*',
    'lib/mempipe-worker.py',
    'lib/mempipe/**/*',
    'locale/*.json',
    'cordis.patch.yml',
    'install.sh',
    'scripts/rollback-to-v022.mjs',
    'README.md',
    'README.en.md',
    'LICENSE',
  ]) {
    assert.ok(Array.isArray(pkg.files) && pkg.files.includes(entry), `package.json files missing ${entry}`)
  }

  // 3. Standalone node_modules directory (not an absolute developer symlink)
  const nmStat = lstatSync(join(ROOT, 'node_modules'))
  assert.equal(nmStat.isSymbolicLink(), false, 'node_modules must be a standalone directory, not a symlink')
  assert.equal(nmStat.isDirectory(), true)

  // 4. Legacy lib files removed; built lib/mempipe contains runtime kernel only
  for (const legacy of ['lib/client.blocks-legacy.js', 'lib/index.blocks-legacy.js', 'lib/store.js']) {
    assert.equal(existsSync(join(ROOT, legacy)), false, `deprecated legacy file must not exist: ${legacy}`)
  }
  assert.equal(existsSync(join(ROOT, 'lib/mempipe-worker.py')), true)
  const kernelFiles = walkFiles(join(ROOT, 'lib/mempipe')).map((p) => p.slice(join(ROOT, 'lib/mempipe').length + 1))
  for (const reqFile of [
    'LICENSE-APACHE-2.0.txt',
    'NOTICE.md',
    'adapter.py',
    'agent.py',
    'baseline.py',
    'engine.py',
    'fact_governance.py',
    'mempipe.py',
    'migrator.py',
    'retrieval.py',
    'search_index.py',
    'templates/stage_one_input_v2.md',
    'templates/stage_one_system_v2.md',
    'templates/consolidation_v2.md',
  ]) {
    assert.ok(kernelFiles.includes(reqFile), `lib/mempipe missing ${reqFile}`)
  }
  const apacheLicense = readFileSync(join(ROOT, 'lib/mempipe/LICENSE-APACHE-2.0.txt'), 'utf8')
  assert.ok(apacheLicense.includes('Apache License') && apacheLicense.includes('Version 2.0'))
  assert.ok(apacheLicense.includes('END OF TERMS AND CONDITIONS'))
  assert.ok(readFileSync(join(ROOT, 'lib/mempipe/NOTICE.md'), 'utf8').includes('LICENSE-APACHE-2.0.txt'))
  for (const rel of kernelFiles) {
    assert.equal(/(^|\/)(test_.*\.py|__pycache__|home.*|tmp.*|\.git|\.DS_Store)$|\.sqlite/.test(rel), false, `unexpected file in lib/mempipe: ${rel}`)
  }

  // 5. Zero hardcoded personal paths or third-party endpoints in shipped source/build/scripts/lib
  const scanTargets = [
    ...walkFiles(join(ROOT, 'src')).filter((p) => !p.includes('/mempipe/test_')),
    ...walkFiles(join(ROOT, 'lib')),
    ...walkFiles(join(ROOT, 'scripts')),
    join(ROOT, 'build.mjs'),
    join(ROOT, 'install.sh'),
    join(ROOT, 'package.json'),
    join(ROOT, 'fixtures/sample-panel.openui.txt'),
  ]
  const forbiddenRe = /\/(?:Users|home)\/[A-Za-z0-9._-]+\/|C:\\Users\\[A-Za-z0-9._-]+\\|re-anti|codex-memory/
  for (const file of scanTargets) {
    const content = readFileSync(file, 'utf8')
    assert.equal(forbiddenRe.test(content), false, `forbidden hardcoded path/URL found in ${file}`)
  }
})

test('P1-1: install.sh handles custom DSH_HOME/profile with spaces, missing node_modules, external guard, copy mode, and uninstall preserving storages', () => {
  const work = mkdtempSync(join(tmpdir(), 'ic-inst test-'))
  try {
    const dshHome = join(work, 'dsh home')
    const profileDir = join(dshHome, 'profiles', 'work-prof')
    const storagesDir = join(dshHome, 'storages', 'immersive-companion')
    const installScript = join(ROOT, 'install.sh')

    // 1. Missing profile fails non-zero with helpful guidance
    const missingRes = spawnSync('bash', [installScript, '--profile', 'nonexistent'], {
      env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
      encoding: 'utf8',
    })
    assert.notEqual(missingRes.status, 0)
    assert.ok((missingRes.stderr + missingRes.stdout).includes('初始化'))

    // 2. Custom profile WITHOUT node_modules + user storage present
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(storagesDir, { recursive: true })
    writeFileSync(join(storagesDir, 'sentinel.txt'), 'keep-user-memory', 'utf8')
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-work', version: '1.0.0' }, null, 2))

    const instRes = spawnSync('bash', [installScript, '--profile', 'work-prof'], {
      env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
      encoding: 'utf8',
    })
    assert.equal(instRes.status, 0, instRes.stderr)
    const linkPath = join(profileDir, 'node_modules', 'dsh-immersive-companion')
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true)
    const pkgAfter = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    assert.ok(pkgAfter.dependencies['dsh-immersive-companion'].startsWith('file:'))
    assert.ok(pkgAfter.dsh.profile.bundles.includes('dsh-immersive-companion'))

    // 3. Re-running install is idempotent
    const repeatRes = spawnSync('bash', [installScript, '--profile', 'work-prof'], {
      env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
      encoding: 'utf8',
    })
    assert.equal(repeatRes.status, 0, repeatRes.stderr)
    assert.ok(repeatRes.stdout.includes('已是最新'))

    // 4. Uninstall removes link & package entry while preserving storages
    const uninstRes = spawnSync('bash', [installScript, '--profile', 'work-prof', '--uninstall'], {
      env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
      encoding: 'utf8',
    })
    assert.equal(uninstRes.status, 0, uninstRes.stderr)
    assert.equal(existsSync(linkPath), false)
    const pkgUninst = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    assert.equal(pkgUninst.dependencies['dsh-immersive-companion'], undefined)
    assert.equal(pkgUninst.dsh.profile.bundles.includes('dsh-immersive-companion'), false)
    assert.equal(readFileSync(join(storagesDir, 'sentinel.txt'), 'utf8'), 'keep-user-memory')

    // 5. Refuses to overwrite unmanaged directory or external symlink without --force; succeeds with --force
    const extDir = join(work, 'external dir')
    mkdirSync(extDir, { recursive: true })
    symlinkSync(extDir, linkPath)
    const blockedRes = spawnSync('bash', [installScript, '--profile-dir', profileDir, '--mode', 'copy'], {
      env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
      encoding: 'utf8',
    })
    assert.notEqual(blockedRes.status, 0)
    assert.ok((blockedRes.stderr + blockedRes.stdout).includes('--force'))

    const forcedCopyRes = spawnSync('bash', [installScript, '--profile-dir', profileDir, '--mode', 'copy', '--force'], {
      env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
      encoding: 'utf8',
    })
    assert.equal(forcedCopyRes.status, 0, forcedCopyRes.stderr)
    assert.equal(lstatSync(linkPath).isSymbolicLink(), false)
    assert.equal(existsSync(join(linkPath, '.daybreak-install.json')), true)
    assert.equal(existsSync(join(linkPath, 'lib', 'mempipe', 'mempipe.py')), true)
    assert.equal(existsSync(join(linkPath, 'lib', 'mempipe', 'migrator.py')), true)
    assert.equal(existsSync(join(linkPath, 'scripts', 'rollback-to-v022.mjs')), true)
    assert.equal(existsSync(join(linkPath, 'lib', 'assets', 'daybreak-serif.woff2')), true)
    assert.equal(existsSync(join(linkPath, 'lib', 'assets', 'LICENSE-OFL-1.1.txt')), true)

    // 6. Corrupt JSON fails non-zero without deleting existing copy mount
    const badProfile = join(work, 'bad profile')
    mkdirSync(join(badProfile, 'node_modules'), { recursive: true })
    writeFileSync(join(badProfile, 'package.json'), '{corrupt json', 'utf8')
    const badJsonRes = spawnSync('bash', [installScript, '--profile-dir', badProfile], {
      env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
      encoding: 'utf8',
    })
    assert.notEqual(badJsonRes.status, 0)
    assert.equal(existsSync(join(badProfile, 'node_modules', 'dsh-immersive-companion')), false)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('P2-1: scripts/render-program.mjs accepts valid fixture and rejects empty/blank inputs non-zero', () => {
  const valid = spawnSync(process.execPath, [join(ROOT, 'scripts/render-program.mjs'), join(ROOT, 'fixtures/sample-panel.openui.txt')], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.equal(valid.status, 0, valid.stderr)
  assert.ok(valid.stdout.includes('html:'))

  const devNull = spawnSync(process.execPath, [join(ROOT, 'scripts/render-program.mjs'), '/dev/null'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.notEqual(devNull.status, 0)

  const work = mkdtempSync(join(tmpdir(), 'ic-render-empty-'))
  try {
    const wsPath = join(work, 'blank.txt')
    writeFileSync(wsPath, '   \n\t  \n', 'utf8')
    const blankRes = spawnSync(process.execPath, [join(ROOT, 'scripts/render-program.mjs'), wsPath], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    assert.notEqual(blankRes.status, 0)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('P2-3: scripts/play.mjs isolates secrets per session, validates judge args, and works with DSH_HOME', () => {
  const dshHome = mkdtempSync(join(tmpdir(), 'ic-play-'))
  try {
    const playPath = join(ROOT, 'scripts/play.mjs')
    const envA = Object.assign({}, process.env, { DSH_HOME: dshHome, DSH_SESSION_ID: 'sess-alpha' })
    const envB = Object.assign({}, process.env, { DSH_HOME: dshHome, DSH_SESSION_ID: 'sess-beta' })

    const newA = JSON.parse(execFileSync(process.execPath, [playPath, 'new'], { env: envA, encoding: 'utf8' }))
    assert.equal(newA.round, 1)
    assert.equal(newA.hidden, true)

    const newB = JSON.parse(execFileSync(process.execPath, [playPath, 'new'], { env: envB, encoding: 'utf8' }))
    assert.equal(newB.round, 1)

    const badArg = spawnSync(process.execPath, [playPath, 'judge', 'middle'], { env: envA, encoding: 'utf8' })
    assert.equal(badArg.status, 2)

    const judgeA = JSON.parse(execFileSync(process.execPath, [playPath, 'judge', 'left'], { env: envA, encoding: 'utf8' }))
    assert.equal(judgeA.round, 1)
    assert.equal(judgeA.yours, 'left')

    // sess-beta's round must remain intact and judgeable independently
    const judgeB = JSON.parse(execFileSync(process.execPath, [playPath, 'judge', 'right'], { env: envB, encoding: 'utf8' }))
    assert.equal(judgeB.round, 1)
    assert.equal(judgeB.yours, 'right')
  } finally {
    rmSync(dshHome, { recursive: true, force: true })
  }
})

test('close-verifier: npm pack tarball includes full Apache-2.0 license, root MIT LICENSE, and stage_one_input_v2.md', () => {
  const work = mkdtempSync(join(tmpdir(), 'ic-pack-check-'))
  let tgzPath = null
  try {
    const packOut = execFileSync('npm', ['pack', '--json', '--pack-destination', work], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    const packInfo = JSON.parse(packOut)
    assert.ok(Array.isArray(packInfo) && packInfo[0] && packInfo[0].filename)
    tgzPath = join(work, packInfo[0].filename)

    const tarEntries = execFileSync('tar', ['-tf', tgzPath], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean)
    for (const required of [
      'package/LICENSE',
      'package/lib/index.js',
      'package/lib/client.js',
      'package/lib/assets/daybreak-serif.woff2',
      'package/lib/assets/LICENSE-OFL-1.1.txt',
      'package/lib/mempipe-worker.py',
      'package/lib/mempipe/LICENSE-APACHE-2.0.txt',
      'package/lib/mempipe/NOTICE.md',
      'package/lib/mempipe/templates/stage_one_input_v2.md',
      'package/lib/mempipe/templates/stage_one_system_v2.md',
      'package/lib/mempipe/templates/consolidation_v2.md',
    ]) {
      assert.ok(tarEntries.includes(required), `tarball missing ${required}`)
    }

    const extractDir = join(work, 'extracted')
    mkdirSync(extractDir, { recursive: true })
    execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir])

    const packedApache = readFileSync(join(extractDir, 'package/lib/mempipe/LICENSE-APACHE-2.0.txt'), 'utf8')
    assert.ok(packedApache.includes('Apache License') && packedApache.includes('Version 2.0'))
    assert.ok(packedApache.includes('END OF TERMS AND CONDITIONS'))
    assert.ok(readFileSync(join(extractDir, 'package/LICENSE'), 'utf8').includes('MIT License'))
    assert.ok(
      readFileSync(join(extractDir, 'package/lib/mempipe/templates/stage_one_input_v2.md'), 'utf8').trim().length > 0,
    )
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('close-verifier: install.sh fails on missing lib/index.js or LICENSE-APACHE-2.0.txt (link & copy) and blocks external dependencies without node_modules', () => {
  const work = mkdtempSync(join(tmpdir(), 'ic-inst-close-'))
  try {
    const dshHome = join(work, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'p1')
    mkdirSync(profileDir, { recursive: true })

    // 1. Missing lib/index.js and missing LICENSE-APACHE-2.0.txt fail in both link and --mode copy
    const runtimeFilesToDrop = ['lib/index.js', 'lib/mempipe/LICENSE-APACHE-2.0.txt']
    for (const relDrop of runtimeFilesToDrop) {
      const pluginCopy = join(work, 'plugin-drop-' + relDrop.replace(/[^a-z0-9]/gi, '_'))
      mkdirSync(pluginCopy, { recursive: true })
      for (const item of ['package.json', 'install.sh', 'cordis.patch.yml', 'LICENSE', 'locale', 'lib']) {
        cpSync(join(ROOT, item), join(pluginCopy, item), { recursive: true })
      }
      rmSync(join(pluginCopy, relDrop), { force: true })
      writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'p1', version: '1.0.0' }, null, 2))

      for (const modeArgs of [[], ['--mode', 'copy']]) {
        const res = spawnSync('bash', [join(pluginCopy, 'install.sh'), '--profile-dir', profileDir, ...modeArgs], {
          env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
          encoding: 'utf8',
        })
        assert.notEqual(res.status, 0, `expected failure when ${relDrop} missing (${modeArgs.join(' ') || 'link'})`)
        assert.ok((res.stderr + res.stdout).includes(relDrop), `error message must mention ${relDrop}`)
      }
    }

    // 2. Profile without node_modules directory but existing external dependencies["dsh-immersive-companion"]
    const extProfile = join(work, 'ext-profile-no-nm')
    mkdirSync(extProfile, { recursive: true })
    const initialPkg = {
      name: 'dsh-ext',
      version: '1.0.0',
      dependencies: { 'dsh-immersive-companion': '^9.9.9' },
      dsh: { profile: { bundles: [] } },
    }
    writeFileSync(join(extProfile, 'package.json'), JSON.stringify(initialPkg, null, 2))
    assert.equal(existsSync(join(extProfile, 'node_modules')), false)

    const blocked = spawnSync('bash', [join(ROOT, 'install.sh'), '--profile-dir', extProfile], {
      env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
      encoding: 'utf8',
    })
    assert.notEqual(blocked.status, 0)
    assert.ok((blocked.stderr + blocked.stdout).includes('--force'))
    assert.equal(
      JSON.parse(readFileSync(join(extProfile, 'package.json'), 'utf8')).dependencies['dsh-immersive-companion'],
      '^9.9.9',
    )

    // Also reject external file: path when node_modules is absent
    const otherPluginDir = join(work, 'other-plugin')
    mkdirSync(otherPluginDir, { recursive: true })
    writeFileSync(
      join(extProfile, 'package.json'),
      JSON.stringify({ name: 'dsh-ext', version: '1.0.0', dependencies: { 'dsh-immersive-companion': `file:${otherPluginDir}` } }, null, 2),
    )
    const blockedExtFile = spawnSync('bash', [join(ROOT, 'install.sh'), '--profile-dir', extProfile], {
      env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
      encoding: 'utf8',
    })
    assert.notEqual(blockedExtFile.status, 0)
    assert.ok((blockedExtFile.stderr + blockedExtFile.stdout).includes('--force'))

    // With --force it takes over cleanly
    const forced = spawnSync('bash', [join(ROOT, 'install.sh'), '--profile-dir', extProfile, '--force'], {
      env: Object.assign({}, process.env, { DSH_HOME: dshHome }),
      encoding: 'utf8',
    })
    assert.equal(forced.status, 0, forced.stderr)
    const updatedPkg = JSON.parse(readFileSync(join(extProfile, 'package.json'), 'utf8'))
    assert.ok(updatedPkg.dependencies['dsh-immersive-companion'].startsWith('file:'))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('close-verifier: render-program.mjs rejects body-only "iui-fake" without .iui-* class and measures UTF-8 bytes for Chinese short cards', () => {
  const work = mkdtempSync(join(tmpdir(), 'ic-render-close-'))
  try {
    // 1. Real bundle: oversized/invalid text containing "iui-fake" without real OpenUI component fails non-zero
    const fakeProgPath = join(work, 'fake-class-text.openui.txt')
    writeFileSync(fakeProgPath, 'iui-fake ' + 'x'.repeat(260), 'utf8')
    const fakeRes = spawnSync(process.execPath, [join(ROOT, 'scripts/render-program.mjs'), fakeProgPath], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    assert.notEqual(fakeRes.status, 0)

    // 2. Real bundle: short Chinese card reports real UTF-8 byte length (strictly larger than UTF-16 char length)
    const zhProgPath = join(work, 'zh-short-card.openui.txt')
    writeFileSync(zhProgPath, 'root = Col([Text("中文短卡提示测试文本一二三")])\n', 'utf8')
    const zhRes = spawnSync(process.execPath, [join(ROOT, 'scripts/render-program.mjs'), zhProgPath], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    assert.equal(zhRes.status, 0, zhRes.stderr)
    const m = /html:\s+(\d+)\s+bytes/.exec(zhRes.stdout)
    assert.ok(m, `expected byte output in stdout, got: ${zhRes.stdout}`)
    assert.ok(Number(m[1]) >= 340, `expected UTF-8 byte count >= 340, got ${m[1]}`)

    // 3. Isolated sandbox of scripts/render-program.mjs verifying exact class-token vs body-text and UTF-8 bytes < 200 threshold
    const sandbox = join(work, 'render-sandbox')
    mkdirSync(join(sandbox, 'scripts'), { recursive: true })
    mkdirSync(join(sandbox, 'lib'), { recursive: true })
    cpSync(join(ROOT, 'scripts/render-program.mjs'), join(sandbox, 'scripts/render-program.mjs'))
    writeFileSync(
      join(sandbox, 'package.json'),
      JSON.stringify({ name: 'render-sandbox', type: 'module', dependencies: {} }),
    )
    symlinkSync(join(ROOT, 'node_modules'), join(sandbox, 'node_modules'))

    const stubClient = `
      window.__ModuleLoader__.load({
        id: 'dsh-immersive-companion',
        factory: (req) => ({
          apply(ctx) {
            const R = req('react');
            ctx.slots.register({ name: 'tool.call.toolview' }, (props) => {
              const p = props.block.args.program;
              if (p.includes('FAKE_BODY_ONLY')) {
                return R.createElement('div', { className: 'dsh-openui' }, 'iui-fake ' + 'x'.repeat(240));
              }
              return R.createElement('div', { className: 'iui-col' }, '中文'.repeat(35));
            });
          }
        })
      });
    `
    writeFileSync(join(sandbox, 'lib/client.js'), stubClient, 'utf8')

    const stubFakeInput = join(work, 'stub-fake.txt')
    writeFileSync(stubFakeInput, 'FAKE_BODY_ONLY', 'utf8')
    const stubFakeRun = spawnSync(process.execPath, [join(sandbox, 'scripts/render-program.mjs'), stubFakeInput], {
      cwd: sandbox,
      encoding: 'utf8',
    })
    assert.notEqual(stubFakeRun.status, 0, 'HTML containing "iui-fake" in text without class="iui-*" must be rejected')

    const stubZhInput = join(work, 'stub-zh.txt')
    writeFileSync(stubZhInput, 'ZH_MULTIBYTE', 'utf8')
    const stubZhRun = spawnSync(process.execPath, [join(sandbox, 'scripts/render-program.mjs'), stubZhInput], {
      cwd: sandbox,
      encoding: 'utf8',
    })
    assert.equal(stubZhRun.status, 0, `multi-byte Chinese card (>=200 UTF-8 bytes despite <200 UTF-16 chars) must pass: ${stubZhRun.stderr}`)
    const byteMatch = /html:\s+(\d+)\s+bytes/.exec(stubZhRun.stdout)
    assert.ok(byteMatch && Number(byteMatch[1]) >= 200 && Number(byteMatch[1]) > 180)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('P1-i, P1-h, P2: package-lock node engine sync, install.sh redacted conflict errors, and render-program.mjs pre-wrap tolerance', () => {
  // 1. P1-i: package-lock.json packages[""].engines.node === package.json.engines.node (">=22.18.0")
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
  assert.equal(pkg.engines && pkg.engines.node, '>=22.18.0')
  assert.equal(lock.packages && lock.packages[''] && lock.packages[''].engines && lock.packages[''].engines.node, '>=22.18.0')
  assert.equal(lock.packages[''].engines.node, pkg.engines.node)

  const work = mkdtempSync(join(tmpdir(), 'ic-hardening-pack-'))
  try {
    // 2. P1-h: install.sh dependency conflict error never echoes secret markers/credentials (Node & Python branches, install & uninstall)
    const dshHome = join(work, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'redact')
    mkdirSync(profileDir, { recursive: true })
    const secretToken = 'SECRET_CRED_MARKER_9911'
    const secretHost = 'private-registry.secret.example'
    const secretFileTarget = join(work, 'SECRET_LOCAL_REPO_PATH_7788')
    mkdirSync(secretFileTarget, { recursive: true })

    // Locate python3 dir and build a PATH without `node` to also exercise the Python helper branch
    const pythonDir = dirname(execFileSync('which', ['python3'], { encoding: 'utf8' }).trim())
    const pyOnlyBin = join(work, 'py-only-bin')
    mkdirSync(pyOnlyBin, { recursive: true })
    symlinkSync(join(pythonDir, 'python3'), join(pyOnlyBin, 'python3'))
    const envWithNode = Object.assign({}, process.env, { DSH_HOME: dshHome })
    const envPythonOnly = Object.assign({}, process.env, {
      DSH_HOME: dshHome,
      PATH: `${pyOnlyBin}:/bin:/usr/bin`,
    })

    const conflictValues = [
      `git+https://robot:${secretToken}@${secretHost}/org/dsh-immersive-companion.git`,
      `file:${secretFileTarget}`,
      { bad: secretToken },
    ]
    for (const [envLabel, envObj] of [
      ['node-branch', envWithNode],
      ['python-branch', envPythonOnly],
    ]) {
      for (const depVal of conflictValues) {
        writeFileSync(
          join(profileDir, 'package.json'),
          JSON.stringify(
            {
              name: 'redact-profile',
              version: '1.0.0',
              dependencies: { 'dsh-immersive-companion': depVal },
            },
            null,
            2,
          ),
        )
        for (const args of [
          ['--profile-dir', profileDir],
          ['--uninstall', '--profile-dir', profileDir],
        ]) {
          const res = spawnSync('bash', [join(ROOT, 'install.sh'), ...args], {
            env: envObj,
            encoding: 'utf8',
          })
          assert.notEqual(res.status, 0, `${envLabel} ${args.join(' ')} must fail on conflicting dep`)
          const combined = res.stdout + '\n' + res.stderr
          assert.ok(combined.includes('dsh-immersive-companion'), `${envLabel} error should name package`)
          assert.ok(combined.includes('--force'), `${envLabel} error should mention --force`)
          assert.equal(combined.includes(secretToken), false, `${envLabel} must never echo secret token`)
          assert.equal(combined.includes(secretHost), false, `${envLabel} must never echo secret host`)
          assert.equal(combined.includes(secretFileTarget), false, `${envLabel} must never echo secret file path`)
        }
      }
    }

    // 3. P2: scripts/render-program.mjs allows valid .iui-card with <pre style="white-space:pre-wrap..."> and only rejects data-openui-fallback="true"
    const sandbox = join(work, 'render-prewrap-sandbox')
    mkdirSync(join(sandbox, 'scripts'), { recursive: true })
    mkdirSync(join(sandbox, 'lib'), { recursive: true })
    cpSync(join(ROOT, 'scripts/render-program.mjs'), join(sandbox, 'scripts/render-program.mjs'))
    writeFileSync(
      join(sandbox, 'package.json'),
      JSON.stringify({ name: 'render-prewrap-sandbox', type: 'module', dependencies: {} }),
    )
    symlinkSync(join(ROOT, 'node_modules'), join(sandbox, 'node_modules'))

    const stubClient = `
      window.__ModuleLoader__.load({
        id: 'dsh-immersive-companion',
        factory: (req) => ({
          apply(ctx) {
            const R = req('react');
            ctx.slots.register({ name: 'tool.call.toolview' }, (props) => {
              const p = props.block.args.program;
              if (p.includes('FALLBACK_TRUE')) {
                return R.createElement(
                  'div',
                  { className: 'iui-card' },
                  R.createElement('pre', { 'data-openui-fallback': 'true', style: { whiteSpace: 'pre-wrap' } }, 'fallback content '.repeat(20))
                );
              }
              return R.createElement(
                'div',
                { className: 'iui-card' },
                R.createElement('pre', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, 'valid code block content '.repeat(15))
              );
            });
          }
        })
      });
    `
    writeFileSync(join(sandbox, 'lib/client.js'), stubClient, 'utf8')

    const validPreWrapIn = join(work, 'valid-prewrap.txt')
    writeFileSync(validPreWrapIn, 'VALID_PREWRAP_CARD', 'utf8')
    const validPreWrapRes = spawnSync(process.execPath, [join(sandbox, 'scripts/render-program.mjs'), validPreWrapIn], {
      cwd: sandbox,
      encoding: 'utf8',
    })
    assert.equal(
      validPreWrapRes.status,
      0,
      `valid .iui-card containing <pre style="white-space:pre-wrap..."> must pass: ${validPreWrapRes.stderr}`,
    )

    const fallbackIn = join(work, 'fallback-true.txt')
    writeFileSync(fallbackIn, 'FALLBACK_TRUE', 'utf8')
    const fallbackRes = spawnSync(process.execPath, [join(sandbox, 'scripts/render-program.mjs'), fallbackIn], {
      cwd: sandbox,
      encoding: 'utf8',
    })
    assert.notEqual(fallbackRes.status, 0, 'HTML with data-openui-fallback="true" must still be rejected')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
