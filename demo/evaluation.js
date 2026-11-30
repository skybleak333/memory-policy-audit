import { readKnowledgeSearch } from './inputs.js';

function orderedContext(context) {
    return context.map(entry => Object.fromEntries(
        Object.keys(entry).sort().map(key => [key, entry[key]]),
    ));
}

export async function evaluateDataset(dataset, read, runAudit) {
    const fixtures = new Map();
    function fixture(path) {
        if (!fixtures.has(path)) fixtures.set(path, read(path));
        return fixtures.get(path);
    }

    const cases = [];
    for (const test of dataset.cases) {
        const hasKnowledgeSearch = Object.hasOwn(test, 'knowledge_search');
        if (Object.hasOwn(test, 'recall') === hasKnowledgeSearch) {
            throw new Error('Case ' + test.id + ': Choose one saved input: recall or knowledge_search.');
        }
        const source = hasKnowledgeSearch ? 'knowledge_search' : 'recall';
        if (typeof test[source] !== 'string' || test[source].trim() === '') {
            throw new Error('Case ' + test.id + ': Expected a non-empty ' + source + ' string.');
        }
        const [catalog, savedResponse] = await Promise.all([fixture(test.catalog ?? dataset.catalog), fixture(test[source])]);
        const recall = hasKnowledgeSearch ? readKnowledgeSearch(savedResponse) : savedResponse;
        const report = runAudit(catalog, recall, test.as_of, test.known_on ?? null);
        const actual = {
            statuses: report.decisions.map(decision => decision.status),
            context: orderedContext(report.context),
        };
        const expected = {
            statuses: test.expect.statuses,
            context: orderedContext(test.expect.context),
        };
        if (Object.hasOwn(test.expect, 'conflicting_policies')) {
            expected.conflicting_policies = test.expect.conflicting_policies;
            actual.conflicting_policies = (report.conflicts ?? []).map(({ policy }) => policy);
        }
        const differences = [];
        for (const field of Object.keys(expected)) {
            if (JSON.stringify(expected[field]) !== JSON.stringify(actual[field])) {
                differences.push({ field, expected: expected[field], actual: actual[field] });
            }
        }
        cases.push({ id: test.id, passed: differences.length === 0, differences, report });
    }

    const passed = cases.filter(test => test.passed).length;
    return { passed, failed: cases.length - passed, cases };
}
