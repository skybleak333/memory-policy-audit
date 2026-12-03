import { readRecordedInputs } from './inputs.js';

const originalFormat = 'memory-policy-audit/v1';
const conflictFormat = 'memory-policy-audit/v2';
const pageFormat = 'memory-policy-audit/v3';
const sourceFormat = 'memory-policy-audit/v4';

function publicationDate(revision) {
    return revision.published_on ?? revision.effective_on;
}

function isPublished(revision, knownOn) {
    return knownOn === null || publicationDate(revision) <= knownOn;
}

function isPdfCitation(citation, documentId) {
    const { pathname } = new URL(citation);
    if (pathname.toLowerCase().endsWith('.pdf')) return true;

    const file = /\/v1\/default\/knowledge-banks\/[^/]+\/documents\/([^/]+)\/file$/.exec(pathname);
    if (file === null) return false;
    try {
        return decodeURIComponent(file[1]) === documentId;
    } catch {
        return false;
    }
}

function verifiedPage(revision, result) {
    const page = result.source_page;
    if (!Number.isSafeInteger(page) || page < 1 || revision.excerpt == null
        || revision.citation.includes('#') || !isPdfCitation(revision.citation, revision.id)) return null;

    const normalize = text => text.replace(/[\u00a0 \t\r\n\f\v]+/gu, ' ').replace(/^ +| +$/gu, '');
    const approved = normalize(revision.excerpt);
    return approved !== '' && normalize(result.text).includes(approved) ? page : null;
}

// PHP sorts IDs by UTF-8 bytes. Code point order gives the same ordering in JavaScript.
function compareIds(left, right) {
    const length = Math.min(left.length, right.length);
    for (let index = 0; index < length;) {
        const point = left.codePointAt(index);
        const other = right.codePointAt(index);
        if (point !== other) return point - other;
        index += point > 0xFFFF ? 2 : 1;
    }
    return left.length - right.length;
}

export function seed(db, queries, revisions, knownOn = null) {
    const params = { revisions: revisions.map(revision => ({
        id: revision.id,
        effective_on: revision.effective_on,
        published_on: publicationDate(revision),
        supersedes: revision.supersedes ?? [],
    })) };
    execute(db, queries.nodes, { ...params, known_on: knownOn });
    execute(db, queries.edges, params);
}

export function audit(db, statement, revisions, recall, date, knownOn = null) {
    const catalog = new Map(revisions.map(revision => [revision.id, revision]));
    const rows = execute(db, statement, { date });
    const successors = new Map(rows.map(row => [row.id, [...row.successors].sort(compareIds)]));
    const tips = new Map();

    for (const revision of revisions) {
        if (revision.effective_on > date || !isPublished(revision, knownOn)) continue;
        const newer = successors.get(revision.id);
        if (!newer) throw new Error('Relate did not return revision ' + revision.id);
        if (newer.length === 0) {
            const active = tips.get(revision.policy) ?? [];
            active.push(revision.id);
            tips.set(revision.policy, active);
        }
    }

    const decisions = [];
    const context = [];
    const conflicts = new Map();
    const currentDocuments = new Map();
    const recoverable = new Map();
    for (const [index, result] of recall.results.entries()) {
        const revision = catalog.get(result.document_id);
        const decision = { memory_id: result.id, document_id: result.document_id ?? null, status: 'unverified' };
        if (revision && !isPublished(revision, knownOn)) {
            decision.status = 'not_yet_published';
            decision.published_on = publicationDate(revision);
        } else if (revision) {
            const policyTips = tips.get(revision.policy) ?? [];
            Object.assign(decision, {
                policy: revision.policy,
                effective_on: revision.effective_on,
                citation: revision.citation,
            });
            if (revision.effective_on <= date && policyTips.length > 1 && !conflicts.has(revision.policy)) {
                conflicts.set(revision.policy, {
                    policy: revision.policy,
                    revisions: [...policyTips].sort(compareIds).map(documentId => {
                        const { effective_on, citation } = catalog.get(documentId);
                        return { document_id: documentId, effective_on, citation };
                    }),
                });
            }
            if (revision.effective_on > date) {
                decision.status = 'not_yet_effective';
            } else if (successors.get(revision.id).length > 0) {
                decision.status = 'superseded';
                decision.superseded_by = successors.get(revision.id);
                if (policyTips.length === 1 && decision.superseded_by.includes(policyTips[0])) {
                    const replacement = catalog.get(policyTips[0]);
                    if (replacement.excerpt != null) recoverable.set(index, replacement);
                }
            } else if (policyTips.length > 1) {
                decision.status = 'conflicting';
                decision.current_revisions = [...policyTips].sort(compareIds);
            } else {
                decision.status = 'current';
                if (revision.excerpt == null || !currentDocuments.has(revision.id)) {
                    context[index] = { text: revision.excerpt ?? result.text, citation: revision.citation, document_id: revision.id };
                    currentDocuments.set(revision.id, index);
                }
                const entry = context[currentDocuments.get(revision.id)];
                if (entry.source_page === undefined) {
                    const page = verifiedPage(revision, result);
                    if (page !== null) {
                        decision.source_page = page;
                        entry.citation += '#page=' + page;
                        entry.source_page = page;
                    }
                }
            }
        }
        decisions.push(decision);
    }

    for (const [index, replacement] of recoverable) {
        if (currentDocuments.has(replacement.id)) continue;
        decisions[index].resolved_to = replacement.id;
        context[index] = {
            text: replacement.excerpt,
            citation: replacement.citation,
            document_id: replacement.id,
            recovered_from: decisions[index].document_id,
        };
        currentDocuments.set(replacement.id, index);
    }

    const report = { as_of: date };
    if (knownOn !== null) report.known_on = knownOn;
    Object.assign(report, { decisions, context: context.filter(Boolean) });
    if (conflicts.size > 0) report.conflicts = [...conflicts.values()];
    return report;
}

export function captureDecision(revisions, recall, report) {
    const catalog = new Map(revisions.map(revision => [revision.id, revision]));
    const auditFormat = report.context.some(entry => entry.source_page !== undefined)
        ? pageFormat
        : (report.conflicts ? conflictFormat : originalFormat);
    return {
        format: revisions.some(revision => revision.source_sha256 !== undefined) ? sourceFormat : auditFormat,
        catalog: { revisions: revisions.map(revision => ({
            id: revision.id,
            policy: revision.policy,
            effective_on: revision.effective_on,
            published_on: publicationDate(revision),
            citation: revision.citation,
            supersedes: [...new Set(revision.supersedes ?? [])],
            excerpt: revision.excerpt ?? null,
            ...(revision.source_sha256 !== undefined ? { source_sha256: revision.source_sha256 } : {}),
        })) },
        recall: { results: report.decisions.map((decision, index) => {
            const excerpt = catalog.get(decision.document_id)?.excerpt;
            const useRecall = decision.status === 'current' && excerpt == null;
            const result = { id: decision.memory_id, document_id: decision.document_id, text: useRecall ? recall.results[index].text : null };
            if (decision.source_page !== undefined) {
                result.text = excerpt;
                result.source_page = decision.source_page;
            }
            return result;
        }) },
        report,
    };
}

export function replayDecision(record, runAudit) {
    if (![originalFormat, conflictFormat, pageFormat, sourceFormat].includes(record?.format)) {
        throw new Error('Unsupported decision record format.');
    }

    const { catalog, recall, date, knownOn } = readRecordedInputs(record);
    const report = runAudit(catalog, recall, date, knownOn);
    if (record.format === originalFormat) delete report.conflicts;
    if (!sameJson(captureDecision(catalog.revisions, recall, report), record)) {
        throw new Error('Decision record does not match the replayed audit.');
    }
    return report;
}

export function decisionSources(record, report) {
    const hashes = new Map(record.catalog.revisions.map(revision => [revision.id, revision.source_sha256]));
    return report.context.flatMap(({ document_id: id }) => {
        const sha256 = hashes.get(id);
        return sha256 === undefined ? [] : [{ id, sha256 }];
    });
}

export function compareDecisions(beforeRecord, afterRecord, runAudit) {
    const before = comparisonSnapshot(beforeRecord, runAudit, 'before');
    const after = comparisonSnapshot(afterRecord, runAudit, 'after');
    const policies = [...new Set([...before.context.keys(), ...after.context.keys()])].sort(compareIds);
    const contextChanges = [];
    for (const policy of policies) {
        const previous = before.context.get(policy) ?? [];
        const current = after.context.get(policy) ?? [];
        if (!sameJson(previous, current)) {
            contextChanges.push({ policy, before: previous, after: current });
        }
    }

    const sourceChanges = [];
    for (const [id, beforeDigest] of before.sourceDigests) {
        if (!after.sourceDigests.has(id)) continue;
        const afterDigest = after.sourceDigests.get(id);
        if (beforeDigest !== afterDigest) {
            sourceChanges.push({ document_id: id, before_sha256: beforeDigest, after_sha256: afterDigest });
        }
    }
    sourceChanges.sort((left, right) => compareIds(left.document_id, right.document_id));

    return {
        before: before.dates,
        after: after.dates,
        catalog_changed: !sameJson(before.catalog, after.catalog),
        recall_sources_changed: !sameJson(before.recallSources, after.recallSources),
        newly_visible: [...after.visible.values()].filter(revision => !before.visible.has(revision.id)),
        no_longer_visible: [...before.visible.values()].filter(revision => !after.visible.has(revision.id)),
        context_changes: contextChanges,
        source_sha256_changes: sourceChanges,
    };
}

function comparisonSnapshot(record, runAudit, label) {
    let report;
    try {
        report = replayDecision(record, runAudit);
    } catch (error) {
        throw new Error('Could not verify the ' + label + ' record. ' + error.message, { cause: error });
    }

    const dates = { as_of: report.as_of, known_on: report.known_on ?? null };
    const catalog = [...record.catalog.revisions].sort((left, right) => compareIds(left.id, right.id));
    const byId = new Map();
    const visible = new Map();
    for (const revision of catalog) {
        const { id, policy, published_on, effective_on, citation } = revision;
        byId.set(id, revision);
        if (dates.known_on === null || published_on <= dates.known_on) {
            visible.set(id, { id, policy, published_on, effective_on, citation });
        }
    }

    const context = new Map();
    const sourceDigests = new Map();
    for (const { document_id, text, citation } of report.context) {
        const { policy, source_sha256 } = byId.get(document_id);
        const entries = context.get(policy) ?? [];
        entries.push({ document_id, text, citation });
        context.set(policy, entries);
        sourceDigests.set(document_id, source_sha256 ?? null);
    }

    const recallSources = record.recall.results.map(({ id, document_id }) => [id, document_id]);
    return { dates, catalog, visible, context, recallSources, sourceDigests };
}

function sameJson(left, right) {
    if (left === right) return true;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object'
        || Array.isArray(left) !== Array.isArray(right)) return false;

    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length
        && keys.every(key => Object.hasOwn(right, key) && sameJson(left[key], right[key]));
}

function execute(db, statement, params) {
    const result = JSON.parse(db.execute(statement, JSON.stringify(params)));
    if (result.error || result.truncated || !Array.isArray(result.rows)) {
        throw new Error(result.error?.message ?? 'Relate did not return a complete row set.');
    }
    return result.rows;
}
