/** Opt-in macOS preview. Only the main process can choose the grant, folder and permissions. */
import { dialog } from 'electron'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import type { IndusAuth } from './indus-auth.ts'
import { startBrowserChild } from './indus-browser-child.ts'
import { openBrowserReview } from './indus-browser-review.ts'
import { offerBrowserLaunch } from './indus-runtime-handoff.ts'

const modes = ['observe', 'plan', 'build', 'run'] as const
const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
type Resources = { node: string; dsh: string; helperExecutable: string; version: string }
type Review = Awaited<ReturnType<typeof openBrowserReview>>

async function selectedPaths(root: string, files: string[]) {
  if (!files.length || files.length > 32 || root === '/' || hidden.test(root)) throw new Error('Invalid selection')
  const paths: string[] = []
  for (const file of files) {
    const path = relative(root, file)
    if (isAbsolute(path) || path === '' || path === '..' || path.startsWith('../') || hidden.test(path)
      || await realpath(file) !== file) throw new Error('Select regular files in this folder')
    paths.push(path)
  }
  return paths.sort()
}

/** Native owner independent from inspection and normal desktop sessions.
 * @param auth - current desktop identity.
 * @param resources - installation-owned paths.
 * @param hindi - display language.
 * @returns menu commands and an awaited shutdown hook.
 */
export function browserLauncher(auth: IndusAuth, resources: Resources, hindi: boolean) {
  let active: { stop: AbortController; done: Promise<void> } | undefined
  const t = (en: string, hi: string) => hindi ? hi : en
  const title = t('I/O H · Browser preview', 'I/O H · ब्राउज़र पूर्वावलोकन')
  function report(message: string) {
    void dialog.showMessageBox({ type: 'warning', title, message }).catch(() => undefined)
  }
  async function run(stop: AbortController) {
    const { signal } = stop
    let child: ReturnType<typeof startBrowserChild> | undefined
    let offer: Awaited<ReturnType<typeof offerBrowserLaunch>> | undefined
    let review: Review | undefined
    const cancel = () => { stop.abort() }
    const ended = Promise.withResolvers<void>()
    signal.addEventListener('abort', () => { review?.destroy(); ended.resolve() }, { once: true })
    // macOS file pickers can outlive sign-out. They hold no worker or model resources.
    const pick = (request: ReturnType<typeof dialog.showOpenDialog>) =>
      Promise.race([request, ended.promise.then(() => ({ canceled: true, filePaths: [] as string[] }))])
    let failure = t('Check your I/O H credit connection and the browser preview service.', 'I/O H क्रेडिट कनेक्शन और ब्राउज़र सेवा जाँचें।')
    try {
      const owner = await auth.browserWorkspace(signal)
      const lifetime = auth.createPinnedModelTransport(owner, signal).signal
      lifetime.addEventListener('abort', cancel, { once: true })
      lifetime.throwIfAborted()
      const choice = await dialog.showMessageBox({ title, message: t('Choose a session mode', 'सत्र का मोड चुनें'),
        detail: t('Observe reads selected files. Plan adds planning. Build adds edits to a temporary copy. Run adds commands there. Each edit and command needs your approval.',
          'देखें में चुनी फ़ाइलें पढ़ी जा सकती हैं। योजना में योजना बनती है। बनाएँ में अस्थायी कॉपी बदल सकते हैं। चलाएँ में कमांड भी चला सकते हैं। हर बदलाव और कमांड के लिए अनुमति चाहिए।'),
        buttons: hindi ? ['रद्द करें', 'देखें', 'योजना', 'बनाएँ', 'चलाएँ'] : ['Cancel', 'Observe', 'Plan', 'Build', 'Run'],
        defaultId: 0, cancelId: 0, signal })
      const mode = modes[choice.response - 1]
      if (!mode || signal.aborted) return
      failure = t('Choose up to 32 regular files inside the folder. Avoid links and private files.', 'फ़ोल्डर में 32 तक सामान्य फ़ाइलें चुनें। लिंक और निजी फ़ाइलें न चुनें।')
      const folder = await pick(dialog.showOpenDialog({ title: t('Choose a working folder', 'फ़ोल्डर चुनें'), properties: ['openDirectory'] }))
      if (folder.canceled || !folder.filePaths[0] || signal.aborted) return
      const canonicalRoot = await realpath(folder.filePaths[0])
      signal.throwIfAborted()
      const files = await pick(dialog.showOpenDialog({ title: t('Choose files to copy for review', 'समीक्षा के लिए फ़ाइलें चुनें'),
        defaultPath: canonicalRoot, properties: ['openFile', 'multiSelections'] }))
      if (files.canceled || signal.aborted) return
      const paths = await selectedPaths(canonicalRoot, files.filePaths)
      signal.throwIfAborted()
      const approved = { ...owner, canonicalRoot, mode }
      const policy = { ...approved, protocol: 'indus-orbit.owned-runtime.v1', engine: 'io-h', engineVersion: resources.version,
        applicationOrigin: 'https://indusorbit.com', sessionId: randomUUID(), instanceId: randomUUID(), lifetimeMs: 900_000 } as const
      const summary = [auth.identity?.email, owner.workspaceId, mode, canonicalRoot].join('\n')
      const viewer = await openBrowserReview(hindi, cancel)
      review = viewer
      signal.throwIfAborted()
      if (!await viewer.show(t('Review local copies', 'स्थानीय कॉपी जाँचें'), t('Copy only these files for local review. Exclude keys and sensitive data.',
        'केवल इन फ़ाइलों की स्थानीय कॉपी बनाएँ। पासवर्ड और संवेदनशील जानकारी शामिल न करें।'),
      [summary, ...paths].join('\n'), t('Prepare copies', 'कॉपी बनाएँ'))) return
      signal.throwIfAborted()
      failure = t('Unable to prepare the isolated session. Check the packaged helper, file sizes and local Docker image.',
        'अलग सत्र तैयार नहीं हुआ। हेल्पर, फ़ाइलों का आकार और स्थानीय Docker इमेज जाँचें।')
      const running = t('Session active', 'सत्र चालू है')
      const note = t('Close this window to stop. Results below are untrusted. Changes stay in the temporary copy.',
        'रोकने के लिए विंडो बंद करें। नीचे के परिणाम जाँचें। बदलाव अस्थायी कॉपी में ही रहेंगे।')
      const worker = startBrowserChild({ node: resources.node,
        entry: join(resources.dsh, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'indus-browser-worker.js'),
        helperExecutable: resources.helperExecutable, paths, policy, signal,
        async approve(tool, args) {
          if (signal.aborted || !((tool === 'run_command' && mode === 'run')
            || (tool === 'write_file' && (mode === 'build' || mode === 'run')))) return false
          const detail = JSON.stringify(args, null, 2)
          if (!detail || detail.length > 96 * 1024 || hidden.test(detail.replaceAll('\n', ''))) return false
          try {
            const allowed = await viewer.show(t('Review this action', 'कार्रवाई जाँचें'), tool + ' · ' + mode,
              detail, t('Allow once', 'एक बार अनुमति दें'))
            if (signal.aborted) return false
            await viewer.show(running, note, summary)
            return allowed && !signal.aborted
          } catch { cancel(); return false }
        },
        result(tool, args, output) {
          if (!signal.aborted) viewer.append(tool + '\n' + JSON.stringify(args) + '\n' + output)
        },
      })
      child = worker
      void worker.done.then((status) => {
        if (!signal.aborted && !status.ok) report(failure)
        cancel()
      }, cancel)
      const manifest = await worker.manifest
      signal.throwIfAborted()
      const details = manifest.files.map(file => file.path + ' · ' + String(file.bytes) + ' B\n' + file.sha256)
      if (!await viewer.show(t('Connect to I/O Port?', 'I/O Port से जोड़ें?'),
        t('Up to 15 minutes. The website receives the folder path. Prompts and selected file content may reach the model provider and use workspace credits. Review the file hashes below.',
          'अधिकतम 15 मिनट। वेबसाइट को फ़ोल्डर पथ मिलेगा। प्रॉम्प्ट और चुनी फ़ाइलों का डेटा मॉडल प्रदाता तक जा सकता है और क्रेडिट लग सकते हैं। फ़ाइल हैश जाँचें।'),
        [summary, ...details].join('\n\n'), t('Create one-time code', 'एक बार का कोड बनाएँ'))) return
      signal.throwIfAborted()
      failure = t('Connection ended. Check the account, workspace, mode and model access, then create a new code.',
        'कनेक्शन समाप्त हुआ। खाता, कार्यक्षेत्र, मोड और मॉडल की अनुमति जाँचकर नया कोड बनाएँ।')
      offer = await offerBrowserLaunch({ auth, approved, signal,
        policy: { requestBytes: 1024 * 1024, responseBytes: 16 * 1024 * 1024, concurrentRequests: 4, requestTimeoutMs: 180_000 },
        async launch(broker, ticket) {
          await viewer.show(t('Starting isolated session…', 'अलग सत्र शुरू हो रहा है…'), note, summary)
          const runtime = await worker.launch(broker, ticket)
          await viewer.show(running, note, summary)
          return runtime
        },
      })
      offer.signal.addEventListener('abort', () => {
        if (!signal.aborted) report(failure)
        cancel()
      }, { once: true })
      offer.signal.throwIfAborted()
      await viewer.show(t('Connect within 60 seconds', '60 सेकंड में जोड़ें'),
        t('Enter this address and code only in I/O Port at https://indusorbit.com with the same mode. Closing this window stops the session.',
          'इसी मोड में केवल https://indusorbit.com के I/O Port में यह पता और कोड दर्ज करें। विंडो बंद करने पर सत्र रुक जाएगा।'),
        [summary, offer.launcherOrigin, offer.code].join('\n\n'))
      await ended.promise
    } catch {
      if (!signal.aborted) report(failure)
    } finally {
      cancel()
      review?.destroy()
      const results = await Promise.allSettled([offer?.close(), child?.close()])
      if (results.some(r => r.status === 'rejected')) report(t('Session cleanup could not be confirmed. Check local Docker.',
        'सत्र बंद होने की पुष्टि नहीं हुई। स्थानीय Docker जाँचें।'))
    }
  }
  function start() {
    if (active) return
    const stop = new AbortController()
    active = { stop, done: run(stop).finally(() => { active = undefined }) }
  }
  async function close() {
    active?.stop.abort()
    await active?.done
  }
  return { start, close, title, stopTitle: t('Stop browser session', 'ब्राउज़र सत्र रोकें') }
}
