<?php

declare(strict_types=1);

use Fedoseev\Hindsight\Hindsight;

require __DIR__.'/../vendor/autoload.php';
require __DIR__.'/PolicyScenario.php';

$url = PolicyScenario::url();
$hindsight = (new Hindsight($url))->withTimeout(60);
$bank = 'memory-policy-knowledge-'.bin2hex(random_bytes(8));
$relate = $argv[1] ?? 'relate';

$hindsight->createKnowledgeBank($bank);
try {
    $hindsight->ingestKnowledgeTexts($bank, [[
        'document_id' => 'annual-refunds-v1',
        'filename' => 'annual-refunds-2026-09.md',
        'text' => 'Annual plans have a 30-day refund window.',
    ]]);
    $command = [
        PHP_BINARY, __DIR__.'/../bin/memory-audit', 'audit', '--catalog='.__DIR__.'/../examples/policies.json',
        '--knowledge-bank='.$bank, '--query=What is the refund deadline for annual plans?',
        '--as-of=2026-11-23', '--relate='.$relate, '--record',
    ];
    $process = proc_open($command, [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => STDERR], $pipes, env_vars: [
        ...getenv(), 'HINDSIGHT_URL' => $url, 'HINDSIGHT_API_KEY' => '',
    ]);
    if ($process === false) {
        throw new RuntimeException('Could not start the audit CLI.');
    }
    fclose($pipes[0]);
    $output = stream_get_contents($pipes[1]);
    fclose($pipes[1]);
    if (proc_close($process) !== 0) {
        throw new RuntimeException('The knowledge bank audit failed.');
    }

    $report = json_decode($output, true, flags: JSON_THROW_ON_ERROR)['report'];
    if (array_column($report['decisions'], 'memory_id') !== ['annual-refunds-v1#0']
        || array_column($report['decisions'], 'status') !== ['superseded']
        || $report['context'] !== [[
            'text' => 'Annual plans have a 14-day refund window.',
            'citation' => 'https://policies.example/refunds/annual/v3',
            'document_id' => 'annual-refunds-v3',
            'recovered_from' => 'annual-refunds-v1',
        ]]) {
        throw new RuntimeException('Expected the current cited policy from a search that only found the stale document.');
    }
    echo "Hindsight Knowledge Bank search recovered the current 14-day policy with its source.\n";
} finally {
    $hindsight->deleteKnowledgeBank($bank);
}
