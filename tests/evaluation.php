<?php

declare(strict_types=1);

$examples = __DIR__.'/../examples';
$dataset = json_decode(file_get_contents($examples.'/evaluation.json'), true, flags: JSON_THROW_ON_ERROR);
$cases = array_column($dataset['cases'], null, 'id');
$dataset['cases'] = [$cases['cite-the-verified-pdf-page'], $cases['recover-from-old-recall']];
$correctCitation = $dataset['cases'][0]['expect']['context'][0]['citation'];
$wrongCitation = str_replace('#page=2', '#page=1', $correctCitation);
$dataset['cases'][0]['expect']['context'][0]['citation'] = $wrongCitation;
$dataset['cases'][0]['expect']['context'][0]['source_page'] = 1;

$directory = sys_get_temp_dir().'/memory-policy-evaluation-test-'.bin2hex(random_bytes(8));
if (!mkdir($directory, 0700)) {
    throw new RuntimeException('Could not create the temporary dataset directory.');
}

try {
    foreach (['policies.json', 'pdf-policies.json', 'knowledge-search-pdf.json', 'stale-recall.json'] as $fixture) {
        if (!copy($examples.'/'.$fixture, $directory.'/'.$fixture)) {
            throw new RuntimeException("Could not copy fixture {$fixture}.");
        }
    }

    $file = $directory.'/dataset.json';
    if (file_put_contents($file, json_encode($dataset, JSON_THROW_ON_ERROR)) === false) {
        throw new RuntimeException('Could not write the temporary dataset.');
    }
    $arguments = [PHP_BINARY, __DIR__.'/../bin/memory-audit', 'eval', "--dataset={$file}", '--relate='.($argv[1] ?? 'relate'), '--json'];
    exec(implode(' ', array_map(escapeshellarg(...), $arguments)), $output, $status);
    $report = json_decode(implode("\n", $output), true, flags: JSON_THROW_ON_ERROR);

    $first = $report['cases'][0];
    $difference = $first['differences'][0];
    if ($status !== 2 || $report['failed'] !== 1 || $report['passed'] !== 1
        || $first['passed'] || $report['cases'][1]['passed'] !== true
        || count($first['differences']) !== 1 || $difference['field'] !== 'context'
        || $difference['expected'][0]['citation'] !== $wrongCitation || $difference['expected'][0]['source_page'] !== 1
        || $difference['actual'][0]['citation'] !== $correctCitation || $difference['actual'][0]['source_page'] !== 2) {
        throw new RuntimeException('Expected a PDF page mismatch, a later passing case, and exit code 2.');
    }
    echo "A changed PDF page fails the dataset without stopping later cases.\n";

    $dataset['cases'][0]['recall'] = 'stale-recall.json';
    if (file_put_contents($file, json_encode($dataset, JSON_THROW_ON_ERROR)) === false) {
        throw new RuntimeException('Could not write the ambiguous dataset.');
    }
    $output = [];
    exec(implode(' ', array_map(escapeshellarg(...), $arguments)).' 2>&1', $output, $status);
    if ($status !== 1 || !str_contains(implode("\n", $output), 'Choose one saved input: recall or knowledge_search.')) {
        throw new RuntimeException('Expected exit code 1 for a case with both saved sources.');
    }
    echo "An evaluation case must select one saved Hindsight source.\n";
} finally {
    foreach (glob($directory.'/*.json') as $path) {
        unlink($path);
    }
    rmdir($directory);
}
