/**
 * Build daybreak-for-dsh (Daybreak for DSH) into the bundle shape the dsh web shell loads.
 *
 *   esbuild --format=cjs  →  `var react = require("react")` for externals
 *   wrap                  →  window.__ModuleLoader__.load({ id, factory })
 *
 * Externals are limited to react + @deepseek-ai/*, which the shell's frozen
 * module table provides. zod is deliberately NOT external: the table exposes
 * `zod` but @openuidev imports `zod/v4` and `zod/v4/core`, and the table is a
 * flat specifier map with no subpath entries. Bundling zod keeps one zod
 * instance for both the OpenUI runtime and our component library.
 */
import { build } from 'esbuild'
import { existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const ID = 'daybreak-for-dsh'
const require = createRequire(import.meta.url)

const MAX_CSS_JS_LINE = 500
const OBFUSCATED_SIZE_THRESHOLD = 100 * 1024
const MAX_BUNDLE_LINE_LEN = 2000
const OBFUSCATED_PATTERN = /\b_0x[0-9a-f]+\b|eval\s*\(/i

/**
 * Convert a CSS file into a multi-line JS module whose every emitted line is
 * <= 500 chars. esbuild's built-in `text` loader emits one 24KB+ single-line
 * string literal even with `minify: false`, which triggers dsh-go-market's
 * 2000-char line length check for >100 KiB JS bundles.
 */
function cssToMultilineModule(rawCss) {
  const lines = rawCss.replace(/\r\n/g, '\n').split('\n')
  const items = lines.map((line) => {
    const encoded = JSON.stringify(line)
    // Account for leading "  " and trailing "," (3 chars)
    if (encoded.length + 3 <= MAX_CSS_JS_LINE) {
      return `  ${encoded}`
    }
    const parts = []
    let idx = 0
    while (idx < line.length) {
      let chunkLen = Math.min(360, line.length - idx)
      if (idx + chunkLen < line.length) {
        const code = line.charCodeAt(idx + chunkLen - 1)
        if (code >= 0xd800 && code <= 0xdbff) chunkLen -= 1
      }
      let slice = line.slice(idx, idx + chunkLen)
      let partEncoded = JSON.stringify(slice)
      while (partEncoded.length + 5 > MAX_CSS_JS_LINE && chunkLen > 1) {
        chunkLen = Math.max(1, Math.floor(chunkLen / 2))
        if (idx + chunkLen < line.length) {
          const code = line.charCodeAt(idx + chunkLen - 1)
          if (code >= 0xd800 && code <= 0xdbff && chunkLen > 1) chunkLen -= 1
        }
        slice = line.slice(idx, idx + chunkLen)
        partEncoded = JSON.stringify(slice)
      }
      parts.push(`    ${partEncoded}`)
      idx += chunkLen
    }
    return `  [\n${parts.join(',\n')}\n  ].join("")`
  })
  return `export default [\n${items.join(',\n')}\n].join("\\n");\n`
}

function cssMultilineTextPlugin() {
  return {
    name: 'css-multiline-text',
    setup(buildApi) {
      buildApi.onLoad({ filter: /\.css$/ }, async (args) => {
        const css = await readFile(args.path, 'utf8')
        return {
          contents: cssToMultilineModule(css),
          loader: 'js',
        }
      })
    },
  }
}

async function assertBundlePassesMarketGate(filePath) {
  const bytes = await readFile(filePath)
  if (bytes.length <= OBFUSCATED_SIZE_THRESHOLD) return
  const source = bytes.toString('utf8')
  const lines = source.split('\n')
  let worstLineNo = -1
  let worstLineLen = 0
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].length > worstLineLen) {
      worstLineLen = lines[i].length
      worstLineNo = i + 1
    }
  }
  if (worstLineLen > MAX_BUNDLE_LINE_LEN) {
    throw new Error(
      `dsh-go-market gate failed for ${filePath}: line ${worstLineNo} is ${worstLineLen} chars (limit ${MAX_BUNDLE_LINE_LEN})`,
    )
  }
  const match = source.match(OBFUSCATED_PATTERN)
  if (match) {
    throw new Error(
      `dsh-go-market gate failed for ${filePath}: matched forbidden pattern ${JSON.stringify(match[0])}`,
    )
  }
}

const MEMPIPE_SRC = 'src/server/mempipe'
const MEMPIPE_DEST = 'lib/mempipe'
const ASSETS_SRC = 'src/assets'
const ASSETS_DEST = 'lib/assets'
const ASSET_FILES = ['daybreak-serif.woff2', 'LICENSE-OFL-1.1.txt']
const MEMPIPE_RUNTIME_FILES = [
  'adapter.py',
  'agent.py',
  'baseline.py',
  'engine.py',
  'fact_governance.py',
  'mempipe.py',
  'migrator.py',
  'retrieval.py',
  'search_index.py',
  'NOTICE.md',
  'LICENSE-APACHE-2.0.txt',
]

/**
 * Copy only the whitelisted REVERIE Python kernel files and markdown prompt
 * templates into `lib/mempipe/`, keeping tests, caches, SQLite files, `.git`,
 * and scratch homes out of the build artifact.
 */
async function syncMempipeKernel() {
  if (!existsSync(MEMPIPE_SRC) || !statSync(MEMPIPE_SRC).isDirectory()) {
    throw new Error(
      `REVERIE kernel source directory missing: ${MEMPIPE_SRC}. ` +
        'Populate src/server/mempipe/ before running build.mjs.',
    )
  }

  const templatesSrc = join(MEMPIPE_SRC, 'templates')
  if (!existsSync(templatesSrc) || !statSync(templatesSrc).isDirectory()) {
    throw new Error(`REVERIE kernel templates directory missing: ${templatesSrc}`)
  }

  for (const name of MEMPIPE_RUNTIME_FILES) {
    const srcPath = join(MEMPIPE_SRC, name)
    if (!existsSync(srcPath) || !statSync(srcPath).isFile() || statSync(srcPath).size <= 0) {
      throw new Error(`Missing or empty required REVERIE kernel file: ${srcPath}`)
    }
  }

  const templateEntries = await readdir(templatesSrc, { withFileTypes: true })
  const templateFiles = templateEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort()
  if (templateFiles.length === 0) {
    throw new Error(`No .md prompt templates found in ${templatesSrc}`)
  }
  for (const requiredTpl of ['stage_one_input_v2.md', 'stage_one_system_v2.md', 'consolidation_v2.md']) {
    if (!templateFiles.includes(requiredTpl)) {
      throw new Error(`Missing required REVERIE prompt template: ${join(templatesSrc, requiredTpl)}`)
    }
  }

  await rm(MEMPIPE_DEST, { recursive: true, force: true })
  await mkdir(join(MEMPIPE_DEST, 'templates'), { recursive: true })

  for (const name of MEMPIPE_RUNTIME_FILES) {
    await copyFile(join(MEMPIPE_SRC, name), join(MEMPIPE_DEST, name))
  }
  for (const name of templateFiles) {
    await copyFile(join(templatesSrc, name), join(MEMPIPE_DEST, 'templates', name))
  }
  return MEMPIPE_RUNTIME_FILES.length + templateFiles.length
}

async function syncAssets() {
  if (!existsSync(ASSETS_SRC) || !statSync(ASSETS_SRC).isDirectory()) {
    throw new Error(`Assets source directory missing: ${ASSETS_SRC}`)
  }
  await rm(ASSETS_DEST, { recursive: true, force: true })
  await mkdir(ASSETS_DEST, { recursive: true })
  for (const name of ASSET_FILES) {
    const srcPath = join(ASSETS_SRC, name)
    if (!existsSync(srcPath) || !statSync(srcPath).isFile() || statSync(srcPath).size <= 0) {
      throw new Error(`Missing or empty required asset file: ${srcPath}`)
    }
    await copyFile(srcPath, join(ASSETS_DEST, name))
  }
  return ASSET_FILES.length
}

// Export OpenUI component JSON schema for synchronous 1-turn server-side validation
// inside `render_ui.execute()` without pulling React/JSX into `lib/index.js`.
const schemaBuild = await build({
  entryPoints: ['src/vendor/openui/library.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: ['node20'],
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'lucide-react', 'katex'],
})
const schemaMod = { exports: {} }
const evalSchema = new Function('require', 'module', 'exports', schemaBuild.outputFiles[0].text)
evalSchema(require, schemaMod, schemaMod.exports)
const exportedSchema = {
  root: schemaMod.exports.library.root,
  schema: schemaMod.exports.library.toJSONSchema(),
}
await mkdir('lib', { recursive: true })
const formattedSchema = JSON.stringify(exportedSchema, null, 2) + '\n'
await writeFile('src/server/openui-schema.json', formattedSchema)
await writeFile('lib/openui-schema.json', formattedSchema)
await copyFile('src/server/prompt.txt', 'lib/prompt.txt')

let outLength = 0
try {
  await build({
    entryPoints: ['src/client-entry.tsx'],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome120'],
    jsx: 'automatic',
    charset: 'utf8',
    loader: { '.txt': 'text' },
    plugins: [cssMultilineTextPlugin()],
    minify: false,
    external: [
      'react',
      'react/jsx-runtime',
      'react-dom',
      'react-dom/client',
      '@deepseek-ai/*',
    ],
    outfile: 'lib/.bundle.cjs',
    logLevel: 'info',
  })

  // Server half: ESM for the Loader, with every runtime service external.
  await build({
    entryPoints: ['src/index.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node20'],
    loader: { '.json': 'json' },
    external: ['@deepseek-ai/*', 'node:*'],
    outfile: 'lib/index.js',
    logLevel: 'info',
  })

  const body = await readFile('lib/.bundle.cjs', 'utf8')
  const out =
    'window.__ModuleLoader__.load({\n' +
    `\tid: ${JSON.stringify(ID)},\n` +
    '\tfactory: (require) => {\n' +
    '\t\tvar module = { exports: {} };\n' +
    '\t\tvar exports = module.exports;\n' +
    body +
    '\n\t\treturn module.exports;\n' +
    '\t}\n' +
    '});\n'

  outLength = out.length
  await writeFile('lib/client.js', out)
} finally {
  await rm('lib/.bundle.cjs', { force: true })
}

await assertBundlePassesMarketGate('lib/index.js')
await assertBundlePassesMarketGate('lib/client.js')

await copyFile('src/server/mempipe-worker.py', 'lib/mempipe-worker.py')
const kernelFilesCount = await syncMempipeKernel()
const assetsCount = await syncAssets()
console.log(
  `built lib/client.js (${outLength} bytes), synced ${kernelFilesCount} mempipe kernel files and ${assetsCount} font assets`,
)
