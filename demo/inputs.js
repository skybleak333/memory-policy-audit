export function isDate(value) {
    return typeof value === 'string'
        && /^\d{4}-\d{2}-\d{2}$/.test(value)
        && !value.startsWith('0000-')
        && Number.isFinite(Date.parse(value))
        && new Date(value).toISOString().slice(0, 10) === value;
}

function requiredString(value, field) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(field + ' must be a non-empty string.');
    }
    return value;
}

function isCitation(value) {
    if (typeof value !== 'string' || !/^https?:\/\/[^/\\]/.test(value) || /[^!-~]/.test(value) || !URL.canParse(value)) {
        return false;
    }
    const { hostname } = new URL(value);
    return hostname.startsWith('[') || hostname.replace(/\.$/, '').split('.').every(
        label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
    );
}

function readCatalog(data) {
    if (!Array.isArray(data?.revisions)) {
        throw new Error('The policy catalog must contain a revisions list.');
    }
    const revisions = new Map();
    for (const [index, input] of data.revisions.entries()) {
        const label = 'Catalog revision ' + (index + 1);
        const id = requiredString(input?.id, label + ' ID');
        if (revisions.has(id)) throw new Error('Duplicate catalog revision ID: ' + id + '.');

        const effective = input.effective_on;
        const published = input.published_on ?? effective;
        if (!isDate(effective) || !isDate(published)) {
            throw new Error('Revision ' + id + ' needs valid effective and publication dates in YYYY-MM-DD.');
        }
        const citation = input.citation;
        if (!isCitation(citation)) {
            throw new Error('Revision ' + id + ' needs an HTTP(S) citation.');
        }

        const supersedes = input.supersedes ?? [];
        if (!Array.isArray(supersedes) || supersedes.some(value => typeof value !== 'string' || value.trim() === '')) {
            throw new Error('Revision ' + id + ' needs a list of predecessor IDs in supersedes.');
        }
        const hasDigest = Object.hasOwn(input, 'source_sha256');
        const digest = input.source_sha256;
        if (hasDigest && (typeof digest !== 'string' || digest.length !== 64 || /[^a-f0-9]/.test(digest))) {
            throw new Error('Revision ' + id + ' needs a lowercase SHA-256 digest in source_sha256.');
        }
        revisions.set(id, {
            id,
            policy: requiredString(input.policy, label + ' policy'),
            effective_on: effective,
            published_on: published,
            citation,
            supersedes: [...new Set(supersedes)],
            excerpt: input.excerpt == null ? null : requiredString(input.excerpt, label + ' excerpt'),
            ...(hasDigest ? { source_sha256: digest } : {}),
        });
    }
    for (const revision of revisions.values()) {
        for (const predecessorId of revision.supersedes) {
            const predecessor = revisions.get(predecessorId);
            if (!predecessor || predecessor.policy !== revision.policy
                || predecessor.effective_on > revision.effective_on
                || (predecessor.effective_on === revision.effective_on && predecessor.published_on >= revision.published_on)) {
                throw new Error('Revision ' + revision.id + ' must supersede an earlier revision of the same policy.');
            }
        }
    }
    return { revisions: [...revisions.values()] };
}

function readRecall(data) {
    if (!Array.isArray(data?.results)) {
        throw new Error('The saved recall must contain a results list.');
    }
    return { results: data.results.map(readRecallResult) };
}

function readRecallResult(input, index) {
    const label = 'Recall result ' + (index + 1);
    const documentId = input?.document_id ?? null;
    if (documentId !== null && typeof documentId !== 'string') {
        throw new Error(label + ' needs a string or null document_id.');
    }
    return {
        id: requiredString(input?.id, label + ' ID'),
        text: requiredString(input?.text, label + ' text'),
        document_id: documentId,
    };
}

export function readRecordedInputs(record) {
    if (!record.report || !record.catalog || !Array.isArray(record.recall?.results)) {
        throw new Error('A decision record needs a catalog, recall results and a report.');
    }
    const date = record.report.as_of;
    const hasCutoff = Object.hasOwn(record.report, 'known_on');
    const knownOn = hasCutoff ? record.report.known_on : null;
    if (!isDate(date) || (hasCutoff && !isDate(knownOn))) {
        throw new Error('A decision record needs valid dates in YYYY-MM-DD format.');
    }

    const catalog = readCatalog(record.catalog);
    const results = record.recall.results.map((result, index) => {
        if (result === null || typeof result !== 'object' || !Object.hasOwn(result, 'text')) {
            throw new Error('Each recorded recall result needs a text field.');
        }
        const input = readRecallResult({ ...result, text: result.text ?? '[omitted from decision record]' }, index);
        if (Object.hasOwn(result, 'source_page')) input.source_page = result.source_page;
        return input;
    });
    return { catalog, recall: { results }, date, knownOn };
}

export function readKnowledgeSearch(data) {
    if (!Array.isArray(data?.results)) {
        throw new Error('The knowledge search response must contain a results list.');
    }
    const results = [];
    for (const hit of data.results) {
        if (hit === null || typeof hit !== 'object' || Array.isArray(hit) || Object.keys(hit).length === 0) {
            throw new Error('Each knowledge passage must be an object.');
        }
        const text = hit.text;
        if (text == null || (typeof text === 'string' && text.trim() === '')) continue;
        if (typeof text !== 'string') throw new Error('A knowledge passage needs string or null text.');

        const documentId = requiredString(hit.document_id, 'Knowledge passage document_id');
        if (!Number.isSafeInteger(hit.index) || hit.index < 0) {
            throw new Error('A knowledge passage needs a non-negative index.');
        }
        const result = { id: documentId + '#' + hit.index, document_id: documentId, text };
        if (hit.media_type === 'document' && typeof hit.filename === 'string' && hit.filename.toLowerCase().endsWith('.pdf')
            && Number.isSafeInteger(hit.page) && hit.page > 0) {
            result.source_page = hit.page;
        }
        results.push(result);
    }
    return { results };
}

async function readFile(file, label) {
    try {
        return JSON.parse(await file.text());
    } catch {
        throw new Error(label + ' must be a readable JSON file.');
    }
}

export function normalizeAuditInputs(catalog, savedResponse, source) {
    const recall = source === 'knowledge' ? readKnowledgeSearch(savedResponse) : readRecall(savedResponse);
    return { catalog: readCatalog(catalog), recall };
}

export async function readLocalInputs(catalogFile, recallFile, source = 'recall') {
    const [catalog, savedResponse] = await Promise.all([
        readFile(catalogFile, 'Policy catalog'),
        readFile(recallFile, 'Saved Hindsight response'),
    ]);
    return normalizeAuditInputs(catalog, savedResponse, source);
}

export function readDecisionFile(file, label = 'Decision record') {
    return readFile(file, label);
}
