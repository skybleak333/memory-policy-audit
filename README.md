# Memory Policy Audit

Check the sources before their text reaches an AI agent. Hindsight retrieves remembered facts or passages from source documents. Relate follows the revisions and determines which sources were in effect on the requested date.

[Try the browser demo](https://skybleak333.github.io/memory-policy-audit/). Turn on **Recall only the oldest policy** to see Relate recover an approved excerpt from the version graph. The demo runs the same Cypher as the PHP tool in WebAssembly.

Run the [browser evaluation](https://skybleak333.github.io/memory-policy-audit/#evaluation) to inspect the text and citations an agent would receive from nine saved Hindsight cases. The [PDF case](#cite-a-pdf-page) checks the exact source URL and page. One case shows [why competing revisions block the answer](#inspect-a-policy-conflict) even when search returned only an older source. Use the [same dataset in CI](#evaluate-policy-decisions-in-ci).

In the demo, the highest-ranked memory says customers have 30 days to request a refund. The current policy says 14. The draft for next month says 7. The audit keeps the 14-day fact and cites the current document.

```text
superseded          annual-refunds-v1 (annual-refunds-v2, annual-refunds-v3)
unverified          support-chat
not_yet_effective   annual-refunds-v4
current             annual-refunds-v3

Agent context
  Annual plans have a 14-day refund window.
  https://policies.example/refunds/annual/v3
```

## Run the CLI demo

Install PHP 8.2 or later and [Relate CLI 1.2.0](https://github.com/relatedb/relate/releases/tag/v1.2.0). The demo runs locally from the supplied recall response and catalog.

```sh
git clone https://github.com/skybleak333/memory-policy-audit.git
cd memory-policy-audit
php bin/memory-audit demo
php bin/memory-audit demo --as-of=2026-09-30 --json
```

Use `--relate=/path/to/relate` if the binary is outside your PATH. In JSON mode, `context` contains the facts and citations to give the agent. `decisions` records what happened to every recalled fact. The order of accepted facts follows the original recall ranking.

## Evaluate policy decisions in CI

Run the included dataset with PHP and Relate. It checks stale recall, corrections published after the effective date, conflicting policies and recalled text that disagrees with the approved excerpt.

```sh
php bin/memory-audit eval --dataset=examples/evaluation.json
```

For your own dataset, copy [examples/evaluation.json](examples/evaluation.json). Set `catalog` to your revision catalog and give each case an `id`, either a saved `recall` or `knowledge_search` response, an `as_of` date and optionally `known_on`. A case can override `catalog`. File paths are relative to the dataset. Write the expected `statuses` in the order of the audited text results and the exact expected `context`, including document IDs, text and citations. Include `source_page` for a verified PDF page and `recovered_from` for a recovered excerpt. Use an empty context for a case where the agent should receive no policy.

Set `conflicting_policies` to check which policies were withheld because multiple revisions remained in effect. List the policy IDs in the order their sources first appeared in recall.

The command runs every case and prints the expected and actual values for each mismatch. Use `--json` for the same results in a machine-readable report. The exit code is 0 when all cases pass, 2 when any expectation differs and 1 when the dataset or audit cannot run. The evaluation uses the saved inputs and needs no Hindsight server or model key.

### Inspect a policy conflict

On December 1, two revisions supersede the older refund policy and neither supersedes the other. Recall finds only the older policy. The report identifies both competing sources and withholds the refund text from the agent.

```sh
php bin/memory-audit audit \
  --catalog=examples/evaluation-cases/conflicting-policies.json \
  --recall=examples/stale-recall.json --as-of=2026-12-01
```

## Audit your own recall

In the browser, open **Audit your own JSON**. Select a policy catalog and a saved Hindsight response, then choose the response type, the effective date and, optionally, the publication cutoff. The files stay in the browser. The report shows each text result and the exact context to give the agent. Download the decision JSON to verify it later. [Open the audit form](https://skybleak333.github.io/memory-policy-audit/#local-audit)

Publish your approved policy revisions as a catalog in the shape of [examples/policies.json](examples/policies.json). Use the same revision ID as `document_id` when retaining the document in Hindsight. Each revision has a policy identifier, its effective date in `YYYY-MM-DD` form, an HTTP(S) citation and an optional list of the earlier revisions it supersedes. Set `published_on` to the date the revision became available. Without this field, the audit uses its effective date as its publication date.

```sh
php bin/memory-audit audit \
  --catalog=examples/policies.json \
  --recall=examples/stale-recall.json \
  --as-of=2026-11-23 --json
```

For a running Hindsight server, install the locked client dependency and pass the bank and question.

```sh
composer install
HINDSIGHT_URL=http://127.0.0.1:8888 php bin/memory-audit audit \
  --catalog=examples/policies.json \
  --bank=support-policies \
  --query='How long can I request a refund on an annual plan?' --json
```

Set `HINDSIGHT_API_KEY` when the server requires authentication. The live mode uses [hindsight-php](https://github.com/skybleak333/hindsight-php) to look up memories in the existing bank. The demo uses synthetic memory and policy data.

## Audit search results from a Knowledge Bank

Hindsight 1.3 Knowledge Banks search the original policy documents. Index each revision with the same `document_id` as in the catalog. The audit checks each text passage against your dates. If search only found a superseded document and the graph leads to one current revision with an approved excerpt, the agent receives that excerpt and its citation. Media results without text are skipped. [Hindsight Knowledge Banks API](https://hindsight.vectorize.io/developer/api/knowledge-banks)

Try the example offline with the CLI or load the same two files in the browser under **Knowledge Bank search**. The saved search finds a 30-day refund policy. The audit returns the current 14-day rule and cites revision v3.

```sh
php bin/memory-audit audit \
  --catalog=examples/policies.json \
  --knowledge-search=examples/knowledge-search.json \
  --as-of=2026-11-23
```

For live search, run `composer install` in this checkout and point the CLI at your Hindsight 1.3 server. The publication cutoff applies to the catalog. The server searches the documents that are indexed at query time.

```sh
HINDSIGHT_URL=http://127.0.0.1:8888 php bin/memory-audit audit \
  --catalog=examples/policies.json \
  --knowledge-bank=support-documents \
  --query='How long can I request a refund on an annual plan?' \
  --as-of=2026-11-23 --record > decision.json
php bin/memory-audit replay --record=decision.json
```

### Cite a PDF page

The [PDF example](https://skybleak333.github.io/memory-policy-audit/?example=pdf#local-audit) shows the approved excerpt beside a crop of the original page. Use the citation to open the full PDF at page 2, or download the decision to replay it with the CLI.

When a passage from the current PDF revision contains the approved excerpt, the audit adds `source_page` and a `#page=` fragment to the citation in the catalog. This works with a `.pdf` URL or with Hindsight's original-file URL for the same document. To use the original-file URL, set the catalog citation to your Hindsight server URL followed by the `document_url` path from search. The person opening the citation needs access to that URL.

A later hit can supply the page for the same document when an earlier hit only found another section. A citation with its own fragment takes precedence. When recall finds only an older PDF, the audit uses the current revision's catalog citation.

```sh
php bin/memory-audit audit --catalog=examples/pdf-policies.json \
  --knowledge-search=examples/knowledge-search-pdf.json --as-of=2026-11-23 --json
```

Use the same catalog and search files to reproduce the example with your own tool. [PDF catalog](examples/pdf-policies.json) · [Saved PDF search](examples/knowledge-search-pdf.json) · [PHP file upload](https://github.com/skybleak333/hindsight-php#upload-a-pdf-and-cite-a-page)

## Replay a past decision

[Open the November 5 example](https://skybleak333.github.io/memory-policy-audit/?as-of=2026-11-05&known-on=2026-11-05&recall=stale). The 14-day revision took effect on November 1 and was published on November 10. The agent would have found the 21-day rule in the catalog on November 5. Move **Published by** to November 10 to see the corrected 14-day answer for the same November 5 case.

```sh
php bin/memory-audit demo --as-of=2026-11-05 --known-on=2026-11-05
php bin/memory-audit demo --as-of=2026-11-05 --known-on=2026-11-10
```

`--as-of` selects the date the rule needs to cover. `--known-on` limits the graph to revisions published by that day, inclusive. Omit `--known-on` to use all catalog revisions. A recalled source published after the cutoff is classified as `not_yet_published` and its content and citation are excluded from the agent context. The dates describe whole calendar days. Use a saved recall response to replay the inputs of a historical decision. With a live Hindsight bank, the publication cutoff applies to the catalog and the tool uses the bank's current retrieval results.

## Save a decision and verify it offline

Click **Download decision JSON** in the browser demo or use `--record` with the CLI. A decision record contains the date selection, normalized policy catalog, recalled source IDs, and the report. It saves recalled wording used in context. For a PDF page citation it saves the approved excerpt and page evidence. Approved excerpts are also part of the catalog snapshot.

Open **Verify a saved decision** and select the exported JSON. Relate rebuilds the report locally and shows the reproduced context and citations if they match. The PDF example opens with a verified decision and a link to page 2. To see a mismatch, change just the saved report's citation to `#page=1` and verify the file again. [Verify the PDF example](https://skybleak333.github.io/memory-policy-audit/?verify=pdf#verify-decision)

```sh
php bin/memory-audit audit --catalog=examples/policies.json \
  --recall=examples/stale-recall.json --as-of=2026-11-05 --known-on=2026-11-05 \
  --record > decision.json
php bin/memory-audit replay --record=decision.json
```

CLI replay uses the file and a local Relate executable. It exits with an error if the result differs. Both the CLI and the browser support the original `memory-policy-audit/v1` format, `v2` for reports with conflicts, `v3` for PDF page citations and `v4` for catalogs with source digests. Associate the record with your application request in your audit log to track its origin.

### Check the original source file

To check that a PDF still has the same bytes, put the lowercase SHA-256 digest of the approved file in the revision's `source_sha256` field. The decision records that catalog. A replacement file can then fail verification even when its URL and the replayed decision still match. The expected digest comes from the saved catalog, so use a decision record from a trusted audit run.

The [PDF verification example](https://skybleak333.github.io/memory-policy-audit/?verify=pdf#verify-decision) checks the bundled PDF automatically. For your own decision, replay the JSON, pick a source from the reproduced agent context and select the file to check. The browser hashes your file locally.

```sh
php bin/memory-audit audit --catalog=examples/pdf-policies.json \
  --knowledge-search=examples/knowledge-search-pdf.json --as-of=2026-11-23 --record > pdf-decision.json
php bin/memory-audit replay --record=pdf-decision.json \
  --source-id=atlas-manual --source-file=examples/atlas-manual.pdf
```

Try `examples/atlas-manual-v1.pdf` as the source file to see the mismatch. For a live Knowledge Bank, obtain the source with the [hindsight-php original-file download](https://github.com/skybleak333/hindsight-php#upload-a-pdf-and-cite-a-page).

## Compare two decisions

The [publication comparison](https://skybleak333.github.io/memory-policy-audit/?as-of=2026-11-05&compare-known-on=2026-11-05&known-on=2026-11-10&recall=stale) keeps the effective date and recall fixed. It shows the 21-day rule alongside the 14-day rule, their citations, and the date the correction became visible. Download either decision from the comparison panel.

Open **Compare two saved decisions** to compare your own before and after exports. The browser replays both locally and displays the policy text and source on each side, along with changes to the inputs and the revisions visible at each cutoff. [Compare the publication example](https://skybleak333.github.io/memory-policy-audit/?compare=publications#compare-decisions)

```sh
php bin/memory-audit compare --before=before.json --after=after.json
```

The CLI replays both records with Relate before comparing them. It shows changes to policy wording and sources, newly visible or removed revisions, and the effective date and cutoff of each record. It also reports whether the catalog or the recalled IDs or their order changed. A visible publication may take effect later and leave the agent context unchanged. Use `--json` for structured output.

The [PDF reprint comparison](https://skybleak333.github.io/memory-policy-audit/?compare=pdf-reprint#compare-decisions) shows a changed SHA-256 for a document cited by both decisions. The [original manual](examples/atlas-manual.pdf) says to press the blue button on page 1. The [reprint](examples/atlas-manual-reprint.pdf) says gray. Both decisions cite the same 14-day return rule on page 2 at the same URL. The comparison also reports when a shared source gains or loses a saved digest. It compares the digests in the records and can run without fetching the PDFs.

```sh
php bin/memory-audit audit --catalog=examples/pdf-policies.json \
  --knowledge-search=examples/knowledge-search-pdf.json --as-of=2026-11-23 --record > before.json
php bin/memory-audit audit --catalog=examples/pdf-policies-reprint.json \
  --knowledge-search=examples/knowledge-search-pdf.json --as-of=2026-11-23 --record > after.json
php bin/memory-audit compare --before=before.json --after=after.json
```

## Use the audit inside a Laravel AI agent

Add both public Git repositories to your Laravel application's Composer configuration.

```sh
composer config repositories.memory-policy-audit git https://github.com/skybleak333/memory-policy-audit.git
composer config repositories.hindsight-php git https://github.com/skybleak333/hindsight-php.git
composer require 'fedoseev/memory-policy-audit:^0.10'
```

In an agent that implements `HasMiddleware`, give Hindsight's memory middleware an audit formatter. Use application-owned policy data and a bank populated with those documents.

```php
use Fedoseev\Hindsight\Laravel\Ai\Memory;
use MemoryPolicyAudit\Audit;
use MemoryPolicyAudit\Catalog;
use MemoryPolicyAudit\RecallContext;
use MemoryPolicyAudit\Relate;

public function middleware(): array
{
    $policies = json_decode(file_get_contents(resource_path('policies.json')), true, flags: JSON_THROW_ON_ERROR);
    $context = new RecallContext(new Catalog($policies), new Audit(new Relate()));

    return [
        Memory::bank('support-policies')
            ->withoutRetain()
            ->formatRecallUsing($context(...)),
    ];
}
```

The formatter uses today's UTC date unless you give it an `asOf` date. Give it `knownOn` to apply a publication cutoff. It adds citations for accepted facts before the first model call. If all recalled sources are excluded, the agent receives no memory block. An audit error propagates to the caller.

## Use the audit inside a Symfony AI agent

Add the same Composer repositories as in the Laravel example. The Symfony formatter was added in hindsight-php 0.16.

```sh
composer require 'fedoseev/memory-policy-audit:^0.10' 'fedoseev/hindsight-php:^0.19' 'symfony/ai-agent:^0.15'
```

Pass the formatter to `HindsightMemory` and register it with Symfony AI's `MemoryInputProcessor`. This example replays the policy applicable on November 5 using the revisions published up to that day.

```php
use Fedoseev\Hindsight\Hindsight;
use Fedoseev\Hindsight\Symfony\Ai\HindsightMemory;
use MemoryPolicyAudit\Audit;
use MemoryPolicyAudit\Catalog;
use MemoryPolicyAudit\RecallContext;
use MemoryPolicyAudit\Relate;
use Symfony\AI\Agent\Agent;
use Symfony\AI\Agent\Memory\MemoryInputProcessor;

$policies = json_decode(file_get_contents(__DIR__.'/policies.json'), true, flags: JSON_THROW_ON_ERROR);
$context = new RecallContext(
    new Catalog($policies),
    new Audit(new Relate()),
    asOf: '2026-11-05',
    knownOn: '2026-11-05',
);
$client = new Hindsight('http://127.0.0.1:8888');
$memory = new HindsightMemory($client, 'support-policies', retain: false, recallFormatter: $context(...));
$agent = new Agent($platform, 'gpt-5-mini', [new MemoryInputProcessor([$memory])]);
```

Use your application's policy catalog and configured Symfony AI platform. With the example catalog and only the oldest revision in Hindsight, Symfony sends the 21-day rule and its citation to the model. Move `knownOn` to November 10 to send the corrected 14-day rule for the same decision date.

In either framework, give `RecallContext` an `onDecision` callback to save completed audits, including ones with an empty agent context. The callback runs before the formatted memory reaches the model. If saving throws an exception, it propagates to the agent's caller.

```php
$context = new RecallContext($catalog, $audit, onDecision: function (array $record) use ($decisionStore, $requestId): void {
    $decisionStore->save($requestId, $record);
});
```

## Look up policies from an MCP client

Install the MCP server's dependencies in the cloned repository. It uses the [official PHP MCP SDK](https://github.com/modelcontextprotocol/php-sdk) and runs over standard input and output.

```sh
composer --working-dir=mcp install
```

Add the server to a client that supports stdio. This example shows the JSON configuration used by clients such as Claude Desktop. Use absolute paths to PHP, the server script, and the Relate executable.

```json
{
    "mcpServers": {
        "memory-policy-audit": {
            "command": "/path/to/php",
            "args": ["/path/to/memory-policy-audit/mcp/server.php", "--demo"],
            "env": {"RELATE_BIN": "/path/to/relate"}
        }
    }
}
```

Call `lookup_refund_policy` with `{"as_of": "2026-11-23"}`. Relate finds the 14-day refund rule and returns its citation with `recovered_from: annual-refunds-v1`. Change the date to September 30 or December 1 to see when the window was 30 or 7 days. The demo uses the included recall fixture and needs no Hindsight server or model key.

Use `--demo-knowledge` to run the same tool with the included Knowledge Bank search. Each text passage gets a decision. The saved search includes a future policy and an unverified source, and the tool returns only the applicable approved text in `context`.

For live lookup, start the server without a demo flag. Set `POLICY_CATALOG` to the absolute path of your approved catalog, and set `HINDSIGHT_URL` to your Hindsight endpoint. Choose exactly one bank setting.

- `HINDSIGHT_BANK` searches recalled facts in a memory bank.
- `HINDSIGHT_KNOWLEDGE_BANK` searches source documents in a Hindsight 1.3 Knowledge Bank.

Set `HINDSIGHT_API_KEY` if the endpoint requires authentication. Every catalog revision needs an approved `excerpt` in either mode. Restart the MCP server after updating the catalog.

The live tool is `lookup_policy`. It takes a `question` and an optional `as_of` date, which defaults to today in UTC. Both demo and live tools accept a `known_on` publication cutoff and return approved text and citations in `context` and explanations in `decisions`. When a policy is blocked by competing revisions, the report includes their sources in `conflicts`. Clients that use text results get the same report as JSON.

## Call the example from another agent website

[Policy assistant](https://skybleak333.github.io/memory-policy-audit/agents/) publishes a two-agent [Open Agentic Web network](https://github.com/cognizant-ai-labs/agentic-web). In AI model settings, choose a provider that supports tool calls. Ask which refund window applied on 2026-11-23. The specialist calls the Relate graph and returns the approved excerpt and citation.

Add `https://skybleak333.github.io/memory-policy-audit/agents/policy_audit` to the caller's tools and allow `https://skybleak333.github.io` in its peer policy. After visitor consent, the caller's browser loads the network and invokes the public read action through the action bridge. The action takes an effective date and optional publication cutoff and reads the same synthetic catalog as the graph demo. Inference uses the caller's configured provider.

The read action accepts any caller origin. It exposes only the public synthetic catalog. The assistant cannot read files uploaded to the graph demo, access customer accounts, issue refunds, make payments or change policy records.

Run the interoperability check with local Chrome. It simulates model replies and checks the real browser runtime, action bridge and Relate WebAssembly. It verifies that declining consent sends no request to the policy site, and that accepting returns the current excerpt from the old recall fixture.

```sh
npm --prefix demo ci
npm --prefix demo run build
npm --prefix demo run test:agent-site
```

Pass the public network URL after `--` to test the deployed site. Use `CHROME_BIN` if Chrome is installed elsewhere. The build fetches a pinned revision of the reference runtime and verifies its checksum. The runtime and its Apache 2.0 license are included in the deployed browser bundle.

## How the audit decides

Relate builds a local graph of the published revisions and walks incoming `SUPERSEDES` relationships. A revision can replace one with an earlier effective date, or one with the same effective date and an earlier publication date. A revision is current when it has taken effect and is the only remaining version of its policy in the graph. The graph excludes edges that depend on a revision published after the cutoff. When two visible branches remain in effect, the audit marks them as conflicting until a visible revision supersedes both. Memories from documents missing from the catalog are unverified.

The report lists the effective dates and citations for unresolved branches in `conflicts`, including when recall found only a shared older revision. The browser links to the competing sources for review. The agent still receives approved text through `context`, so an unrelated policy can proceed independently.

Set `excerpt` on a revision to supply its approved wording. When recall finds only a superseded revision, the audit checks for a single current version of that policy and follows the graph to it. It adds the approved excerpt and records the older revision in `recovered_from`. When recall already found the current revision, the excerpt takes precedence over the recalled wording and appears once in context. For revisions without an excerpt, the audit continues to accept recalled text from current sources.

Keep the catalog under the control of whoever approves policy. The audit uses it to check the origin and effective date of a recalled fact. The citation lets the agent or its user read the original policy.

```sh
php tests/audit.php
```

The tests cover historical dates, recovery from stale recall, and conflicting branches on a real Relate database. GitHub Actions also checks the Laravel AI and Symfony AI prompts with a local Hindsight server and a scripted model response.
