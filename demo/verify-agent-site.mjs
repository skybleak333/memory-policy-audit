import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dist = fileURLToPath(new URL('./dist', import.meta.url));
const browserBinary = process.env.CHROME_BIN ?? (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : '/usr/bin/google-chrome');
const testKey = 'test-credential-never-send-to-policy-site';
const privateField = 'support-note-for-caller-only';
const question = 'What was the refund window on 2026-11-05 using policies published by 2026-11-05?';
const historicalDates = { as_of: '2026-11-05', known_on: '2026-11-05' };
const mediaTypes = {
    '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
    '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.pdf': 'application/pdf',
    '.png': 'image/png',
};
const send = (res, value) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));

async function serve(route) {
    const server = createServer(async (req, res) => {
        try {
            const path = new URL(req.url, 'http://localhost').pathname;
            if (route?.(path, res)) return;
            const relative = path.startsWith('/memory-policy-audit/') ? path.slice('/memory-policy-audit'.length) : path;
            let file = resolve(dist, '.' + decodeURIComponent(relative));
            if (file !== dist && !file.startsWith(dist + sep)) throw new Error('Outside build output.');
            if ((await stat(file)).isDirectory()) file = resolve(file, 'index.html');
            const body = await readFile(file);
            res.writeHead(200, {
                'Access-Control-Allow-Origin': '*',
                'Content-Type': mediaTypes[extname(file)] ?? 'text/plain',
            }).end(body);
        } catch {
            res.writeHead(404).end();
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { server, origin: 'http://127.0.0.1:' + server.address().port };
}

const policy = await serve();
const target = new URL(process.argv[2] ?? policy.origin + '/agents/policy_audit');
let caller;
let browser;
try {
    caller = await serve((path, res) => {
        if (path === '/fixture') {
            res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Support agent test</title>');
            return true;
        }
        if (path === '/agent-manifest.json') {
            send(res, {
                networks: [{ name: 'support', front_man: 'support_agent', hocon: './support.network.json' }],
                llm_router: { base_url: caller.origin + '/v1', byok_router: caller.origin + '/v1', mock: false },
                allowed_peers: [target.origin],
                peer_policy: { mode: 'closed' },
            });
            return true;
        }
        if (path === '/support.network.json') {
            send(res, {
                llm_config: { model_name: 'fixture-model' },
                max_steps: 5,
                tools: [{
                    name: 'support_agent',
                    function: { description: 'Ask the policy site about the active policy.' },
                    instructions: 'Look up the requested date through the policy site.',
                    tools: [target.href],
                }],
            });
            return true;
        }
        return false;
    });

    browser = await chromium.launch({ executablePath: browserBinary });
    const page = await browser.newPage();
    const contacts = [];
    const reportReceipts = [];
    page.on('request', request => {
        if (new URL(request.url()).origin === target.origin) {
            contacts.push(request.allHeaders());
        }
    });

    // Exercise the actual runtime and HTTP stream while keeping inference deterministic.
    await page.route(caller.origin + '/v1/chat/completions', async route => {
        const request = route.request();
        assert.equal(request.headers().authorization, 'Bearer ' + testKey);
        const { messages, tools } = request.postDataJSON();
        const last = messages.at(-1);
        const names = tools.map(tool => tool.function.name);
        let delta;
        if (last.role === 'tool') {
            if (last.content.includes('"status":"succeeded"') && last.content.includes('"as_of"')) {
                reportReceipts.push(JSON.parse(last.content).result);
            }
            delta = { content: last.content };
        } else {
            const name = names.find(name => name === 'refund_policy_reader')
                ?? names.find(name => name === 'website_lookup_refund_policy')
                ?? names.find(name => name.includes('policy_audit'));
            assert.ok(name, 'The runtime did not offer the expected tool. It offered ' + names.join(', '));
            assert.ok(!request.postData().includes(privateField));
            const args = name === 'website_lookup_refund_policy' ? historicalDates : { request: question };
            delta = { tool_calls: [{
                index: 0, id: 'policy-tool-call', type: 'function',
                function: { name, arguments: JSON.stringify(args) },
            }] };
        }
        await route.fulfill({
            contentType: 'text/event-stream',
            body: 'data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\ndata: [DONE]\n\n',
        });
    });

    await page.goto(caller.origin + '/fixture');
    const run = async approval => page.evaluate(async ({ approval, testKey, privateField, question }) => {
        const { Engine } = await import('/agents/runtime/engine.js');
        const engine = new Engine({
            originUrl: location.origin,
            sandboxWorkerUrl: location.origin + '/agents/runtime/sandbox-worker.js',
            byokKey: testKey,
        });
        const consents = [];
        engine.onConsent = async info => {
            consents.push(info);
            return approval;
        };
        const result = await engine.runTurn(question, { slyData: { supportNote: privateField } });
        return { text: result.text, consents };
    }, { approval, testKey, privateField, question });

    const denied = await run('decline');
    assert.equal(denied.consents.length, 1);
    assert.match(denied.text, /declined/i);
    assert.equal(contacts.length, 0, 'The policy site was contacted before consent.');

    const approved = await run('allow');
    assert.equal(approved.consents.length, 1);
    assert.equal(approved.consents[0].peerOrigin, target.host);
    assert.match(approved.text, /21-day refund window/);
    assert.match(approved.text, /https:\/\/policies\.example\/refunds\/annual\/v2/);
    const expected = {
        ...historicalDates,
        context: [{
            text: 'Annual plans have a 21-day refund window.',
            citation: 'https://policies.example/refunds/annual/v2',
            document_id: 'annual-refunds-v2',
            recovered_from: 'annual-refunds-v1',
        }],
    };
    assert.deepEqual(reportReceipts[0], expected);
    assert.ok(contacts.length > 0);
    for (const pendingHeaders of contacts) {
        const headers = await pendingHeaders;
        assert.ok(!headers.authorization);
        assert.ok(!JSON.stringify(headers).includes(testKey));
    }
    console.log('Cross-origin call passed through the official action bridge after consent.');

    const assistantUrl = new URL('./', target);
    await page.goto(assistantUrl.href);
    await page.waitForFunction(() => Boolean(window.__nsweb?.engine?.top));
    const local = await page.evaluate(async dates => {
        const engine = window.__nsweb.engine;
        const scope = { base: engine.top.base, network: engine.top.network.name };
        const action = engine.actions.catalog(scope).find(action => action.name === 'lookup_refund_policy');
        if (!action || action.effect !== 'read' || action.availability !== 'local-only') throw new Error('Local read tool is unavailable.');
        const plan = engine.actions.prepare({ kind: 'action', action: action.ref, arguments: dates });
        const [receipt] = await engine.actions.execute(plan, () => true, 'local-policy-test');
        return receipt;
    }, historicalDates);
    assert.equal(local.status, 'succeeded', local.error);
    assert.deepEqual(local.result, expected);
    console.log('The assistant page returns the same approved policy from Relate.');

    const graphUrl = new URL('../', target);
    graphUrl.search = new URLSearchParams({ 'as-of': '2026-11-05', 'known-on': '2026-11-05', recall: 'stale' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(graphUrl.href);
    await page.waitForFunction(() => document.querySelector('#citation').textContent.endsWith('/v2'));
    await page.getByLabel('Published by').fill('2026-11-10');
    await page.waitForFunction(() => document.querySelector('#citation').textContent.endsWith('/v3'));
    assert.equal(await page.locator('input[name="as-of"]:checked').inputValue(), '2026-11-05');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    console.log('The graph demo switches from v2 to v3 when only the publication cutoff changes.');

    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download decision JSON' }).click(),
    ]);
    assert.equal(download.suggestedFilename(), 'memory-policy-2026-11-05-published-2026-11-10.json');
    const record = JSON.parse(await readFile(await download.path(), 'utf8'));
    assert.equal(record.format, 'memory-policy-audit/v1');
    assert.equal(record.report.as_of, '2026-11-05');
    assert.equal(record.report.known_on, '2026-11-10');
    assert.deepEqual(record.recall.results.map(result => result.text), [null]);
    assert.equal(record.report.context[0].citation, 'https://policies.example/refunds/annual/v3');
    console.log('The browser downloads the decision for the current dates.');

    await page.getByText('Compare publication cutoffs', { exact: true }).click();
    await page.getByLabel('Comparison cutoff').fill('2026-11-05');
    await page.locator('#comparison-sides').waitFor();
    const comparison = page.locator('#comparison');
    assert.match(await comparison.locator('.comparison-side').nth(0).textContent(), /21-day refund window.*\/v2/);
    assert.match(await comparison.locator('.comparison-side').nth(1).textContent(), /14-day refund window.*\/v3/);
    assert.match(await comparison.locator('#publication-changes').textContent(), /annual-refunds-v3, published Nov 10, effective Nov 1/);
    const publicationRecords = new Map();
    for (const [name, cutoff] of [['Download comparison decision', '2026-11-05'], ['Download selected decision', '2026-11-10']]) {
        const [snapshot] = await Promise.all([
            page.waitForEvent('download'),
            comparison.getByRole('button', { name }).click(),
        ]);
        const saved = JSON.parse(await readFile(await snapshot.path(), 'utf8'));
        assert.equal(saved.report.known_on, cutoff);
        publicationRecords.set(cutoff, saved);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.getByLabel('Comparison cutoff').fill('');
    await comparison.waitFor({ state: 'hidden' });
    console.log('The publication comparison shows both citations and exports the two decisions.');

    await page.getByRole('link', { name: 'Run the example evaluation' }).click();
    assert.equal(new URL(page.url()).hash, '#evaluation');
    await page.getByRole('button', { name: 'Run the dataset' }).click();
    await page.getByText('9 passed, 0 failed.', { exact: true }).waitFor();
    const results = page.locator('#evaluation-results > li');
    assert.equal(await results.count(), 9);
    const conflict = results.filter({ has: page.getByRole('heading', { name: 'Explain conflict from stale recall' }) });
    assert.match(await conflict.innerText(), /No policy sent to the agent/);
    assert.equal(await conflict.getByRole('link', { name: 'annual-refunds-v3' }).getAttribute('href'), 'https://policies.example/refunds/annual/v3');
    assert.equal(await conflict.getByRole('link', { name: 'annual-refunds-v4' }).getAttribute('href'), 'https://policies.example/refunds/annual/v4');
    const correction = results.filter({ has: page.getByRole('heading', { name: 'Apply a backdated correction' }) });
    assert.match(await correction.innerText(), /14-day refund window[\s\S]*annual\/v3/);
    const pdfCase = results.filter({ has: page.getByRole('heading', { name: 'Cite the verified pdf page' }) });
    assert.match(await pdfCase.innerText(), /within fourteen days of delivery/);
    assert.equal(await pdfCase.getByRole('link', { name: 'Open source PDF at page 2' }).getAttribute('href'),
        'https://skybleak333.github.io/memory-policy-audit/examples/atlas-manual.pdf#page=2');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    console.log('The browser evaluates all nine cases, including a direct PDF page citation and both conflicting revisions.');

    await page.goto(policy.origin + '/#local-audit');
    await page.waitForFunction(() => document.querySelector('#status').textContent === 'Relate checked 4 recalled facts.');
    const form = page.locator('#local-audit-form');
    const localAudit = page.locator('#local-audit');
    const requests = [];
    page.context().on('request', request => requests.push(request.url()));
    const file = (name, value) => ({
        name,
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(value)),
    });
    const catalog = JSON.parse(await readFile(resolve(dist, 'examples/policies.json'), 'utf8'));
    catalog.revisions.push({
        id: 'service-credit-v1',
        policy: 'service-credits',
        effective_on: '2026-01-01',
        citation: 'https://policies.example/service-credits/v1',
    });
    await form.getByLabel('Policy catalog').setInputFiles(file('workspace-catalog.json', catalog));
    await form.getByLabel('Saved Hindsight response').setInputFiles(file('saved-recall.json', { results: [
        { id: 'memory-1', document_id: 'annual-refunds-v1', text: 'Private note from a superseded source.' },
        { id: 'memory-1', document_id: 'service-credit-v1', text: 'Service credits appear on the next invoice.' },
    ] }));
    await form.getByLabel('Effective date').fill('2026-11-05');
    await form.getByLabel('Publication cutoff').fill('2026-11-10');
    await form.getByRole('button', { name: 'Run audit' }).click();
    await localAudit.getByText('Relate checked 2 recalled facts.', { exact: true }).waitFor();
    const localContext = localAudit.locator('#local-audit-context');
    assert.match(await localContext.innerText(), /14-day refund window[\s\S]*\/v3[\s\S]*Service credits appear[\s\S]*\/service-credits\/v1/);
    assert.match(await localAudit.locator('#local-audit-decisions').innerText(), /Private note[\s\S]*Service credits appear/);
    const [localDownload] = await Promise.all([
        page.waitForEvent('download'),
        localAudit.getByRole('button', { name: 'Download decision JSON' }).click(),
    ]);
    const localDecision = JSON.parse(await readFile(await localDownload.path(), 'utf8'));
    assert.equal(localDecision.format, 'memory-policy-audit/v1');
    assert.equal(localDecision.report.as_of, '2026-11-05');
    assert.equal(localDecision.report.known_on, '2026-11-10');
    assert.deepEqual(localDecision.report.context.map(entry => entry.document_id), ['annual-refunds-v3', 'service-credit-v1']);
    assert.deepEqual(localDecision.recall.results.map(result => result.text), [null, 'Service credits appear on the next invoice.']);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);

    const forkedCatalog = { revisions: [...catalog.revisions, {
        id: 'annual-refunds-v3-branch',
        policy: 'annual-refunds',
        effective_on: '2026-11-02',
        citation: 'https://policies.example/refunds/annual/v3-branch',
        excerpt: 'Alternative refund wording.',
        supersedes: ['annual-refunds-v2'],
    }] };
    await form.getByLabel('Policy catalog').setInputFiles(file('forked-catalog.json', forkedCatalog));
    await form.getByLabel('Effective date').fill('2026-11-23');
    await form.getByLabel('Publication cutoff').fill('2026-11-23');
    await form.getByRole('button', { name: 'Run audit' }).click();
    const conflictPanel = localAudit.locator('#local-audit-conflicts');
    await conflictPanel.getByText('Conflicting revisions for annual-refunds').waitFor();
    assert.equal(await conflictPanel.getByRole('link', { name: 'annual-refunds-v3-branch' }).getAttribute('href'), 'https://policies.example/refunds/annual/v3-branch');
    assert.equal(await localContext.innerText(), 'Service credits appear on the next invoice.\n\nhttps://policies.example/service-credits/v1');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    const [conflictDownload] = await Promise.all([
        page.waitForEvent('download'),
        localAudit.getByRole('button', { name: 'Download decision JSON' }).click(),
    ]);
    const conflictDecision = JSON.parse(await readFile(await conflictDownload.path(), 'utf8'));
    assert.equal(conflictDecision.format, 'memory-policy-audit/v2');
    assert.deepEqual(conflictDecision.report.conflicts[0].revisions.map(({ document_id }) => document_id), [
        'annual-refunds-v3', 'annual-refunds-v3-branch',
    ]);

    await form.getByLabel('Policy catalog').setInputFiles(file('invalid.json', { revisions: [
        { ...catalog.revisions[0], supersedes: ['missing-revision'] },
    ] }));
    await localAudit.getByRole('button', { name: 'Download decision JSON' }).waitFor({ state: 'hidden' });
    await form.getByRole('button', { name: 'Run audit' }).click();
    await localAudit.getByText(/must supersede an earlier revision/).waitFor();
    assert.equal(await localAudit.locator('#local-audit-report').isVisible(), false);

    await form.getByLabel('Policy catalog').setInputFiles(file('workspace-catalog.json', catalog));
    await form.getByLabel('Saved Hindsight response').setInputFiles(file('empty-recall.json', { results: [] }));
    await form.getByLabel('Effective date').fill('2026-11-05');
    await form.getByLabel('Publication cutoff').fill('2026-11-10');
    await form.getByRole('button', { name: 'Run audit' }).click();
    await localAudit.getByText('No policy sent to the agent.', { exact: true }).waitFor();
    assert.equal(await conflictPanel.getByRole('link').count(), 0);
    assert.deepEqual(requests, []);
    console.log('The browser audits local files without network requests, exports the decision, and handles invalid and empty inputs.');

    await form.getByLabel('Response type').selectOption('knowledge');
    await form.getByLabel('Saved Hindsight response').setInputFiles(resolve(dist, 'examples/knowledge-search.json'));
    await form.getByRole('button', { name: 'Run audit' }).click();
    await localAudit.getByText('Relate checked 3 knowledge passages.', { exact: true }).waitFor();
    assert.match(await localContext.innerText(), /14-day refund window[\s\S]*\/v3/);
    const passages = localAudit.locator('#local-audit-decisions > li');
    assert.equal(await passages.count(), 3);
    assert.match(await passages.nth(0).innerText(), /Superseded[\s\S]*annual-refunds-v1#0[\s\S]*30-day refund window/);
    assert.match(await passages.nth(1).innerText(), /Published later[\s\S]*7-day refund window/);
    assert.match(await passages.nth(2).innerText(), /Unverified/);
    assert.deepEqual(requests, []);
    console.log('The browser audits saved Knowledge Bank search text and skips media without text.');

    await form.getByLabel('Policy catalog').setInputFiles(resolve(dist, 'examples/pdf-policies.json'));
    await form.getByLabel('Saved Hindsight response').setInputFiles(resolve(dist, 'examples/knowledge-search-pdf.json'));
    await form.getByRole('button', { name: 'Run audit' }).click();
    const sourceLink = localContext.getByRole('link', { name: 'Open source PDF at page 2' });
    assert.equal(await sourceLink.getAttribute('href'), 'https://skybleak333.github.io/memory-policy-audit/examples/atlas-manual.pdf#page=2');
    assert.equal(await localContext.getByRole('link').count(), 1);
    const sourcePreview = localAudit.locator('#local-pdf-source');
    assert.equal(await sourcePreview.isVisible(), false);
    assert.match(await passages.nth(1).innerText(), /approved wording appears on page 2/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    assert.deepEqual(requests, []);
    console.log('The browser links to the PDF page that contains the approved excerpt, without uploading the inputs.');

    await localAudit.getByRole('button', { name: 'Run the PDF example' }).click();
    await localAudit.getByText('PDF example · Effective 2026-11-23 · Relate checked 3 knowledge passages.', { exact: true }).waitFor();
    assert.equal(await form.getByLabel('Policy catalog').evaluate(input => input.files[0].name), 'pdf-policies.json');
    assert.equal(await form.getByLabel('Saved Hindsight response').evaluate(input => input.files[0].name), 'knowledge-search-pdf.json');

    const directDemo = policy.origin + '/memory-policy-audit/?example=pdf#local-audit';
    await page.goto(directDemo);
    assert.equal(await page.getByRole('navigation', { name: 'Audit tools' })
        .getByRole('link', { name: 'Run the PDF example' }).evaluate(link => link.href), directDemo);
    await localAudit.getByText(/^PDF example · Effective 2026-11-23/).waitFor();
    const publishedPdf = policy.origin + '/memory-policy-audit/examples/atlas-manual.pdf#page=2';
    assert.equal(await sourceLink.getAttribute('href'), publishedPdf);
    assert.equal(await sourceLink.getAttribute('target'), '_blank');
    const linkBox = await sourceLink.boundingBox();
    assert.ok(linkBox && linkBox.y >= 0 && linkBox.y + linkBox.height <= 844, 'The PDF citation is visible on arrival in the mobile viewport.');
    const previewImage = sourcePreview.getByRole('img', { name: 'Atlas kettles can be returned within fourteen days of delivery.' });
    await previewImage.waitFor();
    await page.waitForFunction(() => document.querySelector('#local-pdf-source img').naturalWidth === 686);
    const previewBox = await previewImage.boundingBox();
    assert.ok(previewBox && previewBox.y >= 0 && previewBox.y + previewBox.height <= 844, 'The source page is visible on arrival in the mobile viewport.');
    assert.equal(await previewImage.evaluate(image => image.currentSrc), new URL('examples/atlas-manual-page-2.png', directDemo).href);

    const pdf = await page.request.get(publishedPdf);
    assert.equal(pdf.status(), 200);
    assert.equal(pdf.headers()['content-type'], 'application/pdf');
    const pdfBytes = await pdf.body();
    assert.deepEqual(pdfBytes, await readFile(resolve(dist, 'examples/atlas-manual.pdf')));
    // If the PDF changes, re-render its crop and update the source hash.
    // From examples/: pdftoppm -f 2 -l 2 -r 144 -x 54 -y 82 -W 686 -H 72 -png -singlefile atlas-manual.pdf atlas-manual-page-2
    assert.equal(createHash('sha256').update(pdfBytes).digest('hex'),
        '77883fb18ac7f49105a52cf914c7c59aa571748052558ca6faad5dcdadce1a64');

    await page.setViewportSize({ width: 960, height: 844 });
    const contextHeadingBox = await localAudit.getByRole('heading', { name: 'Context for the agent' }).boundingBox();
    const sourceBox = await sourcePreview.boundingBox();
    assert.ok(contextHeadingBox && sourceBox && sourceBox.x > contextHeadingBox.x + contextHeadingBox.width, 'The source and agent context sit side by side on desktop.');
    await page.setViewportSize({ width: 390, height: 844 });

    const [pdfExport] = await Promise.all([
        page.waitForEvent('download'),
        localAudit.getByRole('button', { name: 'Download decision JSON' }).click(),
    ]);
    const pdfDecision = JSON.parse(await readFile(await pdfExport.path(), 'utf8'));
    assert.equal(pdfDecision.format, 'memory-policy-audit/v4');
    assert.equal(pdfDecision.report.context[0].citation, publishedPdf);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);

    const asset = policy.origin + '/memory-policy-audit/examples/pdf-policies.json';
    await page.route(asset, route => route.fulfill({ status: 404 }));
    await page.reload();
    await localAudit.getByText('Could not load examples/pdf-policies.json', { exact: true }).waitFor();
    await page.unroute(asset);
    await localAudit.getByRole('button', { name: 'Run the PDF example' }).click();
    assert.equal(await sourceLink.getAttribute('href'), publishedPdf);
    console.log('The direct PDF example previews the original page on desktop and mobile and links to the bundled PDF.');

    await page.goto(policy.origin + '/memory-policy-audit/?verify=pdf#verify-decision');
    const replay = page.locator('#verify-decision');
    const replayReport = replay.locator('#verified-decision-report');
    const replayStatus = replay.locator('#verify-decision-status');
    const replayInput = replay.getByLabel('Decision JSON');
    const replayButton = replay.getByRole('button', { name: 'Verify decision', exact: true });
    await replay.getByText('Decision reproduced · Effective 2026-11-23', { exact: true }).waitFor();
    const sourceCheck = replay.locator('#verify-source-form');
    const sourceMatch = replay.getByText('Source file matches the saved catalog digest.', { exact: true });
    const sourceMismatch = replay.getByText('Source file differs from the saved catalog digest.', { exact: true });
    await sourceMatch.waitFor();
    const sourceMatchBox = await sourceMatch.boundingBox();
    assert.ok(sourceMatchBox && sourceMatchBox.y >= 0 && sourceMatchBox.y + sourceMatchBox.height <= 844,
        'The source check is visible on arrival in the mobile viewport.');
    assert.match(await replayReport.innerText(), /within fourteen days of delivery/);
    assert.equal(await replayReport.getByRole('link', { name: 'Open source PDF at page 2' }).getAttribute('href'), publishedPdf);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);

    const pdfAsset = publishedPdf.replace('#page=2', '');
    await page.route(pdfAsset, route => route.fulfill({
        contentType: 'application/pdf', path: resolve(dist, 'examples/atlas-manual-v1.pdf'),
    }));
    await replay.getByRole('button', { name: 'Verify the PDF example' }).click();
    await sourceMismatch.waitFor();
    assert.equal(await replayStatus.textContent(), 'Decision reproduced · Effective 2026-11-23');
    await page.unroute(pdfAsset);

    const previousRequests = requests.length;
    await page.context().setOffline(true);
    const changedDecision = structuredClone(pdfDecision);
    changedDecision.report.context[0].citation = publishedPdf.replace('#page=2', '#page=1');
    await replayInput.setInputFiles(file('changed-citation.json', changedDecision));
    await replayButton.click();
    await replay.getByText('Decision record does not match the replayed audit.', { exact: true }).waitFor();
    assert.equal(await replayReport.isVisible(), false);
    assert.equal(await replayStatus.evaluate(status => status.classList.contains('error')), true);

    await replayInput.setInputFiles(file('downloaded-decision.json', pdfDecision));
    await replayButton.click();
    await replay.getByText('Decision reproduced · Effective 2026-11-23', { exact: true }).waitFor();
    assert.equal(await replayReport.getByRole('link', { name: 'Open source PDF at page 2' }).getAttribute('href'), publishedPdf);
    assert.equal(await sourceCheck.getByLabel('Source document').inputValue(), 'atlas-manual');
    await sourceCheck.getByLabel('Source file').setInputFiles(resolve(dist, 'examples/atlas-manual-v1.pdf'));
    await sourceCheck.getByRole('button', { name: 'Check file against decision' }).click();
    await sourceMismatch.waitFor();
    await sourceCheck.getByLabel('Source file').setInputFiles(resolve(dist, 'examples/atlas-manual.pdf'));
    await sourceCheck.getByRole('button', { name: 'Check file against decision' }).click();
    await sourceMatch.waitFor();

    const pageDecision = structuredClone(pdfDecision);
    pageDecision.format = 'memory-policy-audit/v3';
    for (const revision of pageDecision.catalog.revisions) delete revision.source_sha256;
    await replayInput.setInputFiles(file('page-decision-without-digests.json', pageDecision));
    await replayButton.click();
    await replay.getByText('No source digests for the reproduced context.', { exact: true }).waitFor();
    assert.equal(await sourceCheck.isVisible(), false);
    assert.deepEqual(requests.slice(previousRequests), []);
    console.log('Chrome detects a replaced PDF at the same URL, rejects a changed citation, and checks both files offline.');

    await page.context().setOffline(false);
    await page.goto(policy.origin + '/memory-policy-audit/?compare=publications#compare-decisions');
    const savedComparison = page.locator('#compare-decisions');
    const savedResults = savedComparison.locator('#saved-comparison-results');
    const beforeInput = savedComparison.getByLabel('Before JSON');
    const afterInput = savedComparison.getByLabel('After JSON');
    const compareButton = savedComparison.getByRole('button', { name: 'Compare decisions', exact: true });
    await savedComparison.getByText('Both decisions reproduced.', { exact: true }).waitFor();
    assert.match(await savedResults.innerText(), /Published by 2026-11-05[\s\S]*Published by 2026-11-10/);
    assert.match(await savedResults.innerText(), /Newly visible.*annual-refunds-v3/);
    assert.match(await savedResults.innerText(), /21-day refund window[\s\S]*14-day refund window/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);

    const comparisonRequests = requests.length;
    await page.context().setOffline(true);
    await beforeInput.setInputFiles(file('before.json', publicationRecords.get('2026-11-10')));
    const editedBefore = structuredClone(publicationRecords.get('2026-11-05'));
    editedBefore.report.context[0].text = 'Unapproved refund window.';
    await afterInput.setInputFiles(file('edited-after.json', editedBefore));
    await compareButton.click();
    await savedComparison.getByText(/^Could not verify the after record/).waitFor();
    assert.equal(await savedResults.isVisible(), false);

    await afterInput.setInputFiles(file('after.json', publicationRecords.get('2026-11-05')));
    await compareButton.click();
    await savedComparison.getByText('Both decisions reproduced.', { exact: true }).waitFor();
    assert.match(await savedResults.innerText(), /No longer visible.*annual-refunds-v3/);
    assert.match(await savedResults.innerText(), /14-day refund window[\s\S]*21-day refund window/);
    assert.equal(await savedResults.getByRole('link', { name: 'https://policies.example/refunds/annual/v2' }).getAttribute('href'), 'https://policies.example/refunds/annual/v2');

    await beforeInput.setInputFiles([]);
    await afterInput.setInputFiles([]);
    await savedComparison.getByRole('button', { name: 'Compare publication dates' }).click();
    await savedComparison.getByText('Both decisions reproduced.', { exact: true }).waitFor();
    assert.match(await savedResults.innerText(), /21-day refund window[\s\S]*14-day refund window/);
    assert.deepEqual(requests.slice(comparisonRequests), []);
    console.log('Chrome compares exported decisions offline in either direction and rejects a changed report.');

    await page.context().setOffline(false);
    await page.goto(policy.origin + '/memory-policy-audit/?compare=pdf-reprint#compare-decisions');
    await savedComparison.getByText('Both decisions reproduced.', { exact: true }).waitFor();
    const digests = savedComparison.locator('#saved-comparison-sources');
    await digests.waitFor();
    const originalDigest = createHash('sha256').update(await readFile(resolve(dist, 'examples/atlas-manual.pdf'))).digest('hex');
    const reprintDigest = createHash('sha256').update(await readFile(resolve(dist, 'examples/atlas-manual-reprint.pdf'))).digest('hex');
    assert.notEqual(originalDigest, reprintDigest);
    assert.match(await digests.innerText(), /atlas-manual/);
    assert.deepEqual(await digests.locator('code').allTextContents(), [originalDigest, reprintDigest]);
    assert.equal(await savedComparison.getByText('Agent context matches.', { exact: true }).isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.setViewportSize({ width: 960, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 960);

    const beforePdf = structuredClone(pdfDecision);
    const afterPdf = structuredClone(pdfDecision);
    afterPdf.catalog.revisions.find(({ id }) => id === 'atlas-manual').source_sha256 = reprintDigest;
    const reprintRequests = requests.length;
    await page.context().setOffline(true);
    await beforeInput.setInputFiles(file('before-reprint.json', beforePdf));
    await afterInput.setInputFiles(file('after-reprint.json', afterPdf));
    await compareButton.click();
    await savedComparison.getByText('Both decisions reproduced.', { exact: true }).waitFor();
    assert.deepEqual(await digests.locator('code').allTextContents(), [originalDigest, reprintDigest]);
    assert.deepEqual(requests.slice(reprintRequests), []);
    await savedComparison.getByRole('button', { name: 'Compare publication dates' }).click();
    await savedComparison.getByText('Both decisions reproduced.', { exact: true }).waitFor();
    assert.equal(await digests.isVisible(), false);
    console.log('Chrome compares source digests for two PDFs with the same citation and replays the comparison offline.');
} finally {
    await browser?.close();
    for (const instance of [policy, caller]) instance?.server.close();
}
