<?php

declare(strict_types=1);

namespace MemoryPolicyAudit;

use InvalidArgumentException;
use RuntimeException;

final class Audit
{
    public function __construct(private readonly Relate $relate)
    {
    }

    public function run(Catalog $catalog, array $recall, string $asOf, ?string $knownOn = null): array
    {
        Catalog::date($asOf);
        if ($knownOn !== null) {
            Catalog::date($knownOn);
        }
        if (!is_array($recall['results'] ?? null) || !array_is_list($recall['results'])) {
            throw new InvalidArgumentException('The recall response must contain a results list.');
        }

        $successors = $this->relate->successors($catalog, $asOf, $knownOn);
        $tips = [];
        foreach ($catalog->revisions as $id => $revision) {
            if ($revision['effective_on'] > $asOf || ($knownOn !== null && $revision['published_on'] > $knownOn)) {
                continue;
            }
            if (!array_key_exists($id, $successors)) {
                throw new RuntimeException("Relate did not return effective revision {$id}.");
            }
            if ($successors[$id] === []) {
                $tips[$revision['policy']][] = $revision['id'];
            }
        }
        foreach ($tips as &$policyTips) {
            sort($policyTips, SORT_STRING);
        }
        unset($policyTips);

        $decisions = [];
        $context = [];
        $conflicts = [];
        $currentDocuments = [];
        $recoverable = [];
        foreach ($recall['results'] as $index => $result) {
            if (!is_array($result)) {
                throw new InvalidArgumentException('Each recall result must be an object.');
            }

            $memoryId = Catalog::requiredString($result, 'id');
            $text = Catalog::requiredString($result, 'text');
            $documentId = $result['document_id'] ?? null;
            if ($documentId !== null && !is_string($documentId)) {
                throw new InvalidArgumentException('A recall document_id must be a string or null.');
            }

            $revision = $documentId === null ? null : ($catalog->revisions[$documentId] ?? null);
            $decision = [
                'memory_id' => $memoryId,
                'document_id' => $documentId,
                'status' => 'unverified',
            ];

            if ($revision !== null && $knownOn !== null && $revision['published_on'] > $knownOn) {
                $decision['status'] = 'not_yet_published';
                $decision['published_on'] = $revision['published_on'];
            } elseif ($revision !== null) {
                $policyTips = $tips[$revision['policy']] ?? [];
                $decision += [
                    'policy' => $revision['policy'],
                    'effective_on' => $revision['effective_on'],
                    'citation' => $revision['citation'],
                ];

                if ($revision['effective_on'] <= $asOf && count($policyTips) > 1) {
                    $conflicts[$revision['policy']] ??= [
                        'policy' => $revision['policy'],
                        'revisions' => array_map(static fn (string $id): array => [
                            'document_id' => $id,
                            'effective_on' => $catalog->revisions[$id]['effective_on'],
                            'citation' => $catalog->revisions[$id]['citation'],
                        ], $policyTips),
                    ];
                }

                if ($revision['effective_on'] > $asOf) {
                    $decision['status'] = 'not_yet_effective';
                } elseif ($successors[$documentId] !== []) {
                    $decision['status'] = 'superseded';
                    $decision['superseded_by'] = $successors[$documentId];

                    if (count($policyTips) === 1 && in_array($policyTips[0], $successors[$documentId], true)) {
                        $replacement = $catalog->revisions[$policyTips[0]];
                        if ($replacement['excerpt'] !== null) {
                            $recoverable[$index] = $replacement;
                        }
                    }
                } elseif (count($policyTips) > 1) {
                    $decision['status'] = 'conflicting';
                    $decision['current_revisions'] = $policyTips;
                } else {
                    $decision['status'] = 'current';
                    if ($revision['excerpt'] === null || !isset($currentDocuments[$documentId])) {
                        $context[$index] = [
                            'text' => $revision['excerpt'] ?? $text,
                            'citation' => $revision['citation'],
                            'document_id' => $documentId,
                        ];
                        $currentDocuments[$documentId] = $index;
                    }
                    $contextIndex = $currentDocuments[$documentId];
                    if (!isset($context[$contextIndex]['source_page']) && ($page = self::verifiedPage($revision, $result)) !== null) {
                        $decision['source_page'] = $page;
                        $context[$contextIndex]['citation'] .= '#page='.$page;
                        $context[$contextIndex]['source_page'] = $page;
                    }
                }
            }

            $decisions[] = $decision;
        }

        // A directly recalled current source takes precedence. Substitute at most once per missing source.
        foreach ($recoverable as $index => $replacement) {
            $id = $replacement['id'];
            if (isset($currentDocuments[$id])) {
                continue;
            }

            $decisions[$index]['resolved_to'] = $id;
            $context[$index] = [
                'text' => $replacement['excerpt'],
                'citation' => $replacement['citation'],
                'document_id' => $id,
                'recovered_from' => $decisions[$index]['document_id'],
            ];
            $currentDocuments[$id] = $index;
        }

        ksort($context);

        $report = ['as_of' => $asOf];
        if ($knownOn !== null) {
            $report['known_on'] = $knownOn;
        }

        $report += ['decisions' => $decisions, 'context' => array_values($context)];
        if ($conflicts !== []) {
            $report['conflicts'] = array_values($conflicts);
        }

        return $report;
    }

    private static function verifiedPage(array $revision, array $result): ?int
    {
        $page = $result['source_page'] ?? null;
        $excerpt = $revision['excerpt'];
        $citation = $revision['citation'];
        if (!is_int($page) || $page < 1 || $page > 9_007_199_254_740_991 || $excerpt === null
            || str_contains($citation, '#') || !self::isPdfCitation($citation, $revision['id'])) {
            return null;
        }

        $normalize = static fn (string $text): string => trim(preg_replace('/[\x{00a0} \t\r\n\f\x0b]+/u', ' ', $text) ?? $text, ' ');
        $approved = $normalize($excerpt);

        return $approved !== '' && str_contains($normalize($result['text']), $approved) ? $page : null;
    }

    private static function isPdfCitation(string $citation, string $documentId): bool
    {
        $path = (string) parse_url($citation, PHP_URL_PATH);

        if (str_ends_with(strtolower($path), '.pdf')) {
            return true;
        }

        return preg_match('~/v1/default/knowledge-banks/[^/]+/documents/([^/]+)/file\z~', $path, $parts) === 1
            && !preg_match('/%(?![0-9a-f]{2})/i', $parts[1])
            && rawurldecode($parts[1]) === $documentId;
    }
}
