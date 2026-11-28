#!/usr/bin/env python3
"""
End-to-end UI test: drives the real LLamaDesk frontend in headless Chromium against the mock daemon + mock Ollama.

  pip install playwright && playwright install chromium
  python3 tests/e2e.py            (optional: pip install reportlab python-docx pillow for the attachment tests)

Covers: streaming math rendering, copy semantics, Developer-mode drawer (VRAM estimate, apply/reload), split view with
concurrent models, Markdown + PDF export, async PDF/DOCX/OCR attachments (UI responsiveness), model downloads,
chat management regressions, and Ollama-only fallback.
"""
import asyncio, json, os, shutil, signal, subprocess, sys, tempfile, time, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
from playwright.async_api import async_playwright

PASS, FAIL = [], []
def check(name, cond, detail=''):
    (PASS if cond else FAIL).append(name)
    print(('  ok   ' if cond else '  FAIL ') + name + ((' — ' + str(detail)) if detail and not cond else ''))

def start_mock():
    env = dict(os.environ, MOCK_TOKEN_MS='6')
    p = subprocess.Popen(['node', os.path.join(ROOT, 'tests', 'mock-server.mjs')], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
    for _ in range(50):
        try:
            urllib.request.urlopen('http://127.0.0.1:11500/api/health', timeout=0.5); return p
        except Exception: time.sleep(0.2)
    raise RuntimeError('mock server did not start')

def make_fixtures(d):
    out = {}
    try:
        from reportlab.lib.pagesizes import A4
        from reportlab.pdfgen import canvas
        from reportlab.lib.utils import ImageReader
        from PIL import Image, ImageDraw
        import io, docx
    except Exception as e:
        print('  (skipping attachment tests: install reportlab python-docx pillow)', e); return out
    c = canvas.Canvas(f'{d}/report.pdf', pagesize=A4)
    for p in range(1, 26):
        c.setFont('Helvetica', 10); y = 790
        for i in range(55): c.drawString(60, y, f'Line {i} of page {p}: revenue grew {p*i % 97} percent.'); y -= 13
        c.showPage()
    c.save(); out['report'] = f'{d}/report.pdf'
    img = Image.new('RGB', (1200, 400), 'white'); ImageDraw.Draw(img).text((40, 150), 'SCANNED', fill='black')
    buf = io.BytesIO(); img.save(buf, 'PNG'); buf.seek(0)
    c = canvas.Canvas(f'{d}/mixed.pdf', pagesize=A4); c.setFont('Helvetica', 12)
    c.drawString(60, 780, 'This first page has a real text layer with plenty of words to extract.'); c.showPage()
    c.drawImage(ImageReader(buf), 40, 400, width=500, height=167); c.showPage(); c.save(); out['mixed'] = f'{d}/mixed.pdf'
    dc = docx.Document(); dc.add_heading('Meeting notes', 1); dc.add_paragraph('Action item: ship the daemon. Owner: Alex.'); dc.save(f'{d}/notes.docx'); out['docx'] = f'{d}/notes.docx'
    open(f'{d}/snippet.py', 'w').write('def hello():\n    return "world"\n'); out['py'] = f'{d}/snippet.py'
    return out

def mock_requests():
    return json.load(urllib.request.urlopen('http://127.0.0.1:11500/__mock/requests'))

DONE_A = "LD.app.panes[0].thread.querySelectorAll('.meta').length"

async def main():
    tmp = tempfile.mkdtemp(); fx = make_fixtures(tmp)
    mock = start_mock()
    try:
        async with async_playwright() as p:
            b = await p.chromium.launch()
            ctx = await b.new_context(viewport={'width': 1440, 'height': 900}, accept_downloads=True)
            await ctx.grant_permissions(['clipboard-read', 'clipboard-write'])
            pg = await ctx.new_page()
            errors = []
            pg.on('pageerror', lambda e: errors.append(str(e)))
            pg.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
            pg.on('dialog', lambda d: asyncio.ensure_future(d.accept()))

            print('boot'); 
            await pg.goto('http://127.0.0.1:1420/'); await pg.wait_for_timeout(1600)
            check('engine connects and lists models', 'Engine' in await pg.inner_text('#status'))
            check('defaults to a LLamaDesk-engine model (not Ollama)', (await pg.evaluate("LD.app.panes[0].model().provider")) == 'daemon')

            print('math rendering')
            await pg.fill('#input', 'Show me the math with equations'); await pg.keyboard.press('Enter')
            counts = []
            for _ in range(60):
                counts.append(await pg.evaluate("document.querySelectorAll('.pane[data-pane=a] .katex-display').length"))
                if await pg.evaluate(f"{DONE_A} === 1"): break
                await pg.wait_for_timeout(60)
            check('equations render progressively while streaming', any(0 < c < 4 for c in counts), counts[:12])
            await pg.wait_for_function(f"{DONE_A} === 1", timeout=30000); await pg.wait_for_timeout(1200)
            m = await pg.evaluate("""({d: document.querySelectorAll('.katex-display').length, i: document.querySelectorAll('.math-inline .katex').length,
               err: document.querySelectorAll('.math-error').length, mer: document.querySelectorAll('.mermaid svg').length,
               tbl: document.querySelectorAll('.tbl .katex').length, tasks: document.querySelectorAll('input[type=checkbox]').length,
               nested: document.querySelectorAll('ol li ul li').length, code: document.querySelector('.code code')?.textContent})""")
            check('4 display equations (incl. multi-line aligned, matrix, cases)', m['d'] == 4, m)
            check('inline equations render; currency stays text', m['i'] >= 8 and 'costs $5 and $10' in await pg.inner_text('.answer'), m)
            check('no LaTeX error chips', m['err'] == 0)
            check('math inside table cells', m['tbl'] >= 2)
            check('nested list + task list', m['nested'] == 1 and m['tasks'] == 4)
            check('$$ inside code fence untouched', m['code'] and '$$' in m['code'])
            check('mermaid diagram rendered', m['mer'] == 1)
            await pg.click('.pane[data-pane=a] .actions .icon-btn >> nth=0'); await pg.wait_for_timeout(150)
            clip = await pg.evaluate('navigator.clipboard.readText()')
            check('Copy gives clean Markdown/LaTeX source (not duplicated MathML)', '\\begin{aligned}' in clip and clip.count('\\int_{-\\infty}') == 1, clip[:80])
            await pg.click('.math-block >> nth=0'); await pg.wait_for_timeout(150)
            check('clicking an equation copies its LaTeX', 'e^{-x^2}' in await pg.evaluate('navigator.clipboard.readText()'))

            print('PDF export')
            await pg.evaluate("""async () => { const conv = LD.state.cur; conv.modelName = 'Llama'; const host = document.getElementById('printRoot');
              host.appendChild(await LD.exporter.buildPrintRoot(conv)); document.body.classList.add('printing'); }""")
            pdf = os.path.join(tmp, 'export.pdf'); await pg.pdf(path=pdf, format='A4', print_background=True)
            await pg.evaluate("document.body.classList.remove('printing'); document.getElementById('printRoot').textContent=''")
            if shutil.which('pdftotext'):
                txt = subprocess.run(['pdftotext', '-layout', pdf, '-'], capture_output=True, text=True).stdout
                check('PDF contains the answer text', 'Worked example' in txt and 'quadratic formula' in txt)
            else: print('  (pdftotext missing, skipped)')

            print('Developer mode drawer')
            check('advanced button hidden by default', await pg.is_hidden('#devBtn'))
            await pg.click('#openSettings'); await pg.check('#devMode'); await pg.click('#closeSettings')
            check('Developer mode reveals the button', await pg.is_visible('#devBtn'))
            await pg.click('#devBtn'); await pg.wait_for_timeout(700)
            before = await pg.inner_text('#nglLabel')
            await pg.eval_on_selector('#ctx', "el => { el.value = el.max; el.dispatchEvent(new Event('input')) }")
            await pg.click('#parPlus'); await pg.click('#parPlus'); await pg.wait_for_timeout(500)
            after = await pg.inner_text('#nglLabel')
            check('GPU-layer suggestion reacts to context/parallel (auto VRAM estimate)', before != after and 'All' in before, (before, after))
            await pg.select_option('#ctk', 'q8_0'); await pg.select_option('#ctv', 'q8_0'); await pg.wait_for_timeout(500)
            check('quantized KV cache fits more layers', await pg.inner_text('#nglLabel') != after)
            check('flash attention / KV controls present', await pg.locator('#fa button').count() == 3 and await pg.locator('#batch').count() == 1 and await pg.locator('#ubatch').count() == 1)
            await pg.click('#applyBtn'); await pg.wait_for_timeout(250)
            check('apply & reload shows loading state', 'Loading' in await pg.inner_text('#dState'))
            await pg.wait_for_timeout(900)
            check('model reloads and reports Loaded', 'Loaded' in await pg.inner_text('#dState'))
            await pg.click('#devTabs [data-tab=logs]'); await pg.wait_for_timeout(400)
            check('engine log streams into the Logs tab', 'llama-server' in await pg.inner_text('#logBox'))
            await pg.click('#devClose')

            print('idle unload setting')
            await pg.click('#openSettings'); await pg.select_option('#idleSel', '120'); await pg.click('#closeSettings'); await pg.wait_for_timeout(300)
            st = json.load(urllib.request.urlopen('http://127.0.0.1:11500/api/settings'))
            check('idle timeout is applied on the daemon', st['idle_timeout_secs'] == 120, st)
            await pg.click('#openSettings'); await pg.select_option('#idleSel', '600'); await pg.click('#closeSettings')

            print('custom llama.cpp location')
            await pg.click('#openSettings'); await pg.fill('#llamaPath', '/opt/my-llama'); await pg.press('#llamaPath', 'Tab'); await pg.wait_for_timeout(500)
            st = json.load(urllib.request.urlopen('http://127.0.0.1:11500/api/settings'))
            check('Settings can point the engine at your own llama.cpp', st.get('llama_server_path') == '/opt/my-llama', st.get('llama_server_path'))
            check('result of the check is reported', any('llama.cpp' in t for t in await pg.evaluate("[...document.querySelectorAll('.toast')].map(t => t.textContent)")))
            await pg.fill('#llamaPath', ''); await pg.press('#llamaPath', 'Tab'); await pg.click('#closeSettings')

            print('split view'); 
            await pg.click('#newChat'); await pg.click('#splitBtn'); await pg.wait_for_timeout(300)
            await pg.click('.pane[data-pane=b] .dd-btn'); await pg.click('.pane[data-pane=b] .dd-item:has-text("Qwen3-8B")')
            await pg.fill('#input', 'Compare: show me the math'); await pg.keyboard.press('Enter'); await pg.wait_for_timeout(500)
            check('both panes generate at the same time', await pg.evaluate("LD.app.panes.every(p => p.busy)"))
            await pg.wait_for_function("LD.app.panes.every(p => p.thread.querySelectorAll('.meta').length === 1)", timeout=30000); await pg.wait_for_timeout(1000)
            check('each pane renders the math', await pg.evaluate("LD.app.panes.every(p => p.thread.querySelectorAll('.katex-display').length === 4)"))
            check('reasoning model shows a collapsible block', await pg.locator('.pane[data-pane=b] details.think').count() == 1)
            check('server handled two chats concurrently', mock_requests()['maxActive'] >= 2)
            await pg.click('#exportBtn')
            async with pg.expect_download() as dl: await pg.click('[data-export=md]')
            md = open(await (await dl.value).path()).read()
            check('Markdown export has both panes + raw LaTeX', '## A' in md and '## B' in md and '\\begin{pmatrix}' in md and '<details>' in md)

            if fx:
                print('attachments (async)')
                await pg.click('#splitBtn'); await pg.click('#newChat'); await pg.wait_for_timeout(300)
                await pg.evaluate("""() => { window.__ocr = 0; Tesseract.createWorker = async () => ({ recognize: async () => { window.__ocr++; await new Promise(r => setTimeout(r, 120)); return {data:{text:'SCANNED (OCR)'}}; }, terminate(){} });
                  window.__gaps = []; let last = performance.now(); setInterval(() => { const n = performance.now(); window.__gaps.push(n - last); last = n; }, 16); }""")
                await pg.set_input_files('#file', [fx['report'], fx['mixed'], fx['docx'], fx['py']]); await pg.wait_for_timeout(100)
                check('processing chips show progress and Send waits', await pg.locator('#pending .chip.proc').count() >= 1 and await pg.is_disabled('#send'))
                await pg.wait_for_function("LD.state.pending.length === 4 && LD.state.pending.every(a => a.status === 'ready')", timeout=90000)
                info = await pg.evaluate("Object.fromEntries(LD.state.pending.map(a => [a.name, a]).map(([k,a]) => [k, {m: a.meta && a.meta.method, ocr: a.meta && a.meta.ocrPages, t: a.text || ''}]))")
                check('25-page PDF extracted (text layer, no OCR)', info['report.pdf']['m'] == 'text' and 'Line 3 of page 2' in info['report.pdf']['t'])
                check('mixed PDF: OCR only on the page without text', info['mixed.pdf']['m'] == 'mixed' and info['mixed.pdf']['ocr'] == 1 and (await pg.evaluate('window.__ocr')) == 1)
                check('DOCX extracted in a worker', 'ship the daemon' in info['notes.docx']['t'])
                gaps = await pg.evaluate('window.__gaps')
                check('UI never blocks (max main-thread stall < 150 ms)', max(gaps) < 150, f'{max(gaps):.0f} ms')
                await pg.fill('#input', 'Summarize'); await pg.keyboard.press('Enter')
                await pg.wait_for_function(f"{DONE_A} === 1", timeout=30000)
                last = mock_requests()['requests'][-1]['messages']
                doc_count = sum((m['content'] if isinstance(m['content'], str) else '').count('ship the daemon') for m in last)
                check('document text is sent once (system block), not duplicated', doc_count == 1 and sum(m['role'] == 'system' for m in last) == 1, doc_count)

            print('model downloads')
            await pg.click('#openLibrary'); await pg.click('#libTabs [data-tab=discover]'); await pg.wait_for_timeout(600)
            await pg.click('[data-repo="unsloth/Qwen3-8B-GGUF"]'); await pg.wait_for_timeout(300)
            await pg.click('[data-dl-file="model-Q4_K_M.gguf"]'); await pg.wait_for_timeout(600)
            await pg.click('#closeLibrary'); await pg.wait_for_timeout(200)
            check('background download shows a progress pill', await pg.is_visible('#dlPill'))
            await pg.wait_for_function("document.querySelector('#dlPill').hidden", timeout=20000); await pg.wait_for_timeout(400)
            check('finished download appears in the model list', await pg.evaluate("LD.state.models.some(m => m.name === 'model-Q4_K_M')"))

            print('chat management regressions')
            await pg.click('#newChat')
            async def send(t, n):
                await pg.fill('#input', t); await pg.keyboard.press('Enter'); await pg.wait_for_function(f"{DONE_A} === {n}", timeout=30000)
            await send('first', 1); await send('second', 2)
            await pg.click('.pane[data-pane=a] .regen:visible'); await pg.wait_for_function(f"{DONE_A} === 2", timeout=30000)
            await pg.click('.pane[data-pane=a] .continue-btn:visible'); await pg.wait_for_function(f"{DONE_A} === 3", timeout=30000)
            check('regenerate + continue', await pg.evaluate("LD.state.cur.messages.at(-2).content") == 'Continue.')
            await pg.hover('.msg.user >> nth=0'); await pg.click('.msg.user >> nth=0 >> [data-edit-msg]')
            await pg.fill('.msg-edit-wrap textarea', 'edited'); await pg.click('text=Save & regenerate'); await pg.wait_for_function(f"{DONE_A} === 1", timeout=30000)
            check('edit truncates and regenerates', await pg.evaluate("LD.state.cur.messages.length") == 2)
            await pg.fill('#input', 'q1'); await pg.keyboard.press('Enter'); await pg.wait_for_timeout(20); await pg.fill('#input', 'q2'); await pg.keyboard.press('Enter')
            await pg.wait_for_function("LD.state.cur.messages.length >= 6 && !LD.app.panes[0].busy", timeout=30000)
            check('queued messages are sent in order', await pg.evaluate("LD.state.cur.messages.filter(m => m.role==='user').map(m => m.content)") == ['edited', 'q1', 'q2'])
            await pg.dblclick('.conv.active .conv-main'); await pg.fill('.conv-edit', 'Renamed'); await pg.keyboard.press('Enter')
            await pg.hover('.conv.active'); await pg.click('.conv.active .conv-pin')
            check('rename + pin', await pg.evaluate("LD.state.convs.some(c => c.title === 'Renamed' && c.pinned)"))
            await pg.click('#newTempChat'); await send('secret', 1)
            check('temporary chats are not persisted', 'secret' not in await pg.evaluate("localStorage.getItem('llamadesk.convs')"))
            await pg.reload(); await pg.wait_for_timeout(1500)
            await pg.click('.conv:has-text("Renamed") .conv-main'); await pg.wait_for_timeout(400)
            check('history survives a reload', await pg.evaluate("LD.app.panes[0].thread.querySelectorAll('.msg').length") >= 6)
            await ctx.close()

            print('Ollama-only fallback')
            ctx2 = await b.new_context(viewport={'width': 1100, 'height': 800})
            pg2 = await ctx2.new_page(); await pg2.add_init_script("localStorage.setItem('llamadesk.daemonBase','http://127.0.0.1:19999')")
            await pg2.goto('http://127.0.0.1:1420/'); await pg2.wait_for_timeout(2800)
            check('works with Ollama when the engine is down', 'Ollama' in await pg2.inner_text('#status'))
            await pg2.fill('#input', 'hello'); await pg2.keyboard.press('Enter'); await pg2.wait_for_function("document.querySelector('.meta')", timeout=15000)
            check('Ollama chat streams', 'Ollama says hi' in await pg2.inner_text('.answer'))
            await ctx2.close()
            await b.close()
            check('no JavaScript errors during the whole run', not errors, errors[:3])
    finally:
        os.killpg(os.getpgid(mock.pid), signal.SIGTERM); shutil.rmtree(tmp, ignore_errors=True)
    print(f'\n{len(PASS)} passed, {len(FAIL)} failed')
    sys.exit(1 if FAIL else 0)

asyncio.run(main())
