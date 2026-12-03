import init, { RelateDb } from './relate/relate.js';
import { audit, captureDecision, compareDecisions, decisionSources, replayDecision, seed } from './audit.js';
import { evaluateDataset } from './evaluation.js';
import { isDate, normalizeAuditInputs, readDecisionFile, readLocalInputs } from './inputs.js';

async function read(file) {
    const response = await fetch(new URL(file, import.meta.url));
    if (!response.ok) throw new Error('Could not load ' + file);
    return file.endsWith('.json') ? response.json() : response.text();
}

const ready = (async () => {
    const files = [
        'examples/policies.json', 'examples/recall.json', 'examples/stale-recall.json',
        'queries/create-revisions.cypher', 'queries/create-edges.cypher', 'queries/successors.cypher',
    ];
    const [catalog, fullRecall, staleRecall, nodes, edges, successors] = await Promise.all(files.map(read));
    await init();
    return { catalog, fullRecall, staleRecall, queries: { nodes, edges, successors } };
})();

async function readPdfExample(catalogPath = 'examples/pdf-policies.json') {
    const [catalog, search] = await Promise.all([
        read(catalogPath),
        read('examples/knowledge-search-pdf.json'),
    ]);
    for (const revision of catalog.revisions) {
        const filename = new URL(revision.citation).pathname.split('/').at(-1);
        revision.citation = new URL('examples/' + filename, import.meta.url).href;
    }
    return normalizeAuditInputs(catalog, search, 'knowledge');
}

function runAudit(queries, catalog, recall, date, knownOn) {
    const db = new RelateDb();
    try {
        seed(db, queries, catalog.revisions, knownOn);
        return audit(db, queries.successors, catalog.revisions, recall, date, knownOn);
    } finally {
        db.free();
    }
}

self.addEventListener('message', async ({ data }) => {
    const { date, knownOn = null, staleOnly, catalogFile, recallFile, decisionFile, source, example, request } = data;
    try {
        const { catalog, fullRecall, staleRecall, queries } = await ready;
        const run = (input, recall, asOf, cutoff) => runAudit(queries, input, recall, asOf, cutoff);
        if (request.side === 'evaluation') {
            const dataset = await read('examples/evaluation.json');
            const evaluation = await evaluateDataset(
                dataset,
                file => read('examples/' + file),
                run,
            );
            self.postMessage({ request, evaluation });
            return;
        }
        if (request.side === 'replay') {
            let record;
            if (example === 'pdf') {
                const inputs = await readPdfExample();
                const report = run(inputs.catalog, inputs.recall, date, knownOn);
                record = captureDecision(inputs.catalog.revisions, inputs.recall, report);
            } else {
                record = await readDecisionFile(decisionFile);
            }
            const report = replayDecision(record, run);
            self.postMessage({ request, report, sources: decisionSources(record, report), example });
            return;
        }
        if (request.side === 'saved-comparison') {
            let records;
            if (example === 'publications') {
                records = ['2026-11-05', '2026-11-10'].map(cutoff => captureDecision(
                    catalog.revisions, staleRecall, run(catalog, staleRecall, '2026-11-05', cutoff),
                ));
            } else if (example === 'pdf-reprint') {
                const inputs = await Promise.all([readPdfExample(), readPdfExample('examples/pdf-policies-reprint.json')]);
                records = inputs.map(({ catalog, recall }) => captureDecision(
                    catalog.revisions, recall, run(catalog, recall, '2026-11-23', null),
                ));
            } else {
                records = await Promise.all([
                    readDecisionFile(data.beforeFile, 'Before record'),
                    readDecisionFile(data.afterFile, 'After record'),
                ]);
            }
            const [before, after] = records;
            self.postMessage({ request, difference: compareDecisions(before, after, run) });
            return;
        }
        if (!isDate(date) || (knownOn !== null && !isDate(knownOn))) {
            throw new Error('Use a valid date in YYYY-MM-DD format.');
        }
        if (request.side === 'local') {
            const inputs = example === 'pdf'
                ? await readPdfExample()
                : await readLocalInputs(catalogFile, recallFile, source);
            const report = run(inputs.catalog, inputs.recall, date, knownOn);
            const record = captureDecision(inputs.catalog.revisions, inputs.recall, report);
            self.postMessage({ request, record, recall: inputs.recall, source, example });
            return;
        }
        const recall = staleOnly ? staleRecall : fullRecall;
        const report = run(catalog, recall, date, knownOn);
        self.postMessage({ request, report, catalog, recall, query: queries.nodes.trim() + '\n\n' + queries.successors });
    } catch (error) {
        self.postMessage({ request, error: error.message });
    }
});
