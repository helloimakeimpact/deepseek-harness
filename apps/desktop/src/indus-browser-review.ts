/** Native review window. No navigating, renderer IPC, Node integration or persistent partition. */
import { BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'

const page = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>I/O H</title><style>
body{margin:32px;color:#1a2046;background:#fbfaf7;font:15px/1.55 system-ui}
header{color:#473c94;font-weight:600}h1{font-size:24px;line-height:1.25}
pre{white-space:pre-wrap;overflow-wrap:anywhere;unicode-bidi:plaintext;user-select:text;
background:white;border:1px solid #dbdce7;border-radius:10px;padding:16px;font:14px/1.5 ui-monospace,monospace}
pre:empty,footer[hidden]{display:none}footer{display:flex;gap:12px;position:sticky;bottom:0;background:#fbfaf7;padding:12px 0}
button{font:inherit;border-radius:20px;border:1px solid #29205e;padding:6px 16px;background:white;color:#29205e}
#allow{background:#29205e;color:white}button:focus-visible{outline:3px solid #ee8731}
</style><header>I/O [H] · Indus Orbit</header><h1></h1><p></p><pre id="detail"></pre>
<footer hidden><button id="deny"></button><button id="allow"></button></footer><pre id="results"></pre>`

/** Create the private viewer. Data is inserted only as text, never in a URL or HTML.
 * @param hindi - native display language.
 * @param stop - revoke the session on window loss.
 * @returns native display and review operations.
 */
export async function openBrowserReview(hindi: boolean, stop: () => void) {
  const window = new BrowserWindow({ width: 690, height: 640, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false,
      webviewTag: false, partition: 'io-review-' + randomUUID() } })
  const contents = window.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => { event.preventDefault(); stop() })
  contents.once('render-process-gone', stop)
  contents.once('unresponsive', stop)
  window.once('closed', stop)
  const closed = Promise.withResolvers<false>()
  window.once('closed', () => { closed.resolve(false) })
  const destroy = () => { if (!window.isDestroyed()) window.destroy() }
  try {
    await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page))
    contents.on('did-start-navigation', stop)
  } catch (error) { destroy(); throw error }
  let reviewing = false
  async function show(title: string, note: string, detail: string, action = ''): Promise<boolean> {
    if (reviewing || window.isDestroyed()) return false
    reviewing = true
    try {
      window.show()
      const data = JSON.stringify([title, note, detail, action, hindi ? 'अनुमति न दें' : 'Decline'])
      const result: unknown = await Promise.race([closed.promise, contents.executeJavaScript(`(() => {
        const [title,note,detail,action,no] = ${data}
        const el = s => document.querySelector(s)
        el('h1').textContent = title
        el('p').textContent = note
        el('#detail').textContent = detail
        window.scrollTo(0,0)
        if (!action) return false
        el('footer').hidden = false
        const deny = el('#deny'), allow = el('#allow')
        deny.textContent = no
        allow.textContent = action
        deny.focus({preventScroll:true})
        return new Promise(resolve => {
          function settle(answer) {
            deny.onclick = allow.onclick = null
            el('footer').hidden = true
            resolve(answer)
          }
          deny.onclick = () => settle(false)
          allow.onclick = () => settle(true)
        })
      })()`)])
      return result === true
    } finally { reviewing = false }
  }
  function append(text: string) {
    if (window.isDestroyed()) return
    void contents.executeJavaScript(`(() => {
      const el = document.querySelector('#results')
      el.textContent = (${JSON.stringify(text)} + '\\n\\n' + el.textContent).slice(0,262144)
    })()`).catch(stop)
  }
  return { show, append, destroy }
}
