<?php

declare(strict_types=1);

use MemoryPolicyAudit\Audit;
use MemoryPolicyAudit\Catalog;
use MemoryPolicyAudit\DecisionComparison;
use MemoryPolicyAudit\DecisionRecord;
use MemoryPolicyAudit\KnowledgeSearch;
use MemoryPolicyAudit\Relate;

require __DIR__.'/../src/Audit.php';
require __DIR__.'/../src/Catalog.php';
require __DIR__.'/../src/DecisionComparison.php';
require __DIR__.'/../src/DecisionRecord.php';
require __DIR__.'/../src/KnowledgeSearch.php';
require __DIR__.'/../src/Relate.php';

function same(mixed $expected, mixed $actual): void
{
    if ($expected !== $actual) {
        throw new RuntimeException(sprintf('Expected %s, got %s.', json_encode($expected), json_encode($actual)));
    }
}

$catalog = json_decode(file_get_contents(__DIR__.'/../examples/policies.json'), true, flags: JSON_THROW_ON_ERROR);
$recall = json_decode(file_get_contents(__DIR__.'/../examples/recall.json'), true, flags: JSON_THROW_ON_ERROR);
$staleRecall = json_decode(file_get_contents(__DIR__.'/../examples/stale-recall.json'), true, flags: JSON_THROW_ON_ERROR);
$audit = new Audit(new Relate($argv[1] ?? 'relate'));

$report = $audit->run(new Catalog($catalog), $recall, '2026-11-23');
same(['superseded', 'unverified', 'not_yet_effective', 'current'], array_column($report['decisions'], 'status'));
same(['annual-refunds-v2', 'annual-refunds-v3'], $report['decisions'][0]['superseded_by']);
same([
    [
        'text' => 'Annual plans have a 14-day refund window.',
        'citation' => 'https://policies.example/refunds/annual/v3',
        'document_id' => 'annual-refunds-v3',
    ],
], $report['context']);

$historical = $audit->run(new Catalog($catalog), $recall, asOf: '2026-11-05', knownOn: '2026-11-05');
same('2026-11-05', $historical['known_on']);
same([
    'memory_id' => 'current-policy',
    'document_id' => 'annual-refunds-v3',
    'status' => 'not_yet_published',
    'published_on' => '2026-11-10',
], $historical['decisions'][3]);
same(['annual-refunds-v2'], array_column($historical['context'], 'document_id'));
same(['annual-refunds-v1'], array_column($historical['context'], 'recovered_from'));

$record = DecisionRecord::capture(new Catalog($catalog), $recall, $historical);
same([null, null, null, null], array_column($record['recall']['results'], 'text'));
$roundTrip = json_decode(json_encode($record, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR);
$roundTrip['report'] = array_reverse($roundTrip['report'], true);
same($historical, DecisionRecord::replay($roundTrip, $audit));

$changed = $record;
$changed['report']['context'][0]['citation'] = 'https://policies.example/refunds/annual/v3';
try {
    DecisionRecord::replay($changed, $audit);
    throw new LogicException('A decision with a different citation passed replay.');
} catch (RuntimeException $error) {
    same('Decision record does not match the replayed audit.', $error->getMessage());
}

$corrected = $audit->run(new Catalog($catalog), $staleRecall, asOf: '2026-11-05', knownOn: '2026-11-10');
same(['annual-refunds-v3'], array_column($corrected['context'], 'document_id'));

$comparison = new DecisionComparison($audit);
$policyCatalog = new Catalog($catalog);
$original = $audit->run($policyCatalog, $staleRecall, '2026-11-05', '2026-11-05');
$beforeRecord = DecisionRecord::capture($policyCatalog, $staleRecall, $original);
$afterRecord = DecisionRecord::capture($policyCatalog, $staleRecall, $corrected);
$difference = $comparison->compare($beforeRecord, $afterRecord);
same(['as_of' => '2026-11-05', 'known_on' => '2026-11-05'], $difference['before']);
same(['as_of' => '2026-11-05', 'known_on' => '2026-11-10'], $difference['after']);
same(false, $difference['catalog_changed']);
same(false, $difference['recall_sources_changed']);
same(['annual-refunds-v3'], array_column($difference['newly_visible'], 'id'));
same(['2026-11-10'], array_column($difference['newly_visible'], 'published_on'));
same(['2026-11-01'], array_column($difference['newly_visible'], 'effective_on'));
same([], $difference['no_longer_visible']);
same([[
    'policy' => 'annual-refunds',
    'before' => [['document_id' => 'annual-refunds-v2', 'text' => 'Annual plans have a 21-day refund window.', 'citation' => 'https://policies.example/refunds/annual/v2']],
    'after' => [['document_id' => 'annual-refunds-v3', 'text' => 'Annual plans have a 14-day refund window.', 'citation' => 'https://policies.example/refunds/annual/v3']],
]], $difference['context_changes']);

$reversed = $comparison->compare($afterRecord, $beforeRecord);
same(['annual-refunds-v3'], array_column($reversed['no_longer_visible'], 'id'));
same([], $comparison->compare($afterRecord, $afterRecord)['context_changes']);
same(true, $comparison->compare($record, $afterRecord)['recall_sources_changed']);

$later = $audit->run($policyCatalog, $staleRecall, '2026-11-05', '2026-11-23');
$difference = $comparison->compare($afterRecord, DecisionRecord::capture($policyCatalog, $staleRecall, $later));
same(['annual-refunds-v4'], array_column($difference['newly_visible'], 'id'));
same([], $difference['context_changes']);

$alteredCatalog = $catalog;
$alteredCatalog['revisions'][2]['excerpt'] = 'Annual plans have a 15-day refund window.';
$altered = new Catalog($alteredCatalog);
$changedPolicy = DecisionRecord::capture($altered, $staleRecall, $audit->run($altered, $staleRecall, '2026-11-05', '2026-11-10'));
$difference = $comparison->compare($afterRecord, $changedPolicy);
same(true, $difference['catalog_changed']);
same([], $difference['newly_visible']);
same('Annual plans have a 15-day refund window.', $difference['context_changes'][0]['after'][0]['text']);

try {
    $comparison->compare($changed, $afterRecord);
    throw new LogicException('Comparison accepted a report with a changed citation.');
} catch (RuntimeException $error) {
    same('Decision record does not match the replayed audit.', $error->getMessage());
}

$scheduled = $audit->run(new Catalog($catalog), $staleRecall, asOf: '2026-12-01', knownOn: '2026-11-23');
same(['annual-refunds-v4'], array_column($scheduled['context'], 'document_id'));
same([], $audit->run(new Catalog($catalog), $recall, asOf: '2026-11-05', knownOn: '2026-08-01')['context']);

$sameEffectiveDate = $catalog;
$sameEffectiveDate['revisions'][2]['effective_on'] = '2026-10-01';
$history = $audit->run(new Catalog($sameEffectiveDate), $staleRecall, asOf: '2026-10-15', knownOn: '2026-10-15');
$correction = $audit->run(new Catalog($sameEffectiveDate), $staleRecall, asOf: '2026-10-15', knownOn: '2026-11-10');
same(['annual-refunds-v2'], array_column($history['context'], 'document_id'));
same(['annual-refunds-v3'], array_column($correction['context'], 'document_id'));

$latePredecessor = $catalog;
$latePredecessor['revisions'][1]['published_on'] = '2026-11-12';
$blockedPath = $audit->run(new Catalog($latePredecessor), $staleRecall, asOf: '2026-11-05', knownOn: '2026-11-10');
same('conflicting', $blockedPath['decisions'][0]['status']);
same([], $blockedPath['context']);
$visiblePath = $audit->run(new Catalog($latePredecessor), $staleRecall, asOf: '2026-11-05', knownOn: '2026-11-12');
same(['annual-refunds-v3'], array_column($visiblePath['context'], 'document_id'));

$report = $audit->run(new Catalog($catalog), $recall, '2026-09-30');
same(['current', 'unverified', 'not_yet_effective', 'not_yet_effective'], array_column($report['decisions'], 'status'));
same(['annual-refunds-v1'], array_column($report['context'], 'document_id'));

$report = $audit->run(new Catalog($catalog), $recall, '2026-12-01');
same(['superseded', 'unverified', 'current', 'superseded'], array_column($report['decisions'], 'status'));
same(['annual-refunds-v4'], array_column($report['context'], 'document_id'));

$report = $audit->run(new Catalog($catalog), $recall, '2026-08-01');
same([], $report['context']);

$report = $audit->run(new Catalog($catalog), $staleRecall, '2026-11-23');
same('superseded', $report['decisions'][0]['status']);
same('annual-refunds-v3', $report['decisions'][0]['resolved_to']);
same([
    [
        'text' => 'Annual plans have a 14-day refund window.',
        'citation' => 'https://policies.example/refunds/annual/v3',
        'document_id' => 'annual-refunds-v3',
        'recovered_from' => 'annual-refunds-v1',
    ],
], $report['context']);

$multipleOld = $staleRecall;
$multipleOld['results'][] = ['id' => 'second-old', 'document_id' => 'annual-refunds-v2', 'text' => 'Old refund rule.'];
$report = $audit->run(new Catalog($catalog), $multipleOld, '2026-11-23');
same(['annual-refunds-v3'], array_column($report['context'], 'document_id'));
same(['annual-refunds-v1'], array_column($report['context'], 'recovered_from'));

$incorrectRecall = $recall;
$incorrectRecall['results'][3]['text'] = 'Annual plans have a 90-day refund window.';
$report = $audit->run(new Catalog($catalog), $incorrectRecall, '2026-11-23');
same(['Annual plans have a 14-day refund window.'], array_column($report['context'], 'text'));
same([], array_column($report['context'], 'recovered_from'));

$withoutExcerpt = $catalog;
unset($withoutExcerpt['revisions'][2]['excerpt']);
$report = $audit->run(new Catalog($withoutExcerpt), $staleRecall, '2026-11-23');
same([], $report['context']);
$report = $audit->run(new Catalog($withoutExcerpt), $incorrectRecall, '2026-11-23');
same(['Annual plans have a 90-day refund window.'], array_column($report['context'], 'text'));
$record = DecisionRecord::capture(new Catalog($withoutExcerpt), $incorrectRecall, $report);
same([null, null, null, 'Annual plans have a 90-day refund window.'], array_column($record['recall']['results'], 'text'));
same($report, DecisionRecord::replay($record, $audit));

$catalog['revisions'][] = [
    'id' => 'annual-refunds-v3-branch',
    'policy' => 'annual-refunds',
    'effective_on' => '2026-11-02',
    'citation' => 'https://policies.example/refunds/annual/v3-branch',
    'excerpt' => 'Alternate policy.',
    'supersedes' => ['annual-refunds-v2'],
];
$report = $audit->run(new Catalog($catalog), $recall, '2026-11-23');
same('conflicting', $report['decisions'][3]['status']);
same(['annual-refunds-v3', 'annual-refunds-v3-branch'], $report['decisions'][3]['current_revisions']);
same([], $report['context']);
same(1, count($report['conflicts']));
$conflictCatalog = new Catalog($catalog);
$report = $audit->run($conflictCatalog, $staleRecall, '2026-11-23');
same([], $report['context']);
same([], array_column($report['decisions'], 'resolved_to'));
same([
    [
        'policy' => 'annual-refunds',
        'revisions' => [
            ['document_id' => 'annual-refunds-v3', 'effective_on' => '2026-11-01', 'citation' => 'https://policies.example/refunds/annual/v3'],
            ['document_id' => 'annual-refunds-v3-branch', 'effective_on' => '2026-11-02', 'citation' => 'https://policies.example/refunds/annual/v3-branch'],
        ],
    ],
], $report['conflicts']);
$conflictRecord = DecisionRecord::capture($conflictCatalog, $staleRecall, $report);
same('memory-policy-audit/v2', $conflictRecord['format']);
same($report, DecisionRecord::replay($conflictRecord, $audit));
$legacy = $conflictRecord;
$legacy['format'] = 'memory-policy-audit/v1';
unset($legacy['report']['conflicts']);
same($legacy['report'], DecisionRecord::replay($legacy, $audit));
$tampered = $conflictRecord;
$tampered['report']['conflicts'][0]['revisions'][1]['citation'] = 'https://policies.example/other';
try {
    DecisionRecord::replay($tampered, $audit);
    throw new RuntimeException('A changed conflict citation passed replay.');
} catch (RuntimeException $error) {
    same('Decision record does not match the replayed audit.', $error->getMessage());
}

$hidden = $catalog;
$hidden['revisions'][4]['published_on'] = '2026-11-24';
$beforeConflict = $audit->run(new Catalog($hidden), $staleRecall, '2026-11-23', '2026-11-23');
same(false, isset($beforeConflict['conflicts']));
same(['annual-refunds-v3'], array_column($beforeConflict['context'], 'document_id'));

$catalog['revisions'][3]['supersedes'][] = 'annual-refunds-v3-branch';
$report = $audit->run(new Catalog($catalog), $recall, '2026-12-01');
same(['annual-refunds-v4'], array_column($report['context'], 'document_id'));
same(false, isset($report['conflicts']));

$report = $audit->run(new Catalog(['revisions' => []]), ['results' => [['id' => '1', 'text' => 'No source.']]], '2026-11-23');
same('unverified', $report['decisions'][0]['status']);

try {
    $catalog['revisions'][1]['supersedes'] = ['annual-refunds-v4'];
    new Catalog($catalog);
    throw new RuntimeException('A backward revision edge was accepted.');
} catch (InvalidArgumentException $error) {
    same('Revision annual-refunds-v2 must supersede an earlier revision of the same policy.', $error->getMessage());
}

$pdfCatalogData = json_decode(file_get_contents(__DIR__.'/../examples/pdf-policies.json'), true, flags: JSON_THROW_ON_ERROR);
$pdfCatalog = new Catalog($pdfCatalogData);
$pdfCitation = $pdfCatalogData['revisions'][1]['citation'];
$pdfHits = json_decode(file_get_contents(__DIR__.'/../examples/knowledge-search-pdf.json'), true, flags: JSON_THROW_ON_ERROR);
$pdfRecall = KnowledgeSearch::toRecall($pdfHits);
$pdfReport = $audit->run($pdfCatalog, $pdfRecall, '2026-11-23');
same([2], array_column($pdfReport['decisions'], 'source_page'));
same([[
    'text' => 'Atlas kettles can be returned within fourteen days of delivery.',
    'citation' => $pdfCitation.'#page=2',
    'document_id' => 'atlas-manual',
    'source_page' => 2,
]], $pdfReport['context']);
$pdfRecord = DecisionRecord::capture($pdfCatalog, $pdfRecall, $pdfReport);
same('memory-policy-audit/v4', $pdfRecord['format']);
same([null, $pdfCatalogData['revisions'][1]['excerpt'], null], array_column($pdfRecord['recall']['results'], 'text'));
same($pdfReport, DecisionRecord::replay($pdfRecord, $audit));
DecisionRecord::verifySourceFile($pdfRecord, $pdfReport, 'atlas-manual', __DIR__.'/../examples/atlas-manual.pdf');

$pageRecord = $pdfRecord;
$pageRecord['format'] = 'memory-policy-audit/v3';
foreach ($pageRecord['catalog']['revisions'] as &$revision) {
    unset($revision['source_sha256']);
}
unset($revision);
same($pdfReport, DecisionRecord::replay($pageRecord, $audit));

$reprintCatalogData = json_decode(file_get_contents(__DIR__.'/../examples/pdf-policies-reprint.json'), true, flags: JSON_THROW_ON_ERROR);
$reprintCatalog = new Catalog($reprintCatalogData);
$reprintReport = $audit->run($reprintCatalog, $pdfRecall, '2026-11-23');
$reprintRecord = DecisionRecord::capture($reprintCatalog, $pdfRecall, $reprintReport);
same($pdfReport, $reprintReport);
DecisionRecord::verifySourceFile($reprintRecord, $reprintReport, 'atlas-manual', __DIR__.'/../examples/atlas-manual-reprint.pdf');

$difference = $comparison->compare($pdfRecord, $reprintRecord);
same([], $difference['context_changes']);
same([[
    'document_id' => 'atlas-manual',
    'before_sha256' => $pdfCatalogData['revisions'][1]['source_sha256'],
    'after_sha256' => $reprintCatalogData['revisions'][1]['source_sha256'],
]], $difference['source_sha256_changes']);
same([], $comparison->compare($reprintRecord, $reprintRecord)['source_sha256_changes']);
same(null, $comparison->compare($pageRecord, $pdfRecord)['source_sha256_changes'][0]['before_sha256']);
same(null, $comparison->compare($pdfRecord, $pageRecord)['source_sha256_changes'][0]['after_sha256']);

$changedUnusedDigest = $pdfRecord;
$changedUnusedDigest['catalog']['revisions'][0]['source_sha256'] = str_repeat('0', 64);
same([], $comparison->compare($pdfRecord, $changedUnusedDigest)['source_sha256_changes']);

$invalidDigest = $pdfCatalogData;
$invalidDigest['revisions'][1]['source_sha256'] .= "\n";
try {
    new Catalog($invalidDigest);
    throw new RuntimeException('A malformed source digest was accepted.');
} catch (InvalidArgumentException $error) {
    same('Revision atlas-manual needs a lowercase SHA-256 digest in source_sha256.', $error->getMessage());
}

$nativePdf = $pdfCatalogData;
$nativeCitation = 'https://hindsight.example.test/api/v1/default/knowledge-banks/manuals/documents/atlas-%6danual/file';
$nativePdf['revisions'][1]['citation'] = $nativeCitation;
$nativeCatalog = new Catalog($nativePdf);
$nativeReport = $audit->run($nativeCatalog, $pdfRecall, '2026-11-23');
same([$nativeCitation.'#page=2'], array_column($nativeReport['context'], 'citation'));
same([2], array_column($nativeReport['context'], 'source_page'));
same($nativeReport, DecisionRecord::replay(DecisionRecord::capture($nativeCatalog, $pdfRecall, $nativeReport), $audit));

foreach ([
    $nativeCitation.'#approved-excerpt',
    str_replace('atlas-%6danual', 'atlas-manual-v1', $nativeCitation),
    'https://hindsight.example.test/api/documents/atlas-manual/file',
] as $citationWithoutPage) {
    $nativePdf['revisions'][1]['citation'] = $citationWithoutPage;
    $noPageReport = $audit->run(new Catalog($nativePdf), $pdfRecall, '2026-11-23');
    same([$citationWithoutPage], array_column($noPageReport['context'], 'citation'));
    same([], array_column($noPageReport['context'], 'source_page'));
}

$wrongPage = $pdfRecord;
$wrongPage['report']['context'][0]['source_page'] = 1;
try {
    DecisionRecord::replay($wrongPage, $audit);
    throw new RuntimeException('A changed PDF page passed replay.');
} catch (RuntimeException $error) {
    same('Decision record does not match the replayed audit.', $error->getMessage());
}

$stalePdf = $audit->run($pdfCatalog, ['results' => [$pdfRecall['results'][2]]], '2026-11-23');
same(['superseded'], array_column($stalePdf['decisions'], 'status'));
same([$pdfCitation], array_column($stalePdf['context'], 'citation'));
same([], array_column($stalePdf['context'], 'source_page'));

$pinned = $pdfCatalogData;
$pinned['revisions'][1]['citation'] .= '#approved-excerpt';
$pinnedReport = $audit->run(new Catalog($pinned), $pdfRecall, '2026-11-23');
same([$pinned['revisions'][1]['citation']], array_column($pinnedReport['context'], 'citation'));
same([], array_column($pinnedReport['context'], 'source_page'));

$pdfHits['results'][1]['filename'] = 'atlas-manual.docx';
$docx = $audit->run($pdfCatalog, KnowledgeSearch::toRecall($pdfHits), '2026-11-23');
same([$pdfCitation], array_column($docx['context'], 'citation'));
same([], array_column($docx['context'], 'source_page'));

echo "Relate audit scenarios passed.\n";
