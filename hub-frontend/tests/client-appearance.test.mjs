import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { createComponentHarness } from './helpers/react-harness.mjs'
import * as appearance from '../src/client-appearance.js'
import { setLocale } from '../src/i18n.js'

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const client = { id: 'device-a', name: 'Test device', online: true, authState: 'active', config: appearance.skinConfig('diamond-ice') }
async function fixture(t, api = {}, permissions = ['client.control']) {
  setLocale('zh-CN')
  const calls = [], notices = []
  const page = await createComponentHarness(new URL('../src/screens/Clients.jsx', import.meta.url), {
    exportName: 'ClientDetail', privateExports: ['ClientDetail'], props: { client }, dependencies: {
      '../api.js': { can: permission => permissions.includes(permission), api: {
        clientDetail: async () => structuredClone(client), pushClient: async (...args) => { calls.push(args); return { delivered: true } }, ...api,
      } },
      '../ui.jsx': { Icon: 'Icon', Modal: 'Modal', Confirm: 'Confirm', SelectMenu: 'SelectMenu', toast: text => notices.push(text) },
      '../FilterControls.jsx': {}, '../ListPager.jsx': {}, './RunnerBoard.jsx': {}, './ClientAccessPolicy.jsx': {}, './MailSettings.jsx': {},
      './client-updates.css': {}, './execution-network.css': {}, '../client-appearance.js': appearance,
    },
  })
  page.render(); await page.flush()
  t.after(() => page.unmount())
  const button = text => page.nodes(node => node.type === 'button' && node.props.children === text)[0]
  return { page, calls, notices, button }
}

test('legacy appearance payloads remain compatible with the desktop registry', () => {
  const source = fs.readFileSync(new URL('../../client/core/skin-registry.js', import.meta.url), 'utf8')
  const registry = vm.runInNewContext(source + '\nSkinRegistry')
  for (const id of appearance.remoteSkins) {
    const skin = registry.getSkin(id), patch = appearance.skinConfig(id)
    assert.equal(patch.character, skin.character); assert.equal(patch.theme, skin.palette); assert.equal(patch.tube, skin.tube)
    assert.equal(appearance.selectedSkin(patch), id)
  }
  assert.equal(appearance.selectedSkin({ character: 'bear', theme: 'cnbm' }), '')
  assert.equal(appearance.selectedSkin({ character: 'bear', tube: 'neon' }), '')
  assert.throws(() => appearance.skinConfig('unknown'))
})

test('personal reminder and skin settings are not admin controls', async t => {
  const h = await fixture(t)
  const rendered = JSON.stringify(h.page.render())
  assert.equal(rendered.includes('远程设提醒强度'), false)
  assert.equal(rendered.includes('远程换皮肤'), false)
  assert.equal(rendered.includes('皮肤/视图'), false)
  assert.deepEqual(h.calls, [])
})

test('remote maintenance actions remain available', async t => {
  const h = await fixture(t, {}, ['client.control'])
  assert.ok(h.page.nodes(node => String(JSON.stringify(node.props.children) || '').includes('立即重载客户端'))[0])
  assert.ok(h.page.nodes(node => String(JSON.stringify(node.props.children) || '').includes('发送'))[0])
})

test('device update confirmation waits for Hub and retries only an unaccepted request', async t => {
  const updates = [deferred(), deferred()]
  let attempts = 0, detailReads = 0
  const h = await fixture(t, {
    requestClientUpdate: () => updates[attempts++].promise,
    clientDetail: async () => {
      if (++detailReads > 1) throw Error('detail refresh failed')
      return structuredClone(client)
    },
  }, ['client.update'])
  const modal = () => h.page.nodes(node => node.type === 'Modal')[0]
  const confirm = () => h.page.nodes(node => node.type === 'Confirm')[0]
  h.page.nodes(node => node.props.title === '升级完整客户端')[0].props.onClick()
  const first = confirm().props.onConfirm()
  assert.ok(confirm())
  assert.equal(modal().props.busy, true)
  updates[0].reject(Error('request failed'))
  await first
  assert.ok(confirm())
  assert.equal(modal().props.busy, false)
  const second = confirm().props.onConfirm()
  updates[1].resolve({ delivered: false })
  await second
  assert.equal(confirm(), undefined, 'Hub queued the update even though refreshing device details failed')
  assert.equal(attempts, 2)
  assert.ok(h.notices.some(message => message.includes('已排队')))
  assert.match(h.notices.at(-1), /刷新失败/)
})
