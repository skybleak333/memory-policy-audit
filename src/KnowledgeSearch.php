<?php

declare(strict_types=1);

namespace MemoryPolicyAudit;

use InvalidArgumentException;

final class KnowledgeSearch
{
    public static function toRecall(array $search): array
    {
        if (!is_array($search['results'] ?? null) || !array_is_list($search['results'])) {
            throw new InvalidArgumentException('The knowledge search response must contain a results list.');
        }

        $results = [];
        foreach ($search['results'] as $hit) {
            if (!is_array($hit) || array_is_list($hit)) {
                throw new InvalidArgumentException('Each knowledge passage must be an object.');
            }

            $text = $hit['text'] ?? null;
            if ($text === null || (is_string($text) && trim($text) === '')) {
                continue;
            }
            if (!is_string($text)) {
                throw new InvalidArgumentException('A knowledge passage needs string or null text.');
            }

            $documentId = Catalog::requiredString($hit, 'document_id');
            $index = $hit['index'] ?? null;
            if (!is_int($index) || $index < 0) {
                throw new InvalidArgumentException('A knowledge passage needs a non-negative index.');
            }
            $result = [
                'id' => $documentId.'#'.$index,
                'document_id' => $documentId,
                'text' => $text,
            ];
            $page = $hit['page'] ?? null;
            $filename = $hit['filename'] ?? null;
            if (($hit['media_type'] ?? null) === 'document' && is_string($filename)
                && str_ends_with(strtolower($filename), '.pdf') && is_int($page) && $page > 0 && $page <= 9_007_199_254_740_991) {
                $result['source_page'] = $page;
            }
            $results[] = $result;
        }

        return ['results' => $results];
    }
}
