import { captureDecision } from './audit.js';

const status = document.querySelector('#status');
const report = document.querySelector('#report');
const dates = document.querySelectorAll('input[name="as-of"]');
const knownOn = document.querySelector('#known-on');
const compareKnownOn = document.querySelector('#compare-known-on');
const comparison = document.querySelector('#comparison');
const staleOnly = document.querySelector('#stale-only');
const downloadButton = document.querySelector('#download-decision');
const evalButton = document.querySelector('#run-evaluation');
const evalStatus = document.querySelector('#evaluation-status');
const evalResults = document.querySelector('#evaluation-results');
const localForm = document.querySelector('#local-audit-form');
const localSubmit = localForm.querySelector('button[type="submit"]');
const pdfExampleButton = document.querySelector('#run-pdf-example');
const localStatus = document.querySelector('#local-audit-status');
const localReport = document.querySelector('#local-audit-report');
const localPdfSource = document.querySelector('#local-pdf-source');
const replayForm = document.querySelector('#verify-decision-form');
const replaySubmit = replayForm.querySelector('button[type="submit"]');
const replayExample = document.querySelector('#verify-pdf-example');
const replayStatus = document.querySelector('#verify-decision-status');
const replayReport = document.querySelector('#verified-decision-report');
const sourceForm = document.querySelector('#verify-source-form');
const sourceSubmit = sourceForm.querySelector('button');
const sourceStatus = document.querySelector('#verify-source-status');
const savedComparisonForm = document.querySelector('#saved-comparison-form');
const savedComparisonSubmit = savedComparisonForm.querySelector('button[type="submit"]');
const savedComparisonExamples = document.querySelectorAll('[data-comparison-example]');
const savedComparisonStatus = document.querySelector('#saved-comparison-status');
const savedComparisonResults = document.querySelector('#saved-comparison-results');
const pdfExampleDate = '2026-11-23';
const pdfExampleFile = new URL('examples/atlas-manual.pdf', import.meta.url);
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let request = 0;
let localRequest = 0;
let replayRequest = 0;
let sourceRequest = 0;
let replayedSources = [];
let savedComparisonRequest = 0;
let decisionRecord;
let comparisonRecord;
let comparisonError;
let localRecord;

const labels = {
    current: 'Current',
    superseded: 'Superseded',
    unverified: 'Unverified',
    not_yet_effective: 'Future policy',
    not_yet_published: 'Published later',
    conflicting: 'Conflicting',
};

const formatDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function show() {
    const date = document.querySelector('input[name="as-of"]:checked').value;
    status.classList.remove('error');
    status.textContent = 'Checking the version graph…';
    report.setAttribute('aria-busy', 'true');
    downloadButton.disabled = true;
    comparison.hidden = true;
    decisionRecord = comparisonRecord = comparisonError = undefined;
    const params = { date, staleOnly: staleOnly.checked };
    worker.postMessage({ ...params, knownOn: knownOn.value || null, request: { id: ++request, side: 'selected' } });
    if (compareKnownOn.value) {
        worker.postMessage({ ...params, knownOn: compareKnownOn.value, request: { id: request, side: 'comparison' } });
    }
}

function element(tag, text, className = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
}

function reason(decision) {
    switch (decision.status) {
        case 'current':
            if (decision.source_page !== undefined) return 'The approved wording appears on page ' + decision.source_page + '.';
            return 'This is the current source on the selected date.';
        case 'superseded':
            if (decision.resolved_to) {
                return 'Relate followed the version graph to ' + decision.resolved_to + '.';
            }
            return 'Replaced by ' + decision.superseded_by.join(', ') + '.';
        case 'not_yet_effective':
            return 'Takes effect ' + decision.effective_on + '.';
        case 'not_yet_published':
            return 'Published ' + decision.published_on + ', after the selected cutoff.';
        case 'conflicting':
            return 'Current sources disagree: ' + decision.current_revisions.join(', ') + '.';
        default:
            return 'The source document is missing from the policy catalog.';
    }
}

function display(data, catalog, recall, query) {
    const active = data.context[0];
    document.querySelector('#accepted-text').textContent = active?.text ?? 'No current sources.';
    document.querySelector('#citation').textContent = active?.citation ?? '';
    const recovery = document.querySelector('#recovery');
    recovery.hidden = !active?.recovered_from;
    recovery.textContent = active?.recovered_from
        ? 'Recovered the approved excerpt from the version graph starting at ' + active.recovered_from + '.'
        : '';
    document.querySelector('#timeline').replaceChildren(...catalog.revisions.map(revision => {
        const item = element('li', revision.id.split('-').at(-1), active?.document_id === revision.id ? 'selected' : '');
        if (active?.document_id === revision.id) item.setAttribute('aria-current', 'true');
        const date = element('time', formatDate.format(new Date(revision.effective_on)));
        date.dateTime = revision.effective_on;
        item.append(date);
        if (revision.published_on && revision.published_on !== revision.effective_on) {
            item.append(element('small', 'Published ' + formatDate.format(new Date(revision.published_on)), 'publication-date'));
        }
        return item;
    }));

    displayDecisions(document.querySelector('#decisions'), data.decisions, recall.results);
    document.querySelector('#cypher').textContent = query.trim();
    document.querySelector('#query-panel').hidden = false;
    report.hidden = false;
    report.setAttribute('aria-busy', 'false');
    status.textContent = auditStatus(data.decisions.length);
}

function auditStatus(count) {
    return 'Relate checked ' + count + (count === 1 ? ' recalled fact.' : ' recalled facts.');
}

function displayDecisions(list, decisions, facts, knowledge = false) {
    list.replaceChildren();
    for (const [index, decision] of decisions.entries()) {
        const item = element('li', '', 'decision');
        const heading = document.createElement('header');
        const source = knowledge ? decision.memory_id : (decision.document_id ?? decision.memory_id);
        heading.append(
            element('span', labels[decision.status], 'label ' + decision.status),
            element('span', source, 'document'),
        );
        item.append(heading, element('p', facts[index].text, 'fact'), element('p', reason(decision), 'reason'));
        list.append(item);
    }
    if (decisions.length === 0) {
        const message = knowledge ? 'The search response contains no text passages.' : 'The recall response is empty.';
        list.append(element('li', message, 'fact'));
    }
}

function conflictDetails(conflict) {
    const panel = element('div', '', 'policy-conflict');
    const list = document.createElement('ul');
    for (const revision of conflict.revisions) {
        const source = element('a', revision.document_id, 'citation');
        source.href = revision.citation;
        const date = element('time', formatDate.format(new Date(revision.effective_on)));
        date.dateTime = revision.effective_on;
        const item = document.createElement('li');
        item.append(source, ' · Effective ', date);
        list.append(item);
    }
    panel.append(element('p', 'Conflicting revisions for ' + conflict.policy, 'fact'), list);
    return panel;
}

function sourceCitation(entry) {
    if (entry.source_page === undefined) return element('p', entry.citation, 'citation');

    const citation = element('a', 'Open source PDF at page ' + entry.source_page, 'citation');
    citation.href = entry.citation;
    citation.target = '_blank';
    citation.rel = 'noopener';
    return citation;
}

function displayContext(list, context) {
    list.replaceChildren();
    for (const entry of context) {
        const item = element('li', '', 'decision');
        item.append(element('p', entry.text, 'fact'), sourceCitation(entry));
        if (entry.recovered_from) {
            item.append(element('p', 'Recovered from ' + entry.recovered_from + '.', 'reason'));
        }
        list.append(item);
    }
    if (context.length === 0) list.append(element('li', 'No policy sent to the agent.', 'fact'));
}

function displayLocalAudit({ record, recall, source, example, error }) {
    localSubmit.disabled = false;
    pdfExampleButton.disabled = false;
    localRecord = record;
    localReport.hidden = Boolean(error);
    localStatus.classList.toggle('error', Boolean(error));
    if (error) {
        localStatus.textContent = error;
        return;
    }

    const { context, decisions, conflicts = [] } = record.report;
    document.querySelector('#local-audit-conflicts').replaceChildren(...conflicts.map(conflictDetails));
    displayContext(document.querySelector('#local-audit-context'), context);
    const previewCitation = pdfExampleFile.href + '#page=2';
    localPdfSource.hidden = example !== 'pdf' || !context.some(entry => entry.citation === previewCitation);
    const knowledge = source === 'knowledge';
    displayDecisions(document.querySelector('#local-audit-decisions'), decisions, recall.results, knowledge);
    const resultStatus = knowledge
        ? 'Relate checked ' + decisions.length + (decisions.length === 1 ? ' knowledge passage.' : ' knowledge passages.')
        : auditStatus(decisions.length);
    localStatus.textContent = example === 'pdf'
        ? 'PDF example · Effective ' + record.report.as_of + ' · ' + resultStatus
        : resultStatus;
}

function displayReplay({ report, sources, example, error }) {
    replaySubmit.disabled = false;
    replayExample.disabled = false;
    replayReport.hidden = Boolean(error);
    replayStatus.classList.toggle('error', Boolean(error));
    if (error) {
        replayStatus.textContent = error;
        return;
    }
    replayStatus.textContent = 'Decision reproduced · Effective ' + report.as_of
        + (report.known_on ? ' · Published by ' + report.known_on : '');
    displayContext(document.querySelector('#verified-decision-context'), report.context);
    document.querySelector('#verified-decision-conflicts').replaceChildren(...(report.conflicts ?? []).map(conflictDetails));
    replayedSources = sources;
    sourceForm.elements.document.replaceChildren(...sources.map(({ id }) => new Option(id, id)));
    sourceForm.hidden = sources.length === 0;
    if (sources.length === 0) sourceStatus.textContent = 'No source digests for the reproduced context.';

    if (example === 'pdf') {
        const original = sources.find(({ id }) => id === 'atlas-manual');
        if (original) {
            verifySource(original, async () => {
                const result = await fetch(pdfExampleFile, { cache: 'no-store' });
                if (!result.ok) throw new Error('Could not load the example PDF.');
                return result.arrayBuffer();
            });
        }
    }
}

async function verifySource(source, readBytes) {
    const id = ++sourceRequest;
    sourceSubmit.disabled = true;
    sourceStatus.classList.remove('error');
    sourceStatus.textContent = 'Checking the source file…';

    let message;
    let failed;
    try {
        if (!globalThis.crypto?.subtle) throw new Error('Use HTTPS or localhost to check source files.');
        const bytes = await crypto.subtle.digest('SHA-256', await readBytes());
        const actual = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
        failed = actual !== source.sha256;
        message = failed ? 'Source file differs from the saved catalog digest.' : 'Source file matches the saved catalog digest.';
    } catch (error) {
        message = error.message;
        failed = true;
    }

    if (id === sourceRequest) {
        sourceStatus.textContent = message;
        sourceStatus.classList.toggle('error', failed);
        sourceSubmit.disabled = false;
    }
}

function resetSourceCheck() {
    sourceRequest++;
    sourceStatus.classList.remove('error');
    sourceStatus.textContent = '';
    sourceSubmit.disabled = false;
}

function fail(message) {
    report.setAttribute('aria-busy', 'false');
    report.hidden = true;
    decisionRecord = undefined;
    comparison.hidden = true;
    document.querySelector('#query-panel').hidden = true;
    downloadButton.disabled = true;
    status.classList.add('error');
    status.textContent = 'Could not run the audit. ' + message;
}

function displayComparison() {
    if (!decisionRecord || (!comparisonRecord && !comparisonError)) return;

    comparison.hidden = false;
    const error = document.querySelector('#comparison-error');
    error.hidden = !comparisonError;
    error.textContent = comparisonError ?? '';
    document.querySelector('#comparison-results').hidden = Boolean(comparisonError);
    if (comparisonError) return;

    const snapshots = [comparisonRecord.report, decisionRecord.report];
    document.querySelector('#comparison-sides').replaceChildren(...snapshots.map(({ known_on, context }, index) => {
        const side = element('section', '', 'comparison-side');
        const label = index === 0 ? 'Comparison cutoff' : 'Selected cutoff';
        const cutoff = known_on ? formatDate.format(new Date(known_on)) : 'all publications';
        side.append(element('h3', label + ' · ' + cutoff));
        if (context.length === 0) side.append(element('p', 'No current sources.', 'fact'));
        for (const entry of context) {
            side.append(element('p', entry.text, 'fact'), element('p', entry.citation, 'citation'));
        }
        return side;
    }));

    const changes = [];
    for (const revision of decisionRecord.catalog.revisions) {
        const published = revision.published_on;
        const [previouslyVisible, nowVisible] = snapshots.map(snapshot => !snapshot.known_on || published <= snapshot.known_on);
        if (previouslyVisible === nowVisible) continue;
        changes.push(element('li', (nowVisible ? 'Newly visible: ' : 'No longer visible: ')
            + revision.id + ', published ' + formatDate.format(new Date(published))
            + ', effective ' + formatDate.format(new Date(revision.effective_on)) + '.'));
    }
    document.querySelector('#publication-changes').replaceChildren(...changes);
}

function comparisonSource(text, citation) {
    const link = element('a', text, 'citation');
    link.href = citation;
    return link;
}

function displaySavedComparison({ difference, error }) {
    savedComparisonSubmit.disabled = false;
    for (const button of savedComparisonExamples) button.disabled = false;
    savedComparisonStatus.classList.toggle('error', Boolean(error));
    savedComparisonResults.hidden = Boolean(error);
    if (error) {
        savedComparisonStatus.textContent = error;
        return;
    }
    savedComparisonStatus.textContent = 'Both decisions reproduced.';
    document.querySelector('#saved-comparison-dates').replaceChildren(...['before', 'after'].map(side => {
        const { as_of, known_on } = difference[side];
        const label = side === 'before' ? 'Before' : 'After';
        const dates = element('p', label + ' · Effective ', 'reason');
        dates.append(element('time', as_of));
        if (known_on === null) {
            dates.append(' · All publications');
        } else {
            dates.append(' · Published by ', element('time', known_on));
        }
        return dates;
    }));

    const inputs = document.querySelector('#saved-comparison-inputs');
    const inputChanges = [];
    if (difference.catalog_changed) inputChanges.push('Policy catalog changed.');
    if (difference.recall_sources_changed) inputChanges.push('Recall sources or their order changed.');
    inputs.textContent = inputChanges.join(' ');
    inputs.hidden = inputChanges.length === 0;

    const revisions = document.querySelector('#saved-comparison-revisions');
    revisions.replaceChildren();
    for (const [entries, label] of [
        [difference.newly_visible, 'Newly visible'], [difference.no_longer_visible, 'No longer visible'],
    ]) {
        for (const revision of entries) {
            const item = document.createElement('li');
            item.append(label + ' · ', comparisonSource(revision.id, revision.citation),
                ' · Published ' + revision.published_on + ' · Effective ' + revision.effective_on);
            revisions.append(item);
        }
    }

    const context = document.querySelector('#saved-comparison-context');
    context.replaceChildren();
    for (const change of difference.context_changes) {
        const item = element('li', '', 'decision');
        const sides = element('div', '', 'comparison-sides');
        for (const [label, entries] of [['Before', change.before], ['After', change.after]]) {
            const panel = element('div', '', 'comparison-side');
            panel.append(element('p', label, 'reason'));
            if (entries.length === 0) panel.append(element('p', 'No policy sent to the agent.', 'fact'));
            for (const entry of entries) {
                panel.append(element('p', entry.text, 'fact'), comparisonSource(entry.citation, entry.citation));
            }
            sides.append(panel);
        }
        item.append(element('h3', change.policy), sides);
        context.append(item);
    }
    if (difference.context_changes.length === 0) context.append(element('li', 'Agent context matches.', 'fact'));

    const sourceSection = document.querySelector('#saved-comparison-sources');
    sourceSection.hidden = difference.source_sha256_changes.length === 0;
    document.querySelector('#saved-comparison-source-changes').replaceChildren(...difference.source_sha256_changes.map(change => {
        const item = element('li', '', 'decision');
        const sides = element('div', '', 'comparison-sides');
        for (const [label, digest] of [['Before', change.before_sha256], ['After', change.after_sha256]]) {
            const panel = element('div', '', 'comparison-side');
            panel.append(element('p', label, 'reason'), element('code', digest ?? 'No digest saved', 'citation'));
            sides.append(panel);
        }
        item.append(element('p', change.document_id, 'document'), sides);
        return item;
    }));
}

function displayEvaluation(evaluation, error) {
    evalButton.disabled = false;
    evalStatus.classList.toggle('error', Boolean(error || evaluation?.failed));
    if (error) {
        evalStatus.textContent = 'Could not run the evaluation. ' + error;
        return;
    }
    evalStatus.textContent = evaluation.passed + ' passed, ' + evaluation.failed + ' failed.';
    evalResults.replaceChildren(...evaluation.cases.map(({ id, passed, differences, report }) => {
        const item = element('li', '', 'decision');
        const header = document.createElement('header');
        const title = id[0].toUpperCase() + id.slice(1).replaceAll('-', ' ');
        header.append(element('span', passed ? 'Pass' : 'Fail', 'label ' + (passed ? 'current' : 'conflicting')),
            element('h3', title));
        const dates = element('p', 'Effective ', 'reason');
        const effective = element('time', report.as_of);
        effective.dateTime = report.as_of;
        dates.append(effective);
        if (report.known_on) {
            const published = element('time', report.known_on);
            published.dateTime = report.known_on;
            dates.append(' · Published by ', published);
        }
        item.append(header, dates);
        if (report.context.length === 0) item.append(element('p', 'No policy sent to the agent.', 'fact'));
        for (const entry of report.context) {
            item.append(element('p', entry.text, 'fact'), sourceCitation(entry));
        }
        item.append(...(report.conflicts ?? []).map(conflictDetails));
        for (const { field, expected, actual } of differences) {
            const detail = document.createElement('details');
            detail.append(element('summary', 'Mismatch in ' + field),
                element('pre', 'Expected ' + JSON.stringify(expected, null, 2) + '\nActual ' + JSON.stringify(actual, null, 2)));
            item.append(detail);
        }
        return item;
    }));
}

worker.addEventListener('message', ({ data }) => {
    if (data.request.side === 'evaluation') {
        displayEvaluation(data.evaluation, data.error);
        return;
    }
    if (data.request.side === 'local') {
        if (data.request.id === localRequest) displayLocalAudit(data);
        return;
    }
    if (data.request.side === 'replay') {
        if (data.request.id === replayRequest) displayReplay(data);
        return;
    }
    if (data.request.side === 'saved-comparison') {
        if (data.request.id === savedComparisonRequest) displaySavedComparison(data);
        return;
    }
    if (data.request.id !== request) return;
    if (data.request.side === 'comparison') {
        comparisonError = data.error;
        if (!data.error) comparisonRecord = captureDecision(data.catalog.revisions, data.recall, data.report);
        displayComparison();
        return;
    }
    if (data.error) {
        fail(data.error);
        return;
    }
    display(data.report, data.catalog, data.recall, data.query);
    decisionRecord = captureDecision(data.catalog.revisions, data.recall, data.report);
    downloadButton.disabled = false;
    displayComparison();
});

function downloadRecord(record) {
    const { as_of, known_on } = record.report;
    const blob = new Blob([JSON.stringify(record, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'memory-policy-' + as_of + (known_on ? '-published-' + known_on : '') + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

downloadButton.addEventListener('click', () => downloadRecord(decisionRecord));
document.querySelector('#download-comparison').addEventListener('click', () => downloadRecord(comparisonRecord));
document.querySelector('#download-selected').addEventListener('click', () => downloadRecord(decisionRecord));

function resetLocalAudit() {
    localRecord = undefined;
    localReport.hidden = true;
    localStatus.classList.remove('error');
    localStatus.textContent = '';
    localSubmit.disabled = false;
    pdfExampleButton.disabled = false;
}

function runLocalAudit(inputs) {
    resetLocalAudit();
    localSubmit.disabled = true;
    pdfExampleButton.disabled = true;
    localStatus.textContent = 'Checking the version graph…';
    worker.postMessage({ ...inputs, request: { id: ++localRequest, side: 'local' } });
}

function runPdfExample() {
    runLocalAudit({ example: 'pdf', source: 'knowledge', date: pdfExampleDate });
}

localForm.elements.effective.value = new Date().toISOString().slice(0, 10);
localForm.addEventListener('change', () => {
    localRequest++;
    resetLocalAudit();
});
localForm.addEventListener('submit', event => {
    event.preventDefault();
    const inputs = new FormData(localForm);
    runLocalAudit({
        date: inputs.get('effective'),
        knownOn: inputs.get('published') || null,
        catalogFile: inputs.get('catalog'),
        recallFile: inputs.get('recall'),
        source: inputs.get('source'),
    });
});
pdfExampleButton.addEventListener('click', runPdfExample);
document.querySelector('#local-audit-download').addEventListener('click', () => downloadRecord(localRecord));

function resetReplay() {
    resetSourceCheck();
    sourceForm.reset();
    sourceForm.hidden = true;
    replayedSources = [];
    replayReport.hidden = true;
    replayStatus.classList.remove('error');
    replayStatus.textContent = '';
    replaySubmit.disabled = false;
    replayExample.disabled = false;
}

function runReplay(inputs) {
    resetReplay();
    replaySubmit.disabled = true;
    replayExample.disabled = true;
    replayStatus.textContent = 'Replaying the decision…';
    worker.postMessage({ ...inputs, request: { id: ++replayRequest, side: 'replay' } });
}

function runPdfReplay() {
    runReplay({ example: 'pdf', date: pdfExampleDate });
}

replayForm.addEventListener('change', () => {
    replayRequest++;
    resetReplay();
});
replayForm.addEventListener('submit', event => {
    event.preventDefault();
    runReplay({ decisionFile: new FormData(replayForm).get('decision') });
});
replayExample.addEventListener('click', runPdfReplay);
sourceForm.addEventListener('change', resetSourceCheck);
sourceForm.addEventListener('submit', event => {
    event.preventDefault();
    const files = new FormData(sourceForm);
    const source = replayedSources.find(({ id }) => id === files.get('document'));
    if (source) verifySource(source, () => files.get('source').arrayBuffer());
});

function runSavedComparison(inputs) {
    savedComparisonSubmit.disabled = true;
    for (const button of savedComparisonExamples) button.disabled = true;
    savedComparisonResults.hidden = true;
    savedComparisonStatus.classList.remove('error');
    savedComparisonStatus.textContent = 'Replaying both decisions…';
    worker.postMessage({ ...inputs, request: { id: ++savedComparisonRequest, side: 'saved-comparison' } });
}

savedComparisonForm.addEventListener('change', () => {
    savedComparisonRequest++;
    savedComparisonSubmit.disabled = false;
    for (const button of savedComparisonExamples) button.disabled = false;
    savedComparisonResults.hidden = true;
    savedComparisonStatus.classList.remove('error');
    savedComparisonStatus.textContent = '';
});
savedComparisonForm.addEventListener('submit', event => {
    event.preventDefault();
    const files = new FormData(savedComparisonForm);
    runSavedComparison({ beforeFile: files.get('before'), afterFile: files.get('after') });
});
for (const button of savedComparisonExamples) {
    button.addEventListener('click', () => runSavedComparison({ example: button.dataset.comparisonExample }));
}

evalButton.addEventListener('click', () => {
    evalButton.disabled = true;
    evalStatus.classList.remove('error');
    evalStatus.textContent = 'Checking the dataset…';
    evalResults.replaceChildren();
    worker.postMessage({ request: { side: 'evaluation' } });
});

worker.addEventListener('error', () => {
    const error = 'The Relate worker could not load.';
    fail(error);
    displayEvaluation(null, error);
    displayLocalAudit({ error });
    displayReplay({ error });
    displaySavedComparison({ error });
    evalButton.disabled = true;
    pdfExampleButton.disabled = true;
    for (const field of localForm.elements) field.disabled = true;
    replayExample.disabled = true;
    for (const field of replayForm.elements) field.disabled = true;
    for (const field of savedComparisonForm.elements) field.disabled = true;
});
for (const date of dates) date.addEventListener('change', show);
knownOn.addEventListener('change', show);
compareKnownOn.addEventListener('change', show);
staleOnly.addEventListener('change', show);
const options = new URLSearchParams(window.location.search);
for (const date of dates) {
    if (date.value === options.get('as-of')) date.checked = true;
}
knownOn.value = options.get('known-on') ?? '';
compareKnownOn.value = options.get('compare-known-on') ?? '';
document.querySelector('#comparison-options').open = Boolean(compareKnownOn.value);
staleOnly.checked = options.get('recall') === 'stale';
show();
if (options.get('example') === 'pdf') runPdfExample();
if (options.get('verify') === 'pdf') runPdfReplay();
const comparisonExample = options.get('compare');
if (['publications', 'pdf-reprint'].includes(comparisonExample)) runSavedComparison({ example: comparisonExample });
