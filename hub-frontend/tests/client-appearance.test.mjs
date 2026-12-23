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

function noticeForm(page) {
  const field = type => {
    const section = page.nodes(node => node.props.className?.includes('client-detail-notice'))[0]
    return page.nodes(node => node.type === type, section)[0].props
  }
  return {
    edit: value => page.act(() => field('input').onChange({ target: { value } })),
    text: () => field('input').value,
    send: () => field('button').onClick(),
    disabled: () => field('button').disabled,
  }
}

test('a realtime notice does not invalidate the pending device detail or its fallback', async t => {
  for (const fails of [false, true]) {
    const detail = deferred(), receipt = deferred()
    const { page } = await fixture(t, { clientDetail: () => detail.promise, pushClient: () => receipt.promise })
    const form = noticeForm(page)
    form.edit('First notice')
    const sending = form.send()
    if (fails) {
      receipt.resolve({ delivered: false })
      await sending
      detail.reject(Error('unavailable'))
    } else {
      detail.resolve({ ...client, version: 'fixture-version' })
      await page.flush()
      receipt.resolve({ delivered: true })
      await sending
    }
    await page.flush()
    assert.equal(page.nodes(node => node.props.className === 'client-detail-facts').length, 1)
    if (!fails) assert.match(JSON.stringify(page.render()), /fixture-version/)
    assert.equal(form.text(), fails ? 'First notice' : '')
  }
})

test('a delivery receipt only clears the submitted draft, including when the next draft has the same text', async t => {
  const receipts = [], calls = []
  const { page } = await fixture(t, { pushClient: (...args) => {
    calls.push(args)
    const receipt = deferred()
    receipts.push(receipt)
    return receipt.promise
  } })
  const form = noticeForm(page)
  form.edit('  First notice  ')
  const first = form.send()
  assert.deepEqual(calls, [[client.id, { type: 'notice', text: 'First notice' }]])
  assert.ok(form.disabled())
  form.edit('Next notice')
  receipts[0].resolve({ delivered: true })
  await first
  assert.equal(form.text(), 'Next notice')
  assert.equal(form.disabled(), false)

  const second = form.send()
  form.edit('')
  form.edit('Next notice')
  receipts[1].resolve({ delivered: true })
  await second
  assert.equal(form.text(), 'Next notice')

  const retry = form.send()
  receipts[2].reject(Error('unavailable'))
  await retry
  assert.equal(form.text(), 'Next notice')
  assert.equal(form.disabled(), false)
})

test('a late notice receipt cannot affect another device or a closed detail', async t => {
  const first = deferred(), second = deferred()
  const { page, notices } = await fixture(t, {
    clientDetail: async id => ({ ...client, id }),
    pushClient: id => id === client.id ? first.promise : second.promise,
  })
  const form = noticeForm(page)
  form.edit('Device A')
  const sentToA = form.send()
  page.render({ client: { ...client, id: 'device-b' } })
  await page.flush()
  assert.equal(form.text(), '')
  form.edit('Device B')
  const sentToB = form.send()
  first.resolve({ delivered: true })
  await sentToA
  assert.equal(form.text(), 'Device B')
  assert.equal(form.disabled(), true)
  page.unmount()
  second.resolve({ delivered: true })
  await sentToB
  assert.deepEqual(notices, [])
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
