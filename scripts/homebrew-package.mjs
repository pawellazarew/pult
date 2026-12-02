// Produce the cask app from the exact window and CLI built by release.mjs.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [appZip, tarball, output] = process.argv.slice(2).map(p => resolve(p))
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' })
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const work = mkdtempSync(join(tmpdir(), 'pult-cask-'))
try {
  run('ditto', ['-x', '-k', appZip, work])
  const app = join(work, 'Pult.app')
  const bundle = join(app, 'Contents/Resources/homebrew')
  mkdirSync(bundle)
  run('tar', ['-xzf', tarball, '-C', bundle])
  const pkgFile = join(bundle, 'package/package.json')
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
  const version = pkg.version
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Expected a stable Pult version')
  pkg.version += '+homebrew'
  writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n')
  writeFileSync(join(bundle, 'version'), pkg.version + '\n')
  run('tar', ['-czf', join(bundle, 'pult.tgz'), '-C', bundle, 'package'])
  const pin = Object.fromEntries(readFileSync(join(bundle, 'package/runtime.env'), 'utf8').split('\n').filter(l => l.startsWith('PULT_')).map(l => l.split('=')))
  const nodeName = `node-v${pin.PULT_NODE_VERSION}-darwin-arm64`
  const archive = join(work, 'node.tar.gz')
  run('curl', ['-q', '--proto', '=https', '-fsSL', '--retry', '3', '-o', archive, `https://nodejs.org/dist/v${pin.PULT_NODE_VERSION}/${nodeName}.tar.gz`])
  if (sha(archive) !== pin.PULT_NODE_SHA256_DARWIN_ARM64) throw Error('Node SHA-256 mismatch')
  const node = join(bundle, 'node')
  mkdirSync(node)
  run('tar', ['-xzf', archive, '--strip-components=1', '-C', node, ...['bin', 'lib', 'LICENSE'].map(name => nodeName + '/' + name)])
  for (const file of ['pult', 'activate.mjs']) copyFileSync(fileURLToPath(new URL('../packaging/homebrew/' + file, import.meta.url)), join(bundle, file))
  const identity = process.env.PULT_CASK_SIGN_IDENTITY
  const profile = process.env.PULT_CASK_NOTARY_PROFILE
  if (Boolean(identity) !== Boolean(profile)) throw Error('Set both PULT_CASK_SIGN_IDENTITY and PULT_CASK_NOTARY_PROFILE')
  if (identity && profile) {
    const require = createRequire(new URL('../shell/package.json', import.meta.url))
    const { signAsync } = require('@electron/osx-sign')
    const { notarize } = require('@electron/notarize')
    await signAsync({ app, identity, platform: 'darwin', type: 'distribution', preAutoEntitlements: false,
      optionsForFile: () => ({ hardenedRuntime: true, entitlements: fileURLToPath(new URL('../shell/build/entitlements.mac.plist', import.meta.url)) }) })
    await notarize({ appPath: app, keychainProfile: profile })
    run('xcrun', ['stapler', 'validate', app])
    run('spctl', ['--assess', '--type', 'execute', app])
  } else {
    run('codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements,flags,identifier', app])
    console.warn('Local ad-hoc build. Sign and notarize before publishing the Homebrew cask.')
  }
  run('codesign', ['--verify', '--deep', '--strict', app])
  run('ditto', ['-c', '-k', '--keepParent', app, output])
  const template = readFileSync(new URL('../packaging/homebrew/pult.rb.in', import.meta.url), 'utf8')
  writeFileSync(resolve(output, '../pult.rb'), template.replace('@VERSION@', version).replace('@SHA256@', sha(output)))
} finally { rmSync(work, { recursive: true, force: true }) }
