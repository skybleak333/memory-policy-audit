<?php

declare(strict_types=1);

use Fedoseev\Hindsight\Exceptions\NotFoundException;
use Fedoseev\Hindsight\Hindsight;
use Mcp\Client\Client;
use Mcp\Client\Transport\StdioTransport;
use Mcp\Schema\Enum\ProtocolVersion;

require __DIR__.'/../mcp/vendor/autoload.php';
require __DIR__.'/PolicyScenario.php';

function same(mixed $expected, mixed $actual): void
{
    if ($expected !== $actual) {
        throw new RuntimeException(sprintf('Expected %s, got %s.', json_encode($expected), json_encode($actual)));
    }
}

function connect(ProtocolVersion $version, array $args, array $env): Client
{
    $client = Client::builder()
        ->setClientInfo('Memory Policy Audit test', '1.0.0')
        ->setProtocolVersion($version)
        ->setInitTimeout(10)
        ->setRequestTimeout(60)
        ->build();
    $client->connect(new StdioTransport(PHP_BINARY, [__DIR__.'/../mcp/server.php', ...$args], env: $env));

    return $client;
}

function verifyTool(Client $client, string $name): void
{
    $tools = $client->listTools()->tools;
    same([$name], array_column($tools, 'name'));
    same(true, $tools[0]->annotations->readOnlyHint);
    same(['as_of', 'context', 'decisions'], $tools[0]->outputSchema['required']);
    same(2, $tools[0]->outputSchema['properties']['conflicts']['items']['properties']['revisions']['minItems']);
}

function report(Client $client, string $name, array $arguments): array
{
    $result = $client->callTool($name, $arguments);
    same(false, $result->isError);
    same(true, $result->hasStructuredContent());
    $structured = json_decode(json_encode($result->structuredContent, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR);
    same($structured, json_decode($result->content[0]->text, true, flags: JSON_THROW_ON_ERROR));

    return $structured;
}

function verifyRecovery(array $report, array $statuses = ['superseded']): void
{
    same('2026-11-23', $report['as_of']);
    same([
        [
            'text' => 'Annual plans have a 14-day refund window.',
            'citation' => 'https://policies.example/refunds/annual/v3',
            'document_id' => 'annual-refunds-v3',
            'recovered_from' => 'annual-refunds-v1',
        ],
    ], $report['context']);
    same($statuses, array_column($report['decisions'], 'status'));
    same(['annual-refunds-v3'], array_column($report['decisions'], 'resolved_to'));
}

function verifyBankSelection(array $env): void
{
    foreach ([['', ''], ['memory', 'knowledge']] as [$memoryBank, $knowledgeBank]) {
        $process = proc_open([PHP_BINARY, __DIR__.'/../mcp/server.php'], [
            0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w'],
        ], $pipes, env_vars: [
            ...$env,
            'POLICY_CATALOG' => __DIR__.'/../examples/policies.json',
            'HINDSIGHT_URL' => 'http://127.0.0.1:1',
            'HINDSIGHT_BANK' => $memoryBank,
            'HINDSIGHT_KNOWLEDGE_BANK' => $knowledgeBank,
        ]);
        if ($process === false) {
            throw new RuntimeException('Could not start the MCP server.');
        }
        fclose($pipes[0]);
        $stdout = stream_get_contents($pipes[1]);
        $stderr = stream_get_contents($pipes[2]);
        fclose($pipes[1]);
        fclose($pipes[2]);
        same(1, proc_close($process));
        same('', $stdout);
        same(true, str_contains((string) $stderr, 'exactly one of HINDSIGHT_BANK or HINDSIGHT_KNOWLEDGE_BANK'));
    }
}

$env = [...getenv(), 'RELATE_BIN' => $argv[1] ?? 'relate', 'HINDSIGHT_BANK' => '', 'HINDSIGHT_KNOWLEDGE_BANK' => ''];
verifyBankSelection($env);
$versions = [ProtocolVersion::V2025_11_25, ProtocolVersion::V2026_07_28];
$name = 'lookup_refund_policy';
foreach ($versions as $version) {
    $client = connect($version, ['--demo'], $env);
    try {
        verifyTool($client, $name);
        verifyRecovery(report($client, $name, []));
        same(['annual-refunds-v1'], array_column(report($client, $name, ['as_of' => '2026-09-30'])['context'], 'document_id'));
        same(['annual-refunds-v4'], array_column(report($client, $name, ['as_of' => '2026-12-01'])['context'], 'document_id'));
        same([], report($client, $name, ['as_of' => '2026-08-01'])['context']);
        same(true, $client->callTool($name, ['as_of' => '2026-02-30'])->isError);
        $historical = report($client, $name, ['as_of' => '2026-11-05', 'known_on' => '2026-11-05']);
        same('2026-11-05', $historical['known_on']);
        same(['annual-refunds-v2'], array_column($historical['context'], 'document_id'));
        same(['annual-refunds-v1'], array_column($historical['context'], 'recovered_from'));
        $corrected = report($client, $name, ['as_of' => '2026-11-05', 'known_on' => '2026-11-10']);
        same(['annual-refunds-v3'], array_column($corrected['context'], 'document_id'));
        same(true, $client->callTool($name, ['known_on' => '2026-02-30'])->isError);
    } finally {
        $client->disconnect();
    }

    echo "MCP demo passed on protocol {$version->value}.\n";

    $client = connect($version, ['--demo-knowledge'], $env);
    try {
        verifyTool($client, $name);
        $result = report($client, $name, []);
        verifyRecovery($result, ['superseded', 'not_yet_effective', 'unverified']);
        same('annual-refunds-v1#0', $result['decisions'][0]['memory_id']);
        same(true, $client->callTool($name, ['as_of' => '2026-02-30'])->isError);
    } finally {
        $client->disconnect();
    }

    echo "MCP Knowledge Bank demo passed on protocol {$version->value}.\n";
}

$mode = $argv[2] ?? null;
if (!in_array($mode, ['--live', '--live-knowledge'], true)) {
    exit(0);
}

$url = PolicyScenario::url();
$hindsight = (new Hindsight($url))->withTimeout(60);
$bank = 'memory-policy-audit-mcp-'.bin2hex(random_bytes(8));
$liveEnv = [
    ...$env,
    'POLICY_CATALOG' => __DIR__.'/../examples/policies.json',
    'HINDSIGHT_URL' => $url,
    'HINDSIGHT_API_KEY' => '',
];
if ($mode === '--live-knowledge') {
    $hindsight->createKnowledgeBank($bank);
    try {
        $hindsight->ingestKnowledgeTexts($bank, [[
            'document_id' => 'annual-refunds-v1',
            'text' => 'Annual plans have a 30-day refund window.',
        ]]);

        foreach ($versions as $version) {
            $client = connect($version, [], [...$liveEnv, 'HINDSIGHT_KNOWLEDGE_BANK' => $bank]);
            try {
                verifyTool($client, 'lookup_policy');
                $query = ['question' => 'What is the annual plan refund window?', 'as_of' => '2026-11-23'];
                $result = report($client, 'lookup_policy', $query);
                verifyRecovery($result);
                same('annual-refunds-v1#0', $result['decisions'][0]['memory_id']);
                $historical = report($client, 'lookup_policy', [...$query, 'known_on' => '2026-11-05']);
                same(['annual-refunds-v2'], array_column($historical['context'], 'document_id'));
            } finally {
                $client->disconnect();
            }
        }

        $client = connect(ProtocolVersion::V2026_07_28, [], [
            ...$liveEnv,
            'HINDSIGHT_KNOWLEDGE_BANK' => $bank,
            'POLICY_CATALOG' => __DIR__.'/../examples/evaluation-cases/conflicting-policies.json',
        ]);
        try {
            $fork = report($client, 'lookup_policy', [
                'question' => 'What is the annual plan refund window?',
                'as_of' => '2026-12-01',
            ]);
            same(['superseded'], array_column($fork['decisions'], 'status'));
            same([], $fork['context']);
            same(['annual-refunds'], array_column($fork['conflicts'], 'policy'));
            same(['annual-refunds-v3', 'annual-refunds-v4'], array_column($fork['conflicts'][0]['revisions'], 'document_id'));
        } finally {
            $client->disconnect();
        }
    } finally {
        $hindsight->deleteKnowledgeBank($bank);
    }

    echo "MCP lookup with live Hindsight Knowledge Bank and Relate passed.\n";
    exit(0);
}

try {
    PolicyScenario::seed($hindsight, $bank, staleOnly: true);
    $client = connect(ProtocolVersion::V2025_11_25, [], [...$liveEnv, 'HINDSIGHT_BANK' => $bank]);
    try {
        verifyTool($client, 'lookup_policy');
        verifyRecovery(report($client, 'lookup_policy', [
            'question' => 'What is the annual plan refund window?',
            'as_of' => '2026-11-23',
        ]));
        $historical = report($client, 'lookup_policy', [
            'question' => 'What is the annual plan refund window?',
            'as_of' => '2026-11-23',
            'known_on' => '2026-11-05',
        ]);
        same('2026-11-05', $historical['known_on']);
        same(['annual-refunds-v2'], array_column($historical['context'], 'document_id'));
    } finally {
        $client->disconnect();
    }
} finally {
    try {
        $hindsight->deleteBank($bank);
    } catch (NotFoundException) {
        // The failure occurred before a bank was created.
    }
}

echo "MCP lookup with live Hindsight and Relate passed.\n";
