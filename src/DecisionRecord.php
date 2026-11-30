<?php

declare(strict_types=1);

namespace MemoryPolicyAudit;

use InvalidArgumentException;
use RuntimeException;

final class DecisionRecord
{
    private const ORIGINAL_FORMAT = 'memory-policy-audit/v1';
    private const CONFLICT_FORMAT = 'memory-policy-audit/v2';
    private const PAGE_FORMAT = 'memory-policy-audit/v3';
    private const SOURCE_FORMAT = 'memory-policy-audit/v4';

    /** Capture the inputs of a completed audit and the report it produced. */
    public static function capture(Catalog $catalog, array $recall, array $report): array
    {
        $results = [];
        foreach ($report['decisions'] as $index => $decision) {
            $documentId = $decision['document_id'];
            $textUsed = $decision['status'] === 'current' && $catalog->revisions[$documentId]['excerpt'] === null;
            $result = [
                'id' => $decision['memory_id'],
                'document_id' => $documentId,
                'text' => $textUsed ? $recall['results'][$index]['text'] : null,
            ];
            if (isset($decision['source_page'])) {
                // The matched approved wording is enough to replay the citation.
                $result['text'] = $catalog->revisions[$documentId]['excerpt'];
                $result['source_page'] = $decision['source_page'];
            }
            $results[] = $result;
        }

        return [
            'format' => match (true) {
                array_column($catalog->revisions, 'source_sha256') !== [] => self::SOURCE_FORMAT,
                array_column($report['context'], 'source_page') !== [] => self::PAGE_FORMAT,
                isset($report['conflicts']) => self::CONFLICT_FORMAT,
                default => self::ORIGINAL_FORMAT,
            },
            'catalog' => ['revisions' => array_values($catalog->revisions)],
            'recall' => ['results' => $results],
            'report' => $report,
        ];
    }

    public static function replay(array $record, Audit $audit): array
    {
        $format = $record['format'] ?? null;
        if (!in_array($format, [self::ORIGINAL_FORMAT, self::CONFLICT_FORMAT, self::PAGE_FORMAT, self::SOURCE_FORMAT], true)) {
            throw new InvalidArgumentException('Unsupported decision record format.');
        }

        $report = $record['report'] ?? null;
        $catalog = $record['catalog'] ?? null;
        $results = $record['recall']['results'] ?? null;
        if (!is_array($report) || !is_array($catalog) || !is_array($results) || !array_is_list($results)) {
            throw new InvalidArgumentException('A decision record needs a catalog, recall results and a report.');
        }

        $asOf = Catalog::requiredString($report, 'as_of');
        $knownOn = array_key_exists('known_on', $report) ? Catalog::requiredString($report, 'known_on') : null;
        $catalog = new Catalog($catalog);

        foreach ($results as &$result) {
            if (!is_array($result) || !array_key_exists('text', $result)) {
                throw new InvalidArgumentException('Each recorded recall result needs a text field.');
            }
            // Audit validates all recall text. Unused wording is omitted from the record.
            $result['text'] ??= '[omitted from decision record]';
        }
        unset($result);

        $recall = ['results' => $results];
        $actual = $audit->run($catalog, $recall, $asOf, $knownOn);
        if ($format === self::ORIGINAL_FORMAT) {
            unset($actual['conflicts']);
        }
        if (self::sortedKeys(self::capture($catalog, $recall, $actual)) !== self::sortedKeys($record)) {
            throw new RuntimeException('Decision record does not match the replayed audit.');
        }

        return $actual;
    }

    /** Check the bytes of an explicit local file after replay has verified the decision. */
    public static function verifySourceFile(array $record, array $report, string $documentId, string $path): void
    {
        $hashes = array_column($record['catalog']['revisions'], 'source_sha256', 'id');
        if (!isset($hashes[$documentId]) || !in_array($documentId, array_column($report['context'], 'document_id'), true)) {
            throw new InvalidArgumentException("The decision has no source digest for {$documentId} in agent context.");
        }

        $localPath = realpath($path);
        $actual = $localPath !== false && is_file($localPath) ? @hash_file('sha256', $localPath) : false;
        if ($actual === false) {
            throw new RuntimeException('Could not read the source file.');
        }
        if (!hash_equals($hashes[$documentId], $actual)) {
            throw new RuntimeException("Source file for {$documentId} differs from the saved catalog digest.");
        }
    }

    private static function sortedKeys(array $value): array
    {
        if (!array_is_list($value)) {
            ksort($value, SORT_STRING);
        }

        foreach ($value as $key => $entry) {
            if (is_array($entry)) {
                $value[$key] = self::sortedKeys($entry);
            }
        }

        return $value;
    }
}
