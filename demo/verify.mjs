import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import init, { RelateDb } from '@relate/relate-wasm';
import { audit, captureDecision, compareDecisions, decisionSources, replayDecision, seed } from './audit.js';
import { evaluateDataset } from './evaluation.js';
import { readLocalInputs } from './inputs.js';

const root = new URL('../', import.meta.url);
const read = file => readFile(new URL(file, root), 'utf8');
const { revisions } = JSON.parse(await read('examples/policies.json'));
const [nodes, edges, successors] = await Promise.all(
    ['create-revisions', 'create-edges', 'successors'].map(file => read('queries/' + file + '.cypher')),
);

const binary = process.argv[2] ?? 'relate';
const cli = (...args) => JSON.parse(execFileSync('php', ['bin/memory-audit', ...args, '--relate=' + binary], {
    cwd: fileURLToPath(root),
    encoding: 'utf8',
}));
const module = new URL('./node_modules/@relate/relate-wasm/relate_bg.wasm', import.meta.url);
await init({ module_or_path: await readFile(module) });

function runAudit({ revisions }, recall, date, knownOn) {
    const db = new RelateDb();
    try {
        seed(db, { nodes, edges }, revisions, knownOn);
        return audit(db, successors, revisions, recall, date, knownOn);
    } finally {
        db.free();
    }
}

let checked = 0;
const exported = new Map();
for (const [knownOn, dates] of [
    [null, ['2026-09-30', '2026-11-05', '2026-11-23', '2026-12-01']],
    ['2026-11-05', ['2026-11-05']],
    ['2026-11-10', ['2026-11-05']],
    ['2026-11-23', ['2026-12-01']],
    ['2026-08-01', ['2026-11-05']],
]) {
    const db = new RelateDb();
    try {
        seed(db, { nodes, edges }, revisions, knownOn);
        for (const fixture of ['examples/recall.json', 'examples/stale-recall.json']) {
            const recall = JSON.parse(await read(fixture));
            for (const date of dates) {
                const params = [
                    'audit', '--catalog=examples/policies.json', '--recall=' + fixture, '--as-of=' + date,
                    ...(knownOn === null ? [] : ['--known-on=' + knownOn]),
                ];
                const report = audit(db, successors, revisions, recall, date, knownOn);
                assert.deepEqual(report, cli(...params, '--json'));
                if (['2026-11-05', '2026-11-10'].includes(knownOn) && fixture === 'examples/stale-recall.json') {
                    const record = captureDecision(revisions, recall, report);
                    assert.deepEqual(record, cli(...params, '--record'));
                    exported.set(knownOn, record);
                }
                checked++;
            }
        }
    } finally {
        db.free();
    }
}

assert.equal(exported.size, 2);
const replayDirectory = await mkdtemp(join(tmpdir(), 'memory-policy-replay-'));
try {
    for (const [knownOn, record] of exported) {
        const file = join(replayDirectory, knownOn + '.json');
        await writeFile(file, JSON.stringify(record));
        assert.deepEqual(cli('replay', '--record=' + file, '--json'), record.report);
        const { format, ...fields } = record;
        assert.deepEqual(replayDecision({ ...fields, format }, runAudit), record.report);
    }
    const difference = cli('compare', '--before=' + join(replayDirectory, '2026-11-05.json'), '--after=' + join(replayDirectory, '2026-11-10.json'), '--json');
    assert.deepEqual(difference.newly_visible.map(revision => revision.id), ['annual-refunds-v3']);
    assert.equal(difference.context_changes[0].before[0].citation, 'https://policies.example/refunds/annual/v2');
    assert.equal(difference.context_changes[0].after[0].citation, 'https://policies.example/refunds/annual/v3');
    const before = exported.get('2026-11-05');
    const after = exported.get('2026-11-10');
    assert.deepEqual(compareDecisions(before, after, runAudit), difference);

    const changed = structuredClone(after);
    changed.report.context[0].citation = before.report.context[0].citation;
    assert.throws(() => compareDecisions(before, changed, runAudit), /Could not verify the after record/);

    const fullRecall = JSON.parse(await read('examples/recall.json'));
    const changedRecall = captureDecision(revisions, fullRecall, runAudit({ revisions }, fullRecall, '2026-11-05', '2026-11-10'));
    const changedCatalog = structuredClone(after);
    changedCatalog.catalog.revisions.reverse();
    const beforeFile = join(replayDirectory, 'compare-before.json');
    const afterFile = join(replayDirectory, 'compare-after.json');
    for (const [first, second] of [[after, before], [after, after], [after, changedRecall], [after, changedCatalog]]) {
        await writeFile(beforeFile, JSON.stringify(first));
        await writeFile(afterFile, JSON.stringify(second));
        assert.deepEqual(compareDecisions(first, second, runAudit), cli('compare', '--before=' + beforeFile, '--after=' + afterFile, '--json'));
    }

    const older = { id: 'old', policy: 'credits', effective_on: '2026-01-01', citation: 'https://policies.example/old' };
    const revision = { ...older, effective_on: '2026-11-01', supersedes: ['old', 'old'] };
    const custom = await readLocalInputs(new Blob([JSON.stringify({ revisions: [
        older, { ...revision, id: 'credits-𐌀' }, { ...revision, id: 'credits-Ａ' },
    ] })]), new Blob([JSON.stringify({ results: [
        { id: 'memory-1', document_id: 'old', text: 'Original credit policy.' },
        { id: 'memory-2', document_id: 'credits-Ａ', text: 'Updated credit policy.' },
    ] })]));
    const customDb = new RelateDb();
    try {
        seed(customDb, { nodes, edges }, custom.catalog.revisions);
        const report = audit(customDb, successors, custom.catalog.revisions, custom.recall, '2026-11-27');
        const file = join(replayDirectory, 'local-audit.json');
        const record = captureDecision(custom.catalog.revisions, custom.recall, report);
        await writeFile(file, JSON.stringify(record));
        assert.deepEqual(report.decisions[1].current_revisions, ['credits-Ａ', 'credits-𐌀']);
        assert.deepEqual(cli('replay', '--record=' + file, '--json'), report);
        assert.equal(record.format, 'memory-policy-audit/v2');
        assert.deepEqual(replayDecision(record, runAudit), report);

        const legacy = structuredClone(record);
        legacy.format = 'memory-policy-audit/v1';
        delete legacy.report.conflicts;
        await writeFile(file, JSON.stringify(legacy));
        assert.deepEqual(replayDecision(legacy, runAudit), cli('replay', '--record=' + file, '--json'));
    } finally {
        customDb.free();
    }

    const knowledge = await readLocalInputs(
        new Blob([await read('examples/policies.json')]),
        new Blob([await read('examples/knowledge-search.json')]),
        'knowledge',
    );
    const knowledgeDb = new RelateDb();
    try {
        const date = '2026-11-23';
        seed(knowledgeDb, { nodes, edges }, knowledge.catalog.revisions);
        const report = audit(knowledgeDb, successors, knowledge.catalog.revisions, knowledge.recall, date);
        assert.deepEqual(report.decisions.map(({ status }) => status), ['superseded', 'not_yet_effective', 'unverified']);
        assert.deepEqual(report.context.map(({ document_id }) => document_id), ['annual-refunds-v3']);
        assert.deepEqual(
            cli('audit', '--catalog=examples/policies.json', '--knowledge-search=examples/knowledge-search.json', '--as-of=' + date, '--json'),
            report,
        );
        const file = join(replayDirectory, 'knowledge-audit.json');
        await writeFile(file, JSON.stringify(captureDecision(knowledge.catalog.revisions, knowledge.recall, report)));
        assert.deepEqual(cli('replay', '--record=' + file, '--json'), report);
    } finally {
        knowledgeDb.free();
    }

    const pdf = await readLocalInputs(
        new Blob([await read('examples/pdf-policies.json')]),
        new Blob([await read('examples/knowledge-search-pdf.json')]),
        'knowledge',
    );
    const pdfDb = new RelateDb();
    try {
        seed(pdfDb, { nodes, edges }, pdf.catalog.revisions);
        const report = audit(pdfDb, successors, pdf.catalog.revisions, pdf.recall, '2026-11-23');
        const record = captureDecision(pdf.catalog.revisions, pdf.recall, report);
        const file = join(replayDirectory, 'pdf-decision.json');
        await writeFile(file, JSON.stringify(record));
        assert.equal(record.format, 'memory-policy-audit/v4');
        assert.equal(report.context[0].source_page, 2);
        assert.deepEqual(record, cli('audit', '--catalog=examples/pdf-policies.json', '--knowledge-search=examples/knowledge-search-pdf.json', '--as-of=2026-11-23', '--record'));
        assert.deepEqual(cli('replay', '--record=' + file, '--json'), report);
        assert.deepEqual(cli('replay', '--record=' + file, '--source-id=atlas-manual', '--source-file=examples/atlas-manual.pdf', '--json'), report);
        assert.deepEqual(decisionSources(record, report), [{ id: 'atlas-manual', sha256: pdf.catalog.revisions[1].source_sha256 }]);

        for (const [id, path, message] of [
            ['atlas-manual', 'examples/atlas-manual-v1.pdf', 'differs from the saved catalog digest'],
            ['atlas-manual-v1', 'examples/atlas-manual-v1.pdf', 'no source digest for atlas-manual-v1 in agent context'],
            ['atlas-manual', 'examples/missing.pdf', 'Could not read the source file'],
        ]) {
            const verification = spawnSync('php', ['bin/memory-audit', 'replay', '--record=' + file, '--source-id=' + id, '--source-file=' + path, '--relate=' + binary], {
                cwd: fileURLToPath(root), encoding: 'utf8',
            });
            assert.equal(verification.status, 1);
            assert.equal(verification.stdout, '');
            assert.ok(verification.stderr.includes(message), verification.stderr);
        }

        const pageRecord = structuredClone(record);
        pageRecord.format = 'memory-policy-audit/v3';
        for (const revision of pageRecord.catalog.revisions) delete revision.source_sha256;
        assert.deepEqual(replayDecision(pageRecord, runAudit), report);
        assert.deepEqual(decisionSources(pageRecord, report), []);

        const nativeCatalog = structuredClone(pdf.catalog);
        assert.deepEqual(replayDecision(record, runAudit), report);
        await writeFile(beforeFile, JSON.stringify(after));
        await writeFile(afterFile, JSON.stringify(record));
        const differentSources = compareDecisions(after, record, runAudit);
        assert.deepEqual(differentSources, cli('compare', '--before=' + beforeFile, '--after=' + afterFile, '--json'));
        assert.deepEqual(differentSources.source_sha256_changes, []);

        const reprintCatalog = JSON.parse(await read('examples/pdf-policies-reprint.json'));
        const reprintReport = runAudit(reprintCatalog, pdf.recall, '2026-11-23');
        const reprintRecord = captureDecision(reprintCatalog.revisions, pdf.recall, reprintReport);
        assert.deepEqual(reprintReport, report);
        await writeFile(afterFile, JSON.stringify(reprintRecord));
        assert.deepEqual(cli('replay', '--record=' + afterFile, '--source-id=atlas-manual', '--source-file=examples/atlas-manual-reprint.pdf', '--json'), report);
        for (const [first, second] of [[record, reprintRecord], [reprintRecord, record], [record, pageRecord], [pageRecord, record], [record, record]]) {
            await writeFile(beforeFile, JSON.stringify(first));
            await writeFile(afterFile, JSON.stringify(second));
            const difference = compareDecisions(first, second, runAudit);
            assert.deepEqual(difference, cli('compare', '--before=' + beforeFile, '--after=' + afterFile, '--json'));
            assert.deepEqual(difference.context_changes, []);
            const before = first.catalog.revisions[1].source_sha256 ?? null;
            const after = second.catalog.revisions[1].source_sha256 ?? null;
            assert.deepEqual(difference.source_sha256_changes, before === after ? [] : [{
                document_id: 'atlas-manual', before_sha256: before, after_sha256: after,
            }]);
        }

        const changed = structuredClone(record);
        changed.report.context[0].citation = changed.report.context[0].citation.replace('#page=2', '#page=1');
        assert.throws(() => replayDecision(changed, runAudit), /does not match/);
        assert.throws(() => replayDecision({ ...record, format: 'memory-policy-audit/v5' }, runAudit), /Unsupported/);
        const malformed = structuredClone(record);
        malformed.catalog.revisions[1].source_sha256 += '\n';
        assert.throws(() => replayDecision(malformed, runAudit), /needs a lowercase SHA-256 digest/);
        const nativeCitation = 'https://hindsight.example.test/api/v1/default/knowledge-banks/manuals/documents/atlas-%6danual/file';
        const catalogFile = join(replayDirectory, 'native-pdf-catalog.json');
        for (const [citation, page] of [
            [nativeCitation, 2],
            [nativeCitation + '#approved-excerpt', undefined],
            [nativeCitation.replace('atlas-%6danual', 'atlas-manual-v1'), undefined],
            ['https://hindsight.example.test/api/documents/atlas-manual/file', undefined],
        ]) {
            nativeCatalog.revisions[1].citation = citation;
            await writeFile(catalogFile, JSON.stringify(nativeCatalog));
            const nativeReport = audit(pdfDb, successors, nativeCatalog.revisions, pdf.recall, '2026-11-23');
            assert.equal(nativeReport.context[0].source_page, page);
            assert.equal(nativeReport.context[0].citation, page === undefined ? citation : citation + '#page=' + page);
            const nativeRecord = captureDecision(nativeCatalog.revisions, pdf.recall, nativeReport);
            await writeFile(file, JSON.stringify(nativeRecord));
            assert.deepEqual(nativeRecord, cli('audit', '--catalog=' + catalogFile, '--knowledge-search=examples/knowledge-search-pdf.json', '--as-of=2026-11-23', '--record'));
            assert.deepEqual(cli('replay', '--record=' + file, '--json'), nativeReport);
        }
    } finally {
        pdfDb.free();
    }
} finally {
    await rm(replayDirectory, { recursive: true, force: true });
}

console.log('Browser WASM and PHP CLI agree on ' + checked + ' date and recall combinations.');
console.log('The PHP CLI replays and compares exported browser decisions, including a custom catalog.');
console.log('Browser replay accepts all four record formats and rejects a changed PDF citation.');
console.log('The CLI checks the original source bytes and rejects a different, missing, or unrelated file.');
console.log('Browser comparison matches the PHP CLI for changed, reordered and identical inputs.');

const dataset = JSON.parse(await read('examples/evaluation.json'));
const evaluation = await evaluateDataset(
    dataset,
    async file => JSON.parse(await read('examples/' + file)),
    runAudit,
);
assert.equal(evaluation.failed, 0);
assert.deepEqual(
    { ...evaluation, cases: evaluation.cases.map(({ id, passed, differences }) => ({ id, passed, differences })) },
    cli('eval', '--dataset=examples/evaluation.json', '--json'),
);
const pdfCase = dataset.cases.find(test => test.id === 'cite-the-verified-pdf-page');
await assert.rejects(
    evaluateDataset({ ...dataset, cases: [{ ...pdfCase, recall: 'stale-recall.json' }] }),
    /Choose one saved input: recall or knowledge_search\./,
);
console.log('Browser WASM and PHP CLI pass the same ' + evaluation.passed + ' evaluation cases.');
