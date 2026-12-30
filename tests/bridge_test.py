"""End-to-end test of the page bridge: a 'main window' page running the plugin frontend, a separate 'store page' that Millennium
never touches, and a fake Chrome DevTools Protocol (Target/Runtime domains) between them that evaluates in the store page."""
import json, sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent
src = (root / 'tests' / 'client_test.py').read_text()
ns = {'__file__': str(root / 'tests' / 'client_test.py')}
exec(src[:src.index('failures = []')], ns)   # reuses the main-window stubs (STUBS) and the built frontend (built)
STUBS, built = ns['STUBS'], ns['built']
import asyncio
from playwright.async_api import async_playwright

failures = []
def check(name, cond):
    print(('ok   - ' if cond else 'FAIL - ') + name)
    if not cond: failures.append(name)

STORE = 'https://store.steampowered.com/app/620/Portal_2/'
PAGES = {STORE: '<html><body><div id="appHubAppName">Portal 2</div><p>store page</p></body></html>',
         'https://store.steampowered.com/app/10/Other/': '<html><body><div id="appHubAppName">Other</div></body></html>',
         'https://example.com/': '<html><body>not steam</body></html>'}
async def route(r):
    body = PAGES.get(r.request.url)
    if body: await r.fulfill(status=200, content_type='text/html', body=body)
    else: await r.fulfill(status=404, body='nope')

WRAP = """
window.__calls = []; window.__reports = [];
const __orig = window.Millennium.callServerMethod;
window.Millennium.callServerMethod = async (p, fn, a) => {
  window.__calls.push(fn);
  if (fn === 'web_report') { window.__reports.push(JSON.parse(a.json)); return JSON.stringify({ ok: true }); }
  return __orig(p, fn, a);
};
window.CHROME_DEV_TOOLS_PROTOCOL_API_BINDING = { send: (m, p, s) => window.__cdp(m, JSON.stringify(p || {}), s || '') };
0;
"""


async def main():
    async with async_playwright() as pw:
        browser = await pw.chromium.launch()
        ctx = await browser.new_context(viewport={'width': 1280, 'height': 800})
        await ctx.route('**/*', route)
        pages = {}   # targetId -> Playwright page (the "browser views")
        attached = []
        async def new_view(url, target_id):
            p = await ctx.new_page(); await p.goto(url); pages[target_id] = p; return p

        async def cdp(method, raw, session):
            params = json.loads(raw)
            if method == 'Target.getTargets':
                infos = [{'targetId': t, 'type': 'page', 'url': p.url} for t, p in pages.items() if not p.is_closed()]
                infos.append({'targetId': 'T-sw', 'type': 'service_worker', 'url': 'https://store.steampowered.com/sw.js'})
                return json.dumps({'targetInfos': infos})
            if method == 'Target.attachToTarget':
                attached.append(params['targetId']); return json.dumps({'sessionId': 'S-' + params['targetId']})
            if method == 'Target.detachFromTarget':
                return json.dumps({})
            if method == 'Runtime.evaluate':
                page = pages[session[2:]]
                try:
                    value = await page.evaluate("expr => (0, eval)(expr)", params['expression'])
                    return json.dumps({'result': {'type': 'string', 'value': value}})
                except Exception as e:
                    return json.dumps({'exceptionDetails': {'text': str(e)[:200]}})
            return json.dumps({})

        async def main_window(cdp_present=True):
            w = await ctx.new_page()
            await w.expose_function('__cdp', cdp)
            await w.set_content('<html><body><p>Steam</p></body></html>')
            await w.evaluate(STUBS)
            await w.evaluate(WRAP if cdp_present else WRAP.replace("window.CHROME_DEV_TOOLS_PROTOCOL_API_BINDING = ", "window.__unused = "))
            await w.evaluate("window.__settings = { ...window.__settings, pill: false, inline: true }; window.__notes['app:620'] = { text: 'from the main window', label: 'Portal 2' }; 0;")
            await w.add_script_tag(content=built)
            await w.wait_for_function("window.__moreNotes && window.__moreNotes.store.status === 'ready'", timeout=4000)
            return w

        store = await new_view(STORE, 'T1')
        await new_view('https://example.com/', 'T2')           # not a Steam page: must be left alone
        win = await main_window()

        await store.wait_for_function("document.documentElement.getAttribute('data-more-notes') === 'ready'", timeout=10000)
        check('the page bridge placed the script and it loaded the notes through the bridge', True)
        await store.wait_for_selector('.morenotes', timeout=5000)
        await win.wait_for_function('window.__reports.length > 0', timeout=5000)
        check('the page script shows the note that lives in the main window', await store.locator('.morenotes').count() == 1 and 'from the main window' in await store.inner_text('.morenotes'))
        rep = await win.evaluate('window.__reports')
        check('the script reported to the backend: ok, via the page bridge', bool(rep) and rep[-1].get('ok') is True and rep[-1].get('via') == 'page bridge (CDP)' and rep[-1].get('host') == 'store.steampowered.com')
        check('only the Steam page got a session (not example.com or the service worker)', attached == ['T1'])
        check('the settings window says the bridge is watching one page', 'watching 1 store/community page' in await win.evaluate('window.__moreNotes.pageBridge.describe()'))

        await store.click('.morenotes a'); await store.fill('.morenotes textarea', 'saved through the bridge'); await store.click('text=Save')
        await win.wait_for_function("window.__notes['app:620'] && window.__notes['app:620'].text === 'saved through the bridge'", timeout=8000)
        check('a note saved on the page reaches the backend through the bridge', True)

        # requests for anything but get_all / get_settings / set_note / web_report are ignored
        before = len(await win.evaluate('window.__calls'))
        await store.evaluate("window.__moreNotesQ.out.push({ id: 9001, fn: 'restore_backup', request: '{}' }, { id: 9002, fn: 'set_settings', request: '{}' }); 0")
        await win.wait_for_timeout(900)
        calls = (await win.evaluate('window.__calls'))[before:]
        check('the bridge refuses functions the page may not call (restore_backup, set_settings)', 'restore_backup' not in calls and 'set_settings' not in calls)

        # a page where the script is already running is left alone
        other = await new_view('https://store.steampowered.com/app/10/Other/', 'T3')
        await other.evaluate("window.__moreNotesWeb = true; document.documentElement.setAttribute('data-more-notes', 'ready'); 0")
        await win.wait_for_timeout(2200)
        check('a page whose script is already running is not touched', await other.evaluate("typeof window.__moreNotesTake") == 'undefined')

        # switching the bridge off stops placing the script into new pages
        await win.evaluate("__moreNotes.store.saveSettings({ pagebridge: false })")
        third = await new_view('https://store.steampowered.com/app/620/Portal_2/', 'T4')
        await third.wait_for_timeout(2500)
        check('with the page bridge switched off nothing is placed into a new page', await third.evaluate("document.documentElement.getAttribute('data-more-notes')") is None and await win.evaluate('window.__moreNotes.pageBridge.describe()') == 'off')

        # no Chrome DevTools Protocol available: a clear status, no crash
        w2 = await main_window(cdp_present=False)
        await w2.wait_for_function("window.__moreNotes.pageBridge.describe().startsWith('error')", timeout=4000)
        check("without Millennium's DevTools protocol the status says why", 'Chrome DevTools Protocol' in await w2.evaluate('window.__moreNotes.pageBridge.describe()'))
        await browser.close()

asyncio.run(asyncio.wait_for(main(), 100))
print('\n%d failure(s)' % len(failures))
sys.exit(1 if failures else 0)
